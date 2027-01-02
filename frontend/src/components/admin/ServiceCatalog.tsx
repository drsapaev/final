import { useTranslation } from '../../i18n/useTranslation';
import { useState, useEffect, useRef, useId } from 'react';
import { useBeforeUnload } from '../../hooks/useNavigationGuard';
import { hasPriceChangeKeys, isPriceRevision, isPriceRevisionConflict, isPriceSnapshot, isUnknownTransportOutcome, parseExactPrice, sameServicePrice, servicePriceId, verifiesPriceMutation } from '../../utils/servicePriceRevision';
import type { CSSProperties } from 'react';
import { api } from '../../api/client';
import logger from '../../utils/logger';
import ServiceAuditHistory from './ServiceAuditHistory';
import ServiceChangesPreview from './ServiceChangesPreview';
import ServiceBatchEdit from './ServiceBatchEdit';
// P-013 fix: shared ConfirmDialog hook replacing native confirm() calls.
import { useConfirm } from '../common/ConfirmDialog';
import {
  Package,
  Plus,
  Search,
  Filter,
  Edit,
  Trash2,
  Save,
  X,
  RefreshCw,
  AlertCircle,
  Activity,
  Heart,
  Globe,
  Scissors,
  Stethoscope,
  TestTube,
  Users,
  History,
  CheckSquare
} from 'lucide-react';
import {
  Card,
  Button,
  Badge,
  Input,
  Select,
  AppEmpty,
  Alert,
  Checkbox,
  Label,
  Textarea,
} from '../ui/macos';
import { DataTable } from '../ui/DataTable';
import {
  normalizeServiceCode,
  formatServiceCodeInput,
  isValidServiceCode } from '../../utils/serviceCodeUtils';
import { notify } from '../../services/notify';

const SERVICE_GROUP_PREFIXES: Record<string, string[]> = {
  cardiology: ['K'],
  ecg: ['K'],
  dermatology: ['D'],
  dental: ['S'],
  laboratory: ['L'],
  procedures: ['C', 'P', 'O']
};

const SERVICE_GROUP_LABELS: Record<string, string> = {
  cardiology: 'sc_group_cardiology',
  ecg: 'sc_group_ecg',
  dermatology: 'sc_group_dermatology',
  dental: 'sc_group_dental',
  laboratory: 'sc_group_laboratory',
  procedures: 'sc_group_procedures'
};

interface ServiceItem {
  id: string | number;
  name?: string;
  category_id?: string | number;
  specialty?: string;
  department_key?: string;
  service_code?: string;
  code?: string;
  price?: number | string | null;
  currency?: string | null;
  price_revision?: number;
  duration_minutes?: number | string;
  doctor_id?: string | number;
  active?: boolean;
  queue_tag?: string;
  requires_doctor?: boolean;
  is_consultation?: boolean;
  allow_doctor_price_override?: boolean;
  [key: string]: unknown;
}

interface WebsiteServiceContent {
  id: number;
  active: boolean;
  name_ru: string;
  name_uz: string | null;
  description_ru: string | null;
  description_uz: string | null;
  slug: string | null;
  show_on_website: boolean;
  website_first_published_at: string | null;
  slug_locked: boolean;
}

type WebsiteContentOperation =
  | 'save_draft'
  | 'save_published'
  | 'publish'
  | 'unpublish'
  | 'republish';

interface WebsiteServiceFormState {
  name_ru: string;
  name_uz: string;
  description_ru: string;
  description_uz: string;
  slug: string;
}

interface CategoryItem {
  id: string | number;
  name_ru: string;
  specialty?: string;
  [key: string]: unknown;
}

interface DoctorItem {
  id: string | number;
  user?: { id?: string | number; full_name?: string };
  specialty?: string;
  full_name?: string;
  [key: string]: unknown;
}

interface DepartmentItem {
  key: string;
  name_ru?: string;
  [key: string]: unknown;
}

interface QueueProfileItem {
  key?: string;
  queue_tags?: string[];
  // RQ-06 (F-05): the profile contract carries a real department_key
  // (backend registrar_integration/_queue_profiles.py) that is distinct
  // from the profile key. It must never be substituted by profile.key.
  department_key?: string | null;
  title_ru?: string;
  title?: string;
  is_active?: boolean;
  [key: string]: unknown;
}

interface HistoryTarget {
  serviceId: string | number;
  serviceName: string;
}

const getServiceGroupLabel = (groupKey: string | null | undefined, t: (key: string) => string) => {
  if (!groupKey) return '';
  const labelKey = SERVICE_GROUP_LABELS[groupKey];
  return labelKey ? t(`admin2.${labelKey}`) : groupKey;
};

const SERVICE_GROUP_ALIASES: Record<string, string> = {
  cardio: 'cardiology',
  cardiology: 'cardiology',
  derma: 'dermatology',
  dermatology: 'dermatology',
  dental: 'dental',
  dentistry: 'dental',
  stomatology: 'dental',
  lab: 'laboratory',
  laboratory: 'laboratory',
  ecg: 'ecg',
  echokg: 'ecg',
  procedure: 'procedures',
  procedures: 'procedures',
  physio: 'procedures',
  physiotherapy: 'procedures',
  cosmetology: 'procedures'
};

const resolveServiceGroup = ({ queueTag, departmentKey, categorySpecialty }: { queueTag?: unknown; departmentKey?: unknown; categorySpecialty?: unknown }) => {
  for (const rawValue of [queueTag, departmentKey, categorySpecialty]) {
    if (!rawValue) continue;
    const normalized = String(rawValue).trim().toLowerCase();
    if (!normalized) continue;
    if (SERVICE_GROUP_PREFIXES[normalized]) return normalized;
    if (SERVICE_GROUP_ALIASES[normalized]) {
      return SERVICE_GROUP_ALIASES[normalized];
    }
  }

  return null;
};

const getAllowedPrefixesForGroup = (groupKey: string | null | undefined): string[] => SERVICE_GROUP_PREFIXES[groupKey || ''] || [];

// RQ-06 (F-05): one meaningful option per allowed queue_tag of an active profile.
// - Every queue_tag of the profile is selectable (not only the first one).
// - Profiles without queue_tags keep the legacy profile.key fallback.
// - department_key is carried from the profile contract so the form can store
//   the real department instead of guessing it from profile.key.
// - A shared tag is deduplicated: the first active profile declaring it wins.
export interface QueueTagOption {
  value: string;
  label: string;
  departmentKey: string | null;
}

export const buildQueueTagOptions = (profiles: QueueProfileItem[] | undefined): QueueTagOption[] => {
  const options: QueueTagOption[] = [];
  const seenTags = new Set<string>();

  for (const profile of profiles || []) {
    if (!profile || profile.is_active === false) continue;

    const title = profile.title_ru || profile.title || profile.key || '';
    const rawTags = (profile.queue_tags || [])
      .map((tag) => String(tag ?? '').trim())
      .filter(Boolean);
    const legacyKey = String(profile.key ?? '').trim();
    const candidates = rawTags.length ? rawTags : legacyKey ? [legacyKey] : [];
    const multiTag = rawTags.length > 1;
    const departmentKey = profile.department_key ? String(profile.department_key) : null;

    for (const tag of candidates) {
      if (!tag || seenTags.has(tag)) continue;
      seenTags.add(tag);
      options.push({
        value: tag,
        label: multiTag ? `${title} · ${tag}` : title,
        departmentKey
      });
    }
  }

  return options;
};

const ServiceCatalog = () => {
  // P-013 fix: shared ConfirmDialog hook (replaces native confirm()).
  const { t: rawT } = useTranslation();
  const t = rawT;
  const [confirmRaw, confirmDialog] = useConfirm();
  const confirm = confirmRaw;
  const [loading, setLoading] = useState(true);
  const catalogLoadGenerationRef = useRef(0);
  const [servicesRefreshFailed, setServicesRefreshFailed] = useState(false);
  const [services, setServices] = useState<ServiceItem[]>([]);
  const [websiteServices, setWebsiteServices] = useState<WebsiteServiceContent[]>([]);
  const [websiteServiceId, setWebsiteServiceId] = useState('');
  const [websiteForm, setWebsiteForm] = useState<WebsiteServiceFormState>({
    name_ru: '', name_uz: '', description_ru: '', description_uz: '', slug: ''
  });
  const [websiteSaving, setWebsiteSaving] = useState(false);
  const [websiteLoading, setWebsiteLoading] = useState(false);
  const [websiteLoaded, setWebsiteLoaded] = useState(false);
  const [websiteOpen, setWebsiteOpen] = useState(false);
  const websiteLoadingRef = useRef(false);
  const websiteSaveInProgressRef = useRef(false);
  const websiteRefreshQueuedRef = useRef(false);
  const websiteDirtyServiceIdRef = useRef<string | null>(null);
  const websiteDirtyFieldsRef = useRef<Partial<WebsiteServiceFormState>>({});
  const previousWebsiteServiceIdRef = useRef<string | null>(null);
  const [websiteError, setWebsiteError] = useState('');
  const [websiteNotice, setWebsiteNotice] = useState('');
  const [categories, setCategories] = useState<CategoryItem[]>([]);
  const [doctors, setDoctors] = useState<DoctorItem[]>([]);
  const [departments, setDepartments] = useState<DepartmentItem[]>([]);
  // ⭐ SSOT: Queue profiles for dynamic queue_tag selection
  const [queueProfiles, setQueueProfiles] = useState<QueueProfileItem[]>([]);
  const [searchTerm, setSearchTerm] = useState('');
  const [selectedCategory, setSelectedCategory] = useState('all');
  const [selectedSpecialty, setSelectedSpecialty] = useState('all');
  const [selectedDepartment, setSelectedDepartment] = useState('all');
  const [editingService, setEditingService] = useState<ServiceItem | null>(null);
  const [showAddForm, setShowAddForm] = useState(false);
  // A reopened editor (even for the same service) owns a new draft.
  const editorSessionRef = useRef(0);
  // Track pending requests across closed/reopened editor sessions; distinct
  // service IDs may save independently. null represents a new-service POST.
  const pendingSavesRef = useRef(new Map<number, string | null>());
  const [pendingSaves, setPendingSaves] = useState(new Map<number, string | null>());
  // A lost response is not a failed write. Keep the per-ID quarantine for
  // this mounted catalog; even a fresh GET is not proof of terminal outcome.
  const unknownSaveIdsRef = useRef(new Set<string>());
  const [unknownSaveIds, setUnknownSaveIds] = useState(new Set<string>());
  const [unknownMixedBatchIds, setUnknownMixedBatchIds] = useState(new Set<string>());
  const priceConflictIdsRef = useRef(new Set<string>());
  const [priceConflictIds, setPriceConflictIds] = useState(new Set<string>());
  const priceRefreshSessionRef = useRef<number | null>(null);
  const [priceRefreshingSession, setPriceRefreshingSession] = useState<number | null>(null);
  const [priceRefreshErrorSession, setPriceRefreshErrorSession] = useState<number | null>(null);
  const [priceReviewSession, setPriceReviewSession] = useState<number | null>(null);
  const [showHistory, setShowHistory] = useState<HistoryTarget | null>(null); // { serviceId, serviceName }
  const [showBatchEdit, setShowBatchEdit] = useState(false);
  const [selectedServiceIds, setSelectedServiceIds] = useState<Set<string | number>>(new Set());
  const [message, setMessage] = useState({ type: '', text: '' });

  // A closed/reopened editor does not settle an in-flight or uncertain save.
  useBeforeUnload(pendingSaves.size > 0 || unknownSaveIds.size > 0 || priceRefreshingSession !== null);

  // Иконки специальностей
  // UX Audit Admin #3.9: унифицированы ключи с SERVICE_GROUP_LABELS.
  const specialtyIcons: Record<string, typeof Package> = {
    cardiology: Heart,
    ecg: Activity,
    dermatology: Stethoscope,
    dental: Scissors,
    stomatology: Scissors, // alias для обратной совместимости
    laboratory: TestTube,
    procedures: Package,
    physiotherapy: Package, // alias для обратной совместимости
  };

  const specialtyColors: Record<string, string> = {
    cardiology: 'var(--mac-error)',
    dermatology: 'var(--mac-warning)',
    stomatology: 'var(--mac-info)',
    laboratory: 'var(--mac-success)',
    physiotherapy: 'var(--mac-accent)'
  };

  useEffect(() => {
    loadData();
    return () => { catalogLoadGenerationRef.current += 1; };
  }, []);

  const selectedWebsiteService = websiteServices.find(
    (item) => String(item.id) === websiteServiceId
  );

  useEffect(() => {
    const selectionChanged = previousWebsiteServiceIdRef.current !== websiteServiceId;
    previousWebsiteServiceIdRef.current = websiteServiceId;

    if (!selectedWebsiteService) {
      websiteDirtyServiceIdRef.current = null;
      setWebsiteForm({ name_ru: '', name_uz: '', description_ru: '', description_uz: '', slug: '' });
      if (selectionChanged) {
        setWebsiteError('');
        setWebsiteNotice('');
      }
      return;
    }
    const dirtyFields = websiteDirtyServiceIdRef.current === websiteServiceId
      ? websiteDirtyFieldsRef.current
      : {};
    if (websiteDirtyServiceIdRef.current !== websiteServiceId) {
      websiteDirtyServiceIdRef.current = null;
      websiteDirtyFieldsRef.current = {};
    }
    const nextForm = {
      name_ru: selectedWebsiteService.name_ru || '',
      name_uz: selectedWebsiteService.name_uz || '',
      description_ru: selectedWebsiteService.description_ru || '',
      description_uz: selectedWebsiteService.description_uz || '',
      slug: selectedWebsiteService.slug || '',
    };
    setWebsiteForm({ ...nextForm, ...dirtyFields });
    if (Object.keys(dirtyFields).length > 0) {
      logger.debug('[FIX] Refreshed non-dirty website fields after catalog update');
    } else {
      websiteDirtyServiceIdRef.current = null;
      websiteDirtyFieldsRef.current = {};
    }
    if (selectionChanged) {
      setWebsiteError('');
      setWebsiteNotice('');
    }
  }, [selectedWebsiteService, websiteServiceId]);

  const updateWebsiteField = (field: keyof WebsiteServiceFormState, value: string) => {
    if (websiteDirtyServiceIdRef.current !== websiteServiceId) {
      websiteDirtyServiceIdRef.current = websiteServiceId;
      websiteDirtyFieldsRef.current = {};
    }
    websiteDirtyFieldsRef.current = {
      ...websiteDirtyFieldsRef.current,
      [field]: value,
    };
    setWebsiteForm((current) => ({ ...current, [field]: value }));
  };

  const loadData = async () => {
    const generation = ++catalogLoadGenerationRef.current;
    try {
      setLoading(true);

      // Загружаем услуги, категории, врачей, отделения и профили очередей параллельно
      const [servicesRes, categoriesRes, doctorsRes, departmentsRes, queueProfilesRes] = await Promise.allSettled([
      api.get('/services'),
      api.get('/services/categories'),
      api.get('/services/admin/doctors'),
      api.get('/admin/departments'),
      api.get('/queues/profiles?active_only=false') // ⭐ SSOT: Load queue profiles
      ]);

      // Only the latest catalog read may affect the rows or retry gate.
      if (generation !== catalogLoadGenerationRef.current) return;
      if (servicesRes.status === 'fulfilled' && Array.isArray(servicesRes.value.data)) {
        setServices(servicesRes.value.data);
        setServicesRefreshFailed(false);
      } else {
        setServicesRefreshFailed(true);
        logger.error('Ошибка загрузки услуг:', servicesRes.status === 'rejected' ? servicesRes.reason : 'Unexpected services response');
      }

      if (categoriesRes.status === 'fulfilled') {
        setCategories(categoriesRes.value.data);
      } else {
        logger.error('Ошибка загрузки категорий:', categoriesRes.reason);
      }

      if (doctorsRes.status === 'fulfilled') {
        setDoctors(doctorsRes.value.data);
      } else {
        logger.error('Ошибка загрузки врачей:', doctorsRes.reason);
      }

      if (departmentsRes.status === 'fulfilled') {
        // Backend returns {success: true, data: [...], count: N}
        setDepartments(departmentsRes.value.data?.data || []);
      } else {
        logger.error('Ошибка загрузки отделений:', departmentsRes.reason);
      }

      // ⭐ SSOT: Load queue profiles for queue_tag selection
      if (queueProfilesRes.status === 'fulfilled') {
        setQueueProfiles(queueProfilesRes.value.data?.profiles || []);
      } else {
        logger.error('Ошибка загрузки профилей очередей:', queueProfilesRes.reason);
      }

    } catch (error) {
      if (generation !== catalogLoadGenerationRef.current) return;
      setServicesRefreshFailed(true);
      logger.error('Ошибка загрузки данных:', error);
      setMessage({ type: 'error', text: t('admin2.sc_load_error') });
    } finally {
      if (generation === catalogLoadGenerationRef.current) setLoading(false);
    }
  };

  async function loadWebsiteContent(force = false) {
    if (websiteSaveInProgressRef.current) {
      websiteRefreshQueuedRef.current = true;
      logger.debug('[FIX] Queued website content refresh until save completes');
      return;
    }
    if (websiteLoadingRef.current) {
      if (force) websiteRefreshQueuedRef.current = true;
      return;
    }
    if (websiteLoaded && !force) return;

    websiteLoadingRef.current = true;
    setWebsiteLoading(true);
    setWebsiteError('');
    try {
      const response = await api.get('/services/admin/website-content');
      if (websiteRefreshQueuedRef.current) return;

      const rows = response.data as WebsiteServiceContent[];
      setWebsiteServices(rows);
      setWebsiteServiceId((current) =>
        rows.some((row) => String(row.id) === current)
          ? current
          : String(rows[0]?.id ?? '')
      );
      setWebsiteLoaded(true);
    } catch (error) {
      if (!websiteRefreshQueuedRef.current) {
        logger.error('Ошибка загрузки website-контента услуг:', error);
        setWebsiteError(t('admin2.sc_site_content_load_error'));
        setWebsiteLoaded(false);
      }
    } finally {
      websiteLoadingRef.current = false;
      setWebsiteLoading(false);
      if (websiteRefreshQueuedRef.current) {
        websiteRefreshQueuedRef.current = false;
        void loadWebsiteContent(true);
      }
    }
  }

  const toggleWebsiteEditor = () => {
    const nextOpen = !websiteOpen;
    setWebsiteOpen(nextOpen);
    if (nextOpen) void loadWebsiteContent();
  };

  const refreshWebsiteContent = () => {
    setWebsiteLoaded(false);
    if (websiteOpen || websiteLoadingRef.current) void loadWebsiteContent(true);
  };

  const refreshCatalog = () => {
    void loadData();
    refreshWebsiteContent();
  };

  const saveWebsiteContent = async (operation: WebsiteContentOperation) => {
    if (
      !selectedWebsiteService ||
      !websiteLoaded ||
      websiteLoadingRef.current ||
      websiteSaveInProgressRef.current
    ) return;
    websiteSaveInProgressRef.current = true;
    setWebsiteSaving(true);
    setWebsiteError('');
    setWebsiteNotice('');
    try {
      const response = await api.put(
        `/services/admin/website-content/${selectedWebsiteService.id}`,
        { ...websiteForm, operation }
      );
      const saved = response.data as WebsiteServiceContent;
      if (websiteDirtyServiceIdRef.current === String(saved.id)) {
        websiteDirtyServiceIdRef.current = null;
        websiteDirtyFieldsRef.current = {};
      }
      setWebsiteServices((items) => {
        const exists = items.some((item) => item.id === saved.id);
        return exists
          ? items.map((item) => item.id === saved.id ? saved : item)
          : [...items, saved];
      });
      setServices((items) => items.map((item) =>
        String(item.id) === String(saved.id)
          ? { ...item, name: saved.name_ru, active: saved.active }
          : item
      ));
      setWebsiteLoaded(true);
      setWebsiteNotice(t('admin2.sc_site_content_save_success'));
    } catch (error) {
      const responseData = (error as { response?: { data?: { detail?: unknown } } })?.response?.data;
      const detail = responseData?.detail;
      const detailMessage = typeof detail === 'object' && detail !== null
        ? (detail as { message?: string }).message
        : typeof detail === 'string' ? detail : undefined;
      setWebsiteError(detailMessage || t('admin2.sc_site_content_save_error'));
    } finally {
      websiteSaveInProgressRef.current = false;
      setWebsiteSaving(false);
      if (websiteRefreshQueuedRef.current) {
        websiteRefreshQueuedRef.current = false;
        logger.debug('[FIX] Reloading website content after save completed');
        void loadWebsiteContent(true);
      }
    }
  };

  const websiteMissingFields = selectedWebsiteService ? [
    ...(!websiteForm.name_ru.trim() ? ['name_ru'] : []),
    ...(!websiteForm.name_uz.trim() ? ['name_uz'] : []),
    ...(!websiteForm.description_ru.trim() ? ['description_ru'] : []),
    ...(!websiteForm.description_uz.trim() ? ['description_uz'] : []),
    ...(!websiteForm.slug.trim() ? ['slug'] : []),
    ...(!selectedWebsiteService.active ? ['active'] : []),
  ] : [];
  const websiteEditorUnavailable = websiteSaving || websiteLoading || !websiteLoaded;

  const websiteFieldLabel = (field: string) => {
    const keys: Record<string, string> = {
      name_ru: 'sc_site_name_ru',
      name_uz: 'sc_site_name_uz',
      description_ru: 'sc_site_description_ru',
      description_uz: 'sc_site_description_uz',
      slug: 'sc_site_slug',
      active: 'sc_status_active',
    };
    return t(`admin2.${keys[field] || field}`);
  };

  const filteredServices = services.filter((service) => {
    const matchesSearch = (service.name || '').toLowerCase().includes(searchTerm.toLowerCase());
    const matchesCategory = selectedCategory === 'all' || service.category_id === parseInt(selectedCategory);
    const matchesSpecialty = selectedSpecialty === 'all' ||
    categories.find((cat) => cat.id === service.category_id)?.specialty === selectedSpecialty;
    const matchesDepartment = selectedDepartment === 'all' || service.department_key === selectedDepartment;

    return matchesSearch && matchesCategory && matchesSpecialty && matchesDepartment;
  });

  const markUnknownPriceIds = (ids: string[]) => {
    ids.forEach(id => unknownSaveIdsRef.current.add(id));
    setUnknownSaveIds(new Set(unknownSaveIdsRef.current));
  };

  const markPriceConflict = (id: string) => {
    priceConflictIdsRef.current.add(id);
    setPriceConflictIds(new Set(priceConflictIdsRef.current));
  };

  // Explicit refresh re-establishes only the monetary baseline of this
  // editor. Its local draft is intentionally not replaced or auto-saved.
  const refreshEditorPrice = async () => {
    const owner = editorSessionRef.current;
    const id = servicePriceId(editingService?.id);
    if (!id || unknownSaveIdsRef.current.has(id) || [...pendingSavesRef.current.values()].includes(id) ||
        priceRefreshSessionRef.current === owner) return;
    priceRefreshSessionRef.current = owner;
    setPriceRefreshingSession(owner);
    setPriceRefreshErrorSession(null);
    try {
      const { data } = await api.get('/services/' + id) as { data: ServiceItem };
      if (editorSessionRef.current !== owner) return;
      if (servicePriceId(data?.id) !== id || !isPriceSnapshot(data)) {
        setPriceRefreshErrorSession(owner);
        return;
      }
      setServices(items => items.map(item => String(item.id) === id ? { ...item, ...data } : item));
      setEditingService(item => item && String(item.id) === id
        ? { ...item, price: data.price, currency: data.currency, price_revision: data.price_revision }
        : item);
      priceConflictIdsRef.current.delete(id);
      setPriceConflictIds(new Set(priceConflictIdsRef.current));
      setPriceReviewSession(owner);
    } catch {
      if (editorSessionRef.current === owner) setPriceRefreshErrorSession(owner);
    } finally {
      if (priceRefreshSessionRef.current === owner) {
        priceRefreshSessionRef.current = null;
        setPriceRefreshingSession(null);
      }
    }
  };

  // A background Add must not replace the owner of an open editor or price refresh.
  const openAddEditor = () => {
    if (showAddForm || editingService !== null) return;
    editorSessionRef.current += 1;
    setShowAddForm(true);
  };

  const handleSaveService = async (serviceData: Record<string, unknown>) => {
    const owner = editorSessionRef.current;
    const serviceId = editingService ? String(editingService.id) : null;
    const pending = pendingSavesRef.current;
    const monetaryEdit = editingService !== null && hasPriceChangeKeys(serviceData);
    if (pending.has(owner) || (serviceId !== null && ([...pending.values()].includes(serviceId) ||
        unknownSaveIdsRef.current.has(serviceId) || priceConflictIdsRef.current.has(serviceId)))) return;
    // Reject missing/stale form tokens locally. Never take a fresh revision
    // from the catalog list at send time (that would rebase a stale draft).
    if (monetaryEdit && (!isPriceSnapshot(editingService) || !isPriceRevision(serviceData.expected_price_revision) ||
        serviceData.expected_price_revision !== editingService?.price_revision)) return;
    pending.set(owner, serviceId);
    setPendingSaves(new Map(pending));
    if (serviceId !== null) setMessage({ type: '', text: '' });
    try {
      logger.log('🔄 Отправляем данные услуги:', serviceData);

      let savedService: Record<string, unknown>;
      if (editingService) {
        // Keep monetary values paired with their last confirmed revision.
        // A reopened or batch editor must never capture unconfirmed money
        // while a prior request is in flight. Other fields remain optimistic.
        const previousService = services.find(s => String(s.id) === serviceId) ?? editingService;
        const optimisticChanges = { ...serviceData };
        delete optimisticChanges.expected_price_revision;
        delete optimisticChanges.price;
        delete optimisticChanges.currency;
        const optimisticService: ServiceItem = { ...previousService, ...optimisticChanges } as ServiceItem;
        setServices(prevServices =>
          prevServices.map(s => String(s.id) === serviceId ? optimisticService : s)
        );

        try {
          const response = (await api.put(`/services/${editingService.id}`, serviceData)) as import('axios').AxiosResponse<Record<string, unknown>>;
          savedService = response.data as Record<string, unknown>;
          if (monetaryEdit && !verifiesPriceMutation(editingService, serviceData, savedService as ServiceItem)) {
            // A legacy/mixed backend can acknowledge a write without honoring
            // the revision contract. Do not report confirmed protection.
            setServices(items => items.map(item => String(item.id) === serviceId ? previousService : item));
            markUnknownPriceIds([String(editingService.id)]);
            return;
          }
          const savedServiceId = savedService.id as string | number;

          // Обновляем с реальными данными от сервера
          setServices(prevServices =>
            prevServices.map(s => String(s.id) === String(savedServiceId) ? { ...s, ...savedService } as ServiceItem : s)
          );
        } catch (error) {
          // ❌ ОТКАТ: Возвращаем старое состояние при ошибке
          setServices(prevServices =>
            prevServices.map(s => String(s.id) === serviceId ? previousService : s)
          );
          throw error;
        }
      } else {
        const response = (await api.post('/services', serviceData)) as import('axios').AxiosResponse<Record<string, unknown>>;
        savedService = response.data as Record<string, unknown>;
        const savedServiceItem = savedService as unknown as ServiceItem;

        // ✅ ОПТИМИСТИЧНОЕ ДОБАВЛЕНИЕ: Добавляем в список сразу
        setServices(prevServices => [savedServiceItem, ...prevServices]);
      }

      if (editorSessionRef.current === owner) {
        setMessage({
          type: 'success',
          text: editingService ? t('admin2.sc_service_updated') : t('admin2.sc_service_created')
        });
        editorSessionRef.current += 1;
        setEditingService(null);
        setShowAddForm(false);
      }
      refreshWebsiteContent();
    } catch (error) {
      logger.error('Ошибка сохранения:', error);

      // A request with no transport response may have committed or may
      // still commit later. Only existing-service PUTs are in this scope.
      if (serviceId !== null && isUnknownTransportOutcome(error)) {
        markUnknownPriceIds([serviceId]);
        return;
      }
      if (serviceId !== null && isPriceRevisionConflict(error)) {
        markPriceConflict(serviceId);
        if (editorSessionRef.current === owner) setPriceReviewSession(null);
        return;
      }

      // ✅ ПАРСИНГ ДЕТАЛЬНЫХ ОШИБОК ОТ BACKEND
      let errorMessage = t('admin2.sc_save_error_default');
      const errAny = error as Record<string, unknown> & { message?: string };
      const errResponse = errAny?.response as Record<string, unknown> | undefined;
      const errorData = (errResponse?.data as Record<string, unknown>) || {};

      if (errorData.detail) {
        if (typeof errorData.detail === 'string') {
          errorMessage = errorData.detail;
        } else if (Array.isArray(errorData.detail)) {
          // Pydantic validation errors
          const errors = errorData.detail.map((err: Record<string, unknown>) => {
            const loc = err.loc as unknown[] | undefined;
            const field = loc ? loc.join('.') : 'unknown';
            return `${field}: ${err.msg}`;
          }).join('; ');
          errorMessage = t('admin2.sc_validation_error', { errors });
        } else if ((errorData.detail as { message?: string }).message) {
          errorMessage = (errorData.detail as { message: string }).message;
        }
      } else if (errResponse?.status === 409) {
        errorMessage = t('admin2.sc_code_conflict');
      } else if (errResponse?.status === 422) {
        errorMessage = t('admin2.sc_invalid_format');
      } else if (errAny.message) {
        errorMessage = errAny.message;
      }

      if (editorSessionRef.current === owner) setMessage({ type: 'error', text: errorMessage });
    } finally {
      // An older editor releases only its own request, never another editor's.
      pending.delete(owner);
      setPendingSaves(new Map(pending));
    }
  };

  const handleDeleteService = async (serviceId: string | number) => {
    // P-013 fix: replaced native confirm() with shared useConfirm hook.
    const ok = await confirm({
      title: t('admin2.delete_service_title'),
      message: t('admin2.sc_delete_message'),
      description: t('admin2.sc_delete_description'),
      confirmLabel: t('admin2.delete_confirm'),
      cancelLabel: t('admin2.cancel'),
      intent: 'danger',
    });
    if (!ok) return;

    // Сохраняем старое состояние для отката
    const oldServices = [...services];
    const serviceToDelete = services.find(s => s.id === serviceId);

    try {
      // ✅ ОПТИМИСТИЧНОЕ УДАЛЕНИЕ: Деактивируем в UI сразу
      setServices(prevServices =>
        prevServices.map(s => s.id === serviceId ? { ...s, active: false } : s)
      );

      const response = (await api.delete(`/services/${serviceId}`)) as import('axios').AxiosResponse<Record<string, unknown>>;
      const responseData = response.data as Record<string, unknown>;

      // Обновляем с реальными данными от сервера
      if (responseData.active === false) {
        setServices(prevServices =>
          prevServices.map(s => s.id === serviceId ? { ...s, active: false } : s)
        );
      }

      setMessage({ type: 'success', text: String(responseData.message || t('admin2.sc_service_deleted')) });
      refreshWebsiteContent();
    } catch (error) {
      // ❌ ОТКАТ: Возвращаем старое состояние при ошибке
      setServices(oldServices);

      logger.error('Ошибка удаления:', error);
      const errAny = error as Record<string, unknown> & { response?: { data?: { detail?: string } } };
      setMessage({ type: 'error', text: errAny?.response?.data?.detail || t('admin2.sc_delete_error_default') });
    }
  };

  const getCategoryName = (categoryId: string | number | undefined) => {
    if (categoryId === undefined) return t('admin2.sc_no_category');
    const category = categories.find((cat) => cat.id === categoryId);
    return category?.name_ru || t('admin2.sc_no_category');
  };

  const getCategorySpecialty = (categoryId: string | number | undefined) => {
    if (categoryId === undefined) return undefined;
    const category = categories.find((cat) => cat.id === categoryId);
    return category?.specialty;
  };

  const getSpecialtyIcon = (specialty: string | undefined) => {
    const IconComponent = specialtyIcons[specialty || ''] || Package;
    return IconComponent;
  };

  const toggleServiceSelection = (serviceId: string | number) => {
    const newSelected = new Set<string | number>(selectedServiceIds);
    if (newSelected.has(serviceId)) {
      newSelected.delete(serviceId);
    } else {
      newSelected.add(serviceId);
    }
    setSelectedServiceIds(newSelected);
  };

  // Refresh can temporarily omit a selected service. Only current rows are
  // actionable, while the underlying selection survives if the row returns.
  const existingSelectedServices = services.filter(service => selectedServiceIds.has(service.id));
  const hiddenSelectedCount = existingSelectedServices.length -
    filteredServices.filter(service => selectedServiceIds.has(service.id)).length;

  const allFilteredServicesSelected = filteredServices.length > 0 &&
    filteredServices.every(service => selectedServiceIds.has(service.id));

  const toggleSelectAll = () => {
    if (filteredServices.length === 0) return;
    setSelectedServiceIds(current => {
      const next = new Set(current);
      const clearVisible = filteredServices.every(service => current.has(service.id));
      // Selection persists across filters; this checkbox changes visible IDs only.
      for (const service of filteredServices) {
        if (clearVisible) next.delete(service.id);
        else next.add(service.id);
      }
      return next;
    });
  };

  const handleBatchEditComplete = () => {
    setShowBatchEdit(false);
    setSelectedServiceIds(new Set());
    refreshCatalog();
  };

  // A catalog-list refresh must not unmount an already-open editor/draft.
  if (loading && !editingService && !showAddForm && !showBatchEdit) {
    return (
      <Card
        variant="default"
        className="p-6">

        <div className="admin-flex-center-justify">
          <RefreshCw className="admin-spinner-20-mr-8" size={20} />
          <span className="admin-load-text-primary">{t('admin2.sc_loading_catalog')}</span>
        </div>
      </Card>);

  }

  return (
    <div className="flex flex-col gap-6">
      {/* Заголовок */}
      <div className="flex items-center justify-between">
        <div>
          <h2 className="admin-page-h2-xl-semi-primary-m0">
            {t('admin2.sc_page_title')}
          </h2>
          <p className="admin-header-p-mt-4-sm-secondary">
            {t('admin2.sc_page_subtitle')}
          </p>
        </div>

        <div className="admin-form-row-gap-12">
          {existingSelectedServices.length > 0 && (
            <Button
              variant="outline"
              onClick={() => setShowBatchEdit(true)}
              className="admin-btn-filter-active-catalog"
            >
              <CheckSquare size={16} className="mr-2" />
              {t('admin2.sc_edit_count_btn', { count: existingSelectedServices.length })}
              {hiddenSelectedCount > 0 && (
                <span>{' · '}{t('admin2.sc_hidden_selected_count', { count: hiddenSelectedCount })}</span>
              )}
            </Button>
          )}
          <Button variant="outline" onClick={refreshCatalog} disabled={loading}>
            <RefreshCw size={16} className="mr-2" />
            {t('admin2.sc_refresh_btn')}
          </Button>
          <Button disabled={showAddForm || editingService !== null} onClick={openAddEditor}>
            <Plus size={16} className="mr-2" />
            {t('admin2.sc_add_btn')}
          </Button>
        </div>
      </div>

      {/* Сообщения */}
      {message.text &&
      <Alert
        type={message.type === 'success' ? 'success' : 'error'}
        title={message.text}
        onClose={() => setMessage({ type: '', text: '' })} />

      }

      <Card variant="default" className="p-6">
        <div className="admin-flex items-center justify-between gap-8">
          <div>
            <h3 className="admin-title-20">{t('admin2.sc_site_content_title')}</h3>
            <p className="admin-hint-text-12-secondary-mt-4">{t('admin2.sc_site_content_help')}</p>
          </div>
          <Button type="button" variant="outline" onClick={toggleWebsiteEditor} aria-expanded={websiteOpen} aria-controls="service-website-editor">
            <Globe size={16} aria-hidden="true" />
            {websiteOpen ? t('admin2.sc_site_content_close') : t('admin2.sc_site_content_open')}
          </Button>
        </div>
        {websiteOpen && (
          <div id="service-website-editor" className="admin-flex-col-16 mt-16">
            {websiteLoading && <p role="status">{t('admin2.sitepub_loading')}</p>}
            {websiteError && <Alert type="error" title={websiteError} />}
            {websiteNotice && <Alert type="success" title={websiteNotice} />}
            {!websiteLoading && websiteLoaded && websiteServices.length === 0 && (
              <p role="status" className="admin-hint-text-12-secondary-mt-4">
                {t('admin2.sc_site_content_empty')}
              </p>
            )}
            {websiteServices.length > 0 && (
              <div className="admin-flex-col-16">
            <div className="admin-grid-auto-250-12">
              <div>
                <Label htmlFor="service-website-selector" className="admin-label-block-sm-med-primary-mb-8">
                  {t('admin2.sc_site_service_label')}
                </Label>
                <Select
                  id="service-website-selector"
                  value={websiteServiceId}
                  onValueChange={(value) => setWebsiteServiceId(String(value))}
                  options={websiteServices.map((item) => ({
                    value: String(item.id),
                    label: `${item.name_ru} · ${item.show_on_website ? t('admin2.sitepub_status_published') : t('admin2.sitepub_status_draft')}`,
                  }))}
                />
              </div>
              {selectedWebsiteService && (
                <div className="admin-flex items-end gap-8">
                  <Badge variant={selectedWebsiteService.show_on_website ? 'success' : 'outline'}>
                    {selectedWebsiteService.show_on_website
                      ? t('admin2.sitepub_status_published')
                      : t('admin2.sitepub_status_draft')}
                  </Badge>
                  {!selectedWebsiteService.active && (
                    <span className="admin-hint-text-12-secondary-mt-4">
                      {t('admin2.sc_site_active_required')}
                    </span>
                  )}
                </div>
              )}
            </div>

            {selectedWebsiteService && (
              <>
                <div className="admin-grid-auto-250-12">
                  <div>
                    <Label htmlFor="service-site-name-ru" required className="admin-label-block-sm-med-primary-mb-8">
                      {t('admin2.sc_site_name_ru')}
                    </Label>
                    <Input
                      id="service-site-name-ru"
                      value={websiteForm.name_ru}
                      onChange={(event) => updateWebsiteField('name_ru', event.target.value)}
                      disabled={websiteEditorUnavailable}
                      maxLength={256}
                    />
                  </div>
                  <div>
                    <Label htmlFor="service-site-name-uz" required className="admin-label-block-sm-med-primary-mb-8">
                      {t('admin2.sc_site_name_uz')}
                    </Label>
                    <Input
                      id="service-site-name-uz"
                      value={websiteForm.name_uz}
                      onChange={(event) => updateWebsiteField('name_uz', event.target.value)}
                      disabled={websiteEditorUnavailable}
                      maxLength={256}
                    />
                  </div>
                  <div>
                    <Label htmlFor="service-site-slug" required className="admin-label-block-sm-med-primary-mb-8">
                      {t('admin2.sc_site_slug')}
                    </Label>
                    <Input
                      id="service-site-slug"
                      value={websiteForm.slug}
                      onChange={(event) => updateWebsiteField('slug', event.target.value)}
                      disabled={websiteEditorUnavailable || selectedWebsiteService.slug_locked}
                      maxLength={160}
                    />
                    {selectedWebsiteService.slug_locked && (
                      <p className="admin-hint-text-12-secondary-mt-4">{t('admin2.sc_site_slug_locked')}</p>
                    )}
                  </div>
                  <div>
                    <Label htmlFor="service-site-description-ru" required className="admin-label-block-sm-med-primary-mb-8">
                      {t('admin2.sc_site_description_ru')}
                    </Label>
                    <Textarea
                      id="service-site-description-ru"
                      value={websiteForm.description_ru}
                      onChange={(event) => updateWebsiteField('description_ru', event.target.value)}
                      disabled={websiteEditorUnavailable}
                      minRows={3}
                    />
                  </div>
                  <div>
                    <Label htmlFor="service-site-description-uz" required className="admin-label-block-sm-med-primary-mb-8">
                      {t('admin2.sc_site_description_uz')}
                    </Label>
                    <Textarea
                      id="service-site-description-uz"
                      value={websiteForm.description_uz}
                      onChange={(event) => updateWebsiteField('description_uz', event.target.value)}
                      disabled={websiteEditorUnavailable}
                      minRows={3}
                    />
                  </div>
                </div>

                {websiteMissingFields.length > 0 && (
                  <p role="status" className="admin-hint-text-12-secondary-mt-4">
                    {t('admin2.sc_site_missing_fields')}: {websiteMissingFields.map(websiteFieldLabel).join(', ')}
                  </p>
                )}

                <div className="admin-flex-wrap-8">
                  {!selectedWebsiteService.show_on_website && (
                    <Button type="button" variant="outline" onClick={() => void saveWebsiteContent('save_draft')} disabled={websiteEditorUnavailable}>
                      {websiteSaving ? t('admin2.sitepub_saving') : t('admin2.sitepub_save_draft')}
                    </Button>
                  )}
                  {selectedWebsiteService.show_on_website && (
                    <Button type="button" variant="outline" onClick={() => void saveWebsiteContent('save_published')} disabled={websiteEditorUnavailable || websiteMissingFields.length > 0}>
                      {websiteSaving ? t('admin2.sitepub_saving') : t('admin2.sitepub_save_published')}
                    </Button>
                  )}
                  {!selectedWebsiteService.show_on_website && (
                    <Button type="button" onClick={() => void saveWebsiteContent(selectedWebsiteService.website_first_published_at ? 'republish' : 'publish')} disabled={websiteEditorUnavailable || websiteMissingFields.length > 0}>
                      {websiteSaving
                        ? t('admin2.sitepub_saving')
                        : selectedWebsiteService.website_first_published_at
                          ? t('admin2.sitepub_republish')
                          : t('admin2.sitepub_publish')}
                    </Button>
                  )}
                  {selectedWebsiteService.show_on_website && (
                    <Button type="button" variant="outline" onClick={() => void saveWebsiteContent('unpublish')} disabled={websiteEditorUnavailable}>
                      {t('admin2.sitepub_unpublish')}
                    </Button>
                  )}
                </div>
              </>
            )}
          </div>
            )}
          </div>
        )}
      </Card>

      {/* Фильтры */}
      <Card
        variant="default"
        className="p-6">

        <div className="admin-grid-auto-250-12">
          <div>
            <label className="admin-label-block-sm-med-primary-mb-8">
              {t('admin2.sc_filter_search_label')}
            </label>
            <Input
              type="text"
              value={searchTerm}
              onChange={(e) => setSearchTerm(e.target.value)}
              placeholder={t('admin2.sc_filter_search_ph')}
              icon={Search}
              iconPosition="left" />
          </div>

          <div>
            <label className="admin-label-block-sm-med-primary-mb-8">
              {t('admin2.sc_filter_specialty_label')}
            </label>
            <Select
              value={selectedSpecialty}
              // RQ-06.c: onValueChange is the canonical Select contract (see
              // RQ-06.b). The legacy onChange emits an event object, so
              // String(value) stored '[object Object]' in the filter state and
              // emptied the list.
              onValueChange={(value) => setSelectedSpecialty(String(value))}
              options={[
              { value: 'all', label: t('admin2.sc_filter_specialty_all') },
              { value: 'cardiology', label: t('admin2.sc_filter_specialty_cardiology') },
              { value: 'dermatology', label: t('admin2.sc_filter_specialty_dermatology') },
              { value: 'stomatology', label: t('admin2.sc_filter_specialty_stomatology') },
              { value: 'laboratory', label: t('admin2.sc_filter_specialty_laboratory') },
              { value: 'physiotherapy', label: t('admin2.sc_filter_specialty_physiotherapy') }]
              } />
          </div>

          <div>
            <label className="admin-label-14-500-primary-mb-8">
              {t('admin2.sc_filter_category_label')}
            </label>
            <Select
              value={selectedCategory}
              // RQ-06.c: canonical onValueChange — the legacy onChange emitted
              // an event object, so String(value) made parseInt(selectedCategory)
              // NaN and the category filter hid every service.
              onValueChange={(value) => setSelectedCategory(String(value))}
              options={[
              { value: 'all', label: t('admin2.sc_filter_category_all') },
              ...categories.map((category) => ({
                // RQ-06.d: string option value — the canonical Select trigger
                // matches its value with strict === against the string filter
                // state, so a numeric id here resets the trigger label.
                value: String(category.id),
                label: category.name_ru
              }))]
              } />
          </div>

          <div>
            <label className="admin-label-14-500-primary-mb-8">
              {t('admin2.sc_filter_department_label')}
            </label>
            <Select
              value={selectedDepartment}
              // RQ-06.c: canonical onValueChange — the legacy onChange emitted
              // an event object, so String(value) stored '[object Object]' in
              // the department filter state and emptied the list.
              onValueChange={(value) => setSelectedDepartment(String(value))}
              options={[
              { value: 'all', label: t('admin2.sc_filter_department_all') },
              ...departments.map((dept) => ({
                value: dept.key,
                label: dept.name_ru
              }))]
              } />
          </div>
        </div>
      </Card>

      {/* Статистика */}
      <div className="admin-grid-auto-200">
        <Card
          variant="default"
          className="p-6">

          <div className="text-center">
            <div className="admin-stat-num-xl-bold-dynamic-m0 admin-stat-info">
              {services.length}
            </div>
            <div className="admin-stat-label-sm-secondary-mt-4">
              {t('admin2.sc_stat_total')}
            </div>
          </div>
        </Card>
        <Card
          variant="default"
          className="p-6">

          <div className="text-center">
            <div className="admin-stat-num-xl-bold-dynamic-m0 admin-stat-success">
              {services.filter((s) => s.active).length}
            </div>
            <div className="admin-stat-label-sm-secondary-mt-4">
              {t('admin2.sc_stat_active')}
            </div>
          </div>
        </Card>
        <Card
          variant="default"
          className="p-6">

          <div className="text-center">
            <div className="admin-stat-num-xl-bold-dynamic-m0 admin-stat-warning">
              {categories.length}
            </div>
            <div className="admin-stat-label-sm-secondary-mt-4">
              {t('admin2.sc_stat_categories')}
            </div>
          </div>
        </Card>
        <Card
          variant="default"
          className="p-6">

          <div className="text-center">
            <div className="admin-stat-num-xl-bold-dynamic-m0 admin-stat-accent">
              {filteredServices.length}
            </div>
            <div className="admin-stat-label-sm-secondary-mt-4">
              {t('admin2.sc_stat_filtered')}
            </div>
          </div>
        </Card>
      </div>

      {/* Таблица услуг */}
      <Card
        variant="default"
        className="admin-card-p-0-overflow-hidden">

        <DataTable
          columns={[
          {
            key: 'select',
            title: (
              <Checkbox aria-label="Select all filtered services" checked={allFilteredServicesSelected}
                onChange={toggleSelectAll}
                className="admin-checkbox-cursor-pointer"
              />
            ),
            width: '40px'
          },
          { key: 'service', title: t('admin2.col_service'), width: '23%' },
          { key: 'category', title: t('admin2.col_category'), width: '14%' },
          { key: 'price', title: t('admin2.col_price'), width: '13%' },
          { key: 'duration', title: t('admin2.col_duration'), width: '10%' },
          { key: 'doctor', title: t('admin2.col_doctor'), width: '12%' },
          { key: 'status', title: t('admin2.col_active'), width: '10%' },
          { key: 'actions', title: t('admin2.col_actions'), width: '12%' }]
          }
          data={filteredServices.map((service) => {
              const specialty = getCategorySpecialty(service.category_id);
              const SpecialtyIcon = getSpecialtyIcon(specialty);
              const doctor = doctors.find((d) => d.id === service.doctor_id);
              const canonicalCode = service.service_code || service.code;
              const hasLegacyCodeMismatch =
                service.code &&
                service.service_code &&
                service.code !== service.service_code;

            return {
              id: service.id,
              select:
              <Checkbox aria-label={`Select service ${service.name || service.id}`} checked={selectedServiceIds.has(service.id)} onChange={() => toggleServiceSelection(service.id)}
                className="admin-checkbox-cursor-pointer"
              />,
              service:
              <div className="flex items-center justify-center">
                  <SpecialtyIcon
                  size={20}
                  className="admin-specialty-icon-20"
                  style={{ '--admin-icon-color': specialtyColors[specialty || ''] || 'var(--mac-text-tertiary)' } as CSSProperties} />

                  <div>
                    <div className="admin-service-name">
                      {service.name}
                    </div>
                    {canonicalCode &&
                  <div className="admin-service-code">
                        {t('admin2.sc_cell_code', { code: canonicalCode })}
                      </div>
                    }
                    {hasLegacyCodeMismatch &&
                  <div className="admin-service-legacy-code">
                        Legacy code: {service.code}
                      </div>
                  }
                  </div>
                </div>,

              category:
              <Badge variant="outline">
                  {getCategoryName(service.category_id)}
                </Badge>,

              price:
              <div className="admin-service-price">
                  {service.price != null ? `${service.price.toLocaleString()} ${service.currency || '—'}` : t('admin2.sc_cell_price_not_set')}
                </div>,

              duration:
              <div className="admin-service-duration">
                  {service.duration_minutes ? t('admin2.sc_cell_duration', { minutes: service.duration_minutes }) : '—'}
                </div>,

              doctor:
              <div className="admin-service-doctor">
                  {doctor ? doctor.user?.full_name || t('admin2.sc_cell_doctor_default', { id: doctor.id }) : '—'}
                </div>,

              status:
              <Badge variant={service.active ? 'success' : 'error'}>
                  {service.active ? t('admin2.sc_status_active') : t('admin2.sc_status_inactive')}
                </Badge>,

              actions:
              <div className="admin-form-row-gap-8">
                  <Button
                  type="button"
                  size="small"
                  variant="outline"
                  aria-label={`View change history for ${service.name}`}
                  onClick={() => setShowHistory({ serviceId: service.id, serviceName: service.name || String(service.id) })}
                  className="admin-icon-square-btn"
                  title={t('admin2.sc_action_history_title')}>
                    <History aria-hidden="true" size={14} />
                  </Button>
                  <Button
                  type="button"
                  size="small"
                  variant="outline"
                  aria-label={`Edit service ${service.name}`}
                  disabled={showAddForm || editingService !== null}
                  onClick={() => {
                    // A background row must not discard the active editor.
                    if (showAddForm || editingService !== null) return;
                    editorSessionRef.current += 1;
                    setEditingService(service);
                  }}
                  className="admin-icon-square-btn"
                  title={t('admin2.sc_action_edit_title')}>
                    <Edit aria-hidden="true" size={14} />
                  </Button>
                  <Button
                  type="button"
                  size="small"
                  variant="outline"
                  aria-label={`Delete service ${service.name}`}
                  onClick={() => handleDeleteService(service.id)}
                  className="admin-icon-square-btn-error"
                  title={t('admin2.sc_action_delete_title')}>
                    <Trash2 aria-hidden="true" size={14} />
                  </Button>
                </div>

            };
          })}
          emptyState={
          <AppEmpty
                icon={Package}
                title={t('admin2.sc_empty_title')}
                description={searchTerm || selectedCategory !== 'all' || selectedSpecialty !== 'all' || selectedDepartment !== 'all' ?
                t('admin2.sc_empty_desc_filtered') :
                t('admin2.sc_empty_desc_initial')}
                action={
                <Button disabled={showAddForm || editingService !== null} onClick={openAddEditor}>
                      <Plus className="w-4 h-4 mr-2" />
                      {t('admin2.sc_add_btn')}
                    </Button>
                } />
          } />

      </Card>

      {/* UX Audit Admin #1.4: форма в modal overlay вместо inline внизу страницы. */}
      {(showAddForm || editingService) &&
      <div className="admin-modal-overlay">
        <div className="admin-modal-body-catalog-700">
      <ServiceForm
        key={editingService ? String(editingService.id) : 'new'}
        service={editingService}
        categories={categories}
        doctors={doctors}
        departments={departments}
        queueProfiles={queueProfiles}
        setMessage={setMessage}
        onSave={handleSaveService}
        isSaving={pendingSaves.has(editorSessionRef.current)}
        isPriorServiceSaving={editingService !== null && [...pendingSaves.values()].includes(String(editingService.id)) && !pendingSaves.has(editorSessionRef.current)}
        isSaveOutcomeUnknown={editingService !== null && unknownSaveIds.has(String(editingService.id))}
        isPriceConflict={editingService !== null && priceConflictIds.has(String(editingService.id))}
        isPriceRefreshing={priceRefreshingSession === editorSessionRef.current}
        priceRefreshFailed={priceRefreshErrorSession === editorSessionRef.current}
        priceReviewReady={priceReviewSession === editorSessionRef.current}
        onRefreshPrice={refreshEditorPrice}
        onCancel={() => {
          editorSessionRef.current += 1;
          setShowAddForm(false);
          setEditingService(null);
        }} />
        </div>
      </div>

      }

      {/* История изменений */}
      {showHistory && (
        <div className="admin-modal-overlay">
          <div className="admin-modal-body-catalog">
            <Button
              type="button"
              variant="outline"
              title="Close service history"
              aria-label="Close service history"
              onClick={() => setShowHistory(null)}
              className="admin-modal-close-btn-catalog"
            >
              <X aria-hidden="true" size={16} />
            </Button>
            <ServiceAuditHistory
              serviceId={showHistory.serviceId}
              serviceName={showHistory.serviceName}
            />
          </div>
        </div>
      )}

      {/* Batch редактирование */}
      {showBatchEdit && (
        <div className="admin-modal-overlay">
          <div className="admin-modal-body-catalog-700">
            <ServiceBatchEdit
              selectedServices={existingSelectedServices}
              selectionRefreshing={loading}
              selectionRefreshFailed={servicesRefreshFailed}
              onRetrySelection={() => void loadData()}
              categories={categories}
              blockedPriceIds={[...unknownSaveIds, ...Array.from(pendingSaves.values()).filter((id): id is string => id !== null)]}
              blockedMixedBatchIds={[...unknownMixedBatchIds]}
              conflictPriceIds={[...priceConflictIds]}
              onUnknownPriceOutcome={markUnknownPriceIds}
              onUnknownMixedBatchOutcome={ids => setUnknownMixedBatchIds(previous => new Set([...previous, ...ids]))}
              onComplete={handleBatchEditComplete}
              onCancel={() => setShowBatchEdit(false)}
            />
          </div>
        </div>
      )}
      {/* P-013 fix: portal-mounted ConfirmDialog rendered once per panel */}
      {confirmDialog}
    </div>);

};

// Компонент формы услуги с вкладками
// ⭐ SSOT: Redesigned with tabs for better UX, removed duplicate fields
const ServiceForm = ({ service, categories, doctors, queueProfiles = [], setMessage, onSave, onCancel, departments, isSaving, isPriorServiceSaving, isSaveOutcomeUnknown, isPriceConflict, isPriceRefreshing, priceRefreshFailed, priceReviewReady, onRefreshPrice }: { service?: Record<string, unknown> | null; categories: CategoryItem[]; doctors: DoctorItem[]; queueProfiles: QueueProfileItem[]; setMessage: (msg: { type: string; text: string }) => void; onSave: (serviceData: Record<string, unknown>) => Promise<void> | void; onCancel: () => void; departments: DepartmentItem[]; isSaving: boolean; isPriorServiceSaving: boolean; isSaveOutcomeUnknown: boolean; isPriceConflict: boolean; isPriceRefreshing: boolean; priceRefreshFailed: boolean; priceReviewReady: boolean; onRefreshPrice: () => void }) => {
  const { t: rawT } = useTranslation();
  const t = rawT;
  const unknownSaveWarningId = useId();
  const priceConflictWarningId = useId();
  const priceInputErrorId = useId();
  const [priceBadInput, setPriceBadInput] = useState(false);
  const [activeTab, setActiveTab] = useState('basic'); // 'basic', 'queue', 'options'
  const [showPreview, setShowPreview] = useState(false); // ✅ PREVIEW: Show changes preview
  const [formData, setFormData] = useState<Record<string, unknown>>({
    name: service?.name || '',
    code: service?.code || service?.service_code || '', // Unified: use code as primary
    // RQ-06.d: the select value contract is string ('' | '3'). Stringify the
    // incoming numeric ids at init, otherwise the edit form reopens with a
    // numeric value that cannot match its string option values and the trigger
    // falls back to the placeholder.
    category_id: service?.category_id ? String(service.category_id) : '',
    price: service?.price ?? '',
    // A persisted unknown currency is not the new-service default.
    currency: service ? service.currency ?? '' : 'UZS',
    duration_minutes: service?.duration_minutes || 30,
    doctor_id: service?.doctor_id ? String(service.doctor_id) : '',
    active: service?.active !== undefined ? service.active : true,
    department_key: service?.department_key || '',
    queue_tag: service?.queue_tag || '',
    requires_doctor: service?.requires_doctor || false,
    is_consultation: service?.is_consultation || false,
    allow_doctor_price_override: service?.allow_doctor_price_override || false
  });

  // Keep the source lexeme until validation. Native number inputs can expose an
  // empty value for badInput; that is not an intentional clear.
  const rawPrice = formData.price;
  const priceIsEmpty = rawPrice == null || rawPrice === '';
  const draftPrice = priceIsEmpty ? null : parseExactPrice(typeof rawPrice === 'number' ? String(rawPrice) : rawPrice);
  const invalidPricePrecision = priceBadInput || (!priceIsEmpty && (draftPrice === null || draftPrice < 0));

  // Only an explicit refresh changes the editor's monetary baseline. Carry
  // the currently edited values forward, but adopt fresh untouched values, so
  // a concurrent price or currency change cannot become an accidental write.
  // Adjust during render to avoid a transient submit against mismatched data.
  const [draftBaseline, setDraftBaseline] = useState(service);
  if (draftBaseline !== service) {
    setDraftBaseline(service);
    if (draftBaseline && service) {
      setFormData({
        ...formData,
        price: !invalidPricePrecision && sameServicePrice(draftPrice, draftBaseline.price) ? service.price ?? '' : formData.price,
        currency: formData.currency === (draftBaseline.currency ?? '') ? service.currency ?? '' : formData.currency
      });
      setShowPreview(false);
    }
  }

  // Compare with the editor's original monetary values, not the live table.
  // Keep null/zero distinct and omit monetary fields on unrelated edits.
  const priceChanged = Boolean(service && !invalidPricePrecision && !sameServicePrice(draftPrice, service.price));
  const currencyChanged = Boolean(service && formData.currency !== (service.currency ?? ''));
  // Protect a manual monetary draft without invoking the save/preview flow.
  // Invalid source text can represent an unsaved edit even when parsing yields null.
  const dirtyPriceDraft = priceBadInput || (invalidPricePrecision
    ? String(rawPrice ?? '') !== String(service?.price ?? '')
    : !sameServicePrice(draftPrice, service?.price ?? null));
  useBeforeUnload(dirtyPriceDraft || formData.currency !== (service ? service.currency ?? '' : 'UZS'));
  const missingPriceRevision = Boolean(service && (priceChanged || currencyChanged) && !isPriceSnapshot(service as ServiceItem));
  const needsPriceRefresh = isPriceConflict || missingPriceRevision;
  const isSubmitBlocked = isSaving || isPriorServiceSaving || isSaveOutcomeUnknown || needsPriceRefresh || isPriceRefreshing || invalidPricePrecision;

  // State для проверки дубликатов
  const [codeWarning, setCodeWarning] = useState('');
  const [checkingDuplicates, setCheckingDuplicates] = useState(false);

  // Async проверка дубликатов для code
  useEffect(() => {
    if (!formData.code || String(formData.code ?? '').length < 2) {
      setCodeWarning('');
      return;
    }

    const normalizedCode = normalizeServiceCode(String(formData.code ?? ''));
    if (!isValidServiceCode(normalizedCode)) {
      setCodeWarning('');
      return;
    }

    const timeoutId = setTimeout(async () => {
      try {
        setCheckingDuplicates(true);
        const response = (await api.get('/services')) as import('axios').AxiosResponse<Record<string, unknown>>;
        const services = (response.data as unknown as Array<{ code?: string; service_code?: string; id?: string | number; name?: string }>) || [];
        const duplicate = services.find(
          (s) => (s.code === normalizedCode || s.service_code === normalizedCode) && s.id !== service?.id
        );
        if (duplicate) {
          setCodeWarning(t('admin2.sc_code_duplicate_warning', { code: normalizedCode, name: duplicate.name }));
        } else {
          setCodeWarning('');
        }
      } catch (error) {
        logger.error('Ошибка проверки дубликатов:', error);
      } finally {
        setCheckingDuplicates(false);
      }
    }, 500);

    return () => clearTimeout(timeoutId);
  }, [formData.code, service?.id, t]);

  const selectedFormCategory = categories.find(
    (category) => category.id === parseInt(String(formData.category_id), 10)
  );
  const selectedServiceGroup = resolveServiceGroup({
    queueTag: formData.queue_tag,
    departmentKey: formData.department_key,
    categorySpecialty: selectedFormCategory?.specialty
  });
  const allowedPrefixes = getAllowedPrefixesForGroup(selectedServiceGroup);
  const normalizedCode = formData.code ? normalizeServiceCode(String(formData.code)) : '';
  const codePrefix = normalizedCode ? normalizedCode.charAt(0).toUpperCase() : '';
  const codePrefixMismatch =
    Boolean(
      normalizedCode &&
      isValidServiceCode(normalizedCode) &&
      allowedPrefixes.length &&
      codePrefix &&
      !allowedPrefixes.includes(codePrefix)
    );
  const expectedPrefixLabel = allowedPrefixes.length ? allowedPrefixes.join(' / ') : '';
  const selectedGroupLabel = selectedServiceGroup
    ? getServiceGroupLabel(selectedServiceGroup, t)
    : '';

  // Auto-extract category_code from code prefix (guarded by prefix alignment checks)
  const derivedCategoryCode = formData.code ? String(formData.code).charAt(0).toUpperCase() : '';

  const handleSubmit = (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (isSubmitBlocked) return;

    if (!String(formData.name ?? '').trim()) {
      notify.warning(t('admin2.service_name_required'));
      return;
    }

    if (codePrefixMismatch) {
      const errorText = selectedGroupLabel
        ? t('admin2.sc_code_mismatch_error_with_group', { code: normalizedCode, group: selectedGroupLabel, prefixes: expectedPrefixLabel })
        : t('admin2.sc_code_mismatch_error_no_group', { code: normalizedCode, prefixes: expectedPrefixLabel });
      logger.warn('[FIX:ADM-06] Blocking mismatched service code before save:', {
        normalizedCode,
        selectedServiceGroup,
        allowedPrefixes,
        category_id: formData.category_id,
        queue_tag: formData.queue_tag,
        department_key: formData.department_key
      });
      setMessage({ type: 'error', text: errorText });
      return;
    }

    // ✅ PREVIEW: Show changes preview for editing (not for new services)
    if (service) {
      setShowPreview(true);
    } else {
      // For new services, save directly
      handleConfirmSave();
    }
  };

  const handleConfirmSave = () => {
    if (isSubmitBlocked) return;
    // Подготавливаем данные для API
    const canonicalCode = normalizedCode || null;
    const apiData: Record<string, unknown> = {
      ...formData,
      // RQ-06.a: parse each field from its own formData value. The previous
      // code parsed formData.code for price/category_id/doctor_id/duration,
      // so every save turned price and foreign keys into NaN (null in JSON)
      // and reset duration_minutes to 30 regardless of the user's input.
      price: draftPrice,
      category_id: formData.category_id ? parseInt(String(formData.category_id), 10) : null,
      doctor_id: formData.doctor_id ? parseInt(String(formData.doctor_id), 10) : null,
      duration_minutes: parseInt(String(formData.duration_minutes ?? ''), 10) || 30,
      code: canonicalCode,
      service_code: canonicalCode, // Sync for backwards compatibility
      category_code: derivedCategoryCode || null // Auto-derived from code
    };

    // Убираем пустые строки
    Object.keys(apiData).forEach((key) => {
      if (apiData[key] === '' || apiData[key] === 'null') {
        apiData[key] = null;
      }
    });

    if (service) {
      if (!priceChanged) delete apiData.price;
      if (!currencyChanged) delete apiData.currency;
      if (priceChanged || currencyChanged) {
        if (!isPriceRevision(service.price_revision)) return;
        apiData.expected_price_revision = service.price_revision;
      }
    }

    logger.log('📝 Подготовленные данные для API:', apiData);
    setShowPreview(false);
    onSave(apiData);
  };

  const handleChange = (field: string, value: unknown) => {
    if (isSaving) return;
    let normalizedValue = value;

    if (field === 'code') {
      normalizedValue = formatServiceCodeInput(String(value ?? ''));
    }

    // ⭐ SSOT: Sync queue_tag with department_key via the profile contract.
    // RQ-06 (F-05): write the matched profile's real department_key and never
    // substitute profile.key. A profile without department_key leaves the
    // department empty (explicit absence) instead of inventing one.
    if (field === 'queue_tag' && normalizedValue) {
      const normalizedStr = String(normalizedValue ?? '');
      const selectedOption = buildQueueTagOptions(queueProfiles).find((option) => option.value === normalizedStr);

      if (selectedOption) {
        setFormData((prev) => ({ ...prev, queue_tag: normalizedValue, department_key: selectedOption.departmentKey ?? '' }));
        return;
      }
    }

    setFormData((prev) => ({ ...prev, [field]: normalizedValue }));
  };

  const tabs = [
  { key: 'basic', label: t('admin2.sc_tab_basic'), icon: Package },
  { key: 'queue', label: t('admin2.sc_tab_queue'), icon: Users },
  { key: 'options', label: t('admin2.sc_tab_options'), icon: Filter }];


  return (
    <Card variant="default" className="p-6">
      <h3 className="admin-h3-18-600-primary-mb-20">
        {service ? t('admin2.sc_form_title_edit') : t('admin2.sc_form_title_add')}
      </h3>

      {isSaveOutcomeUnknown && (
        <div id={unknownSaveWarningId}>
          <Alert type="warning" title={t('admin2.sc_save_outcome_unknown_title')} description={t('admin2.sc_save_outcome_unknown_hint')} />
        </div>
      )}

      {!isSaveOutcomeUnknown && needsPriceRefresh && (
        <div id={priceConflictWarningId}>
          <Alert type="warning" title={t('admin2.sc_price_revision_title')}
            description={priceRefreshFailed ? t('admin2.sc_price_revision_refresh_failed') : t('admin2.sc_price_revision_refresh_hint')}
            action={<Button type="button" disabled={isPriceRefreshing || isSaving || isPriorServiceSaving}
              aria-busy={isPriceRefreshing} onClick={onRefreshPrice}>{t('admin2.sc_price_revision_refresh_btn')}</Button>} />
        </div>
      )}
      {!isSaveOutcomeUnknown && !needsPriceRefresh && priceReviewReady && (
        <Alert type="info" description={t('admin2.sc_price_revision_review', {
          price: String(service?.price ?? '—'), currency: String(service?.currency ?? '')
        })} />
      )}

      {/* Tab Navigation */}
      <div className="admin-tab-bar-catalog">
        {tabs.map((tab) => {
          const TabIcon = tab.icon;
          const isActive = activeTab === tab.key;
          return (
            <button
              key={tab.key}
              type="button"
              onClick={() => setActiveTab(tab.key)}
              className="admin-tab-btn-catalog"
              style={{
                '--admin-tab-border': isActive ? '2px solid var(--mac-accent)' : '2px solid transparent',
                '--admin-tab-color': isActive ? 'var(--mac-accent)' : 'var(--mac-text-secondary)',
                '--admin-tab-weight': isActive ? '600' : '500'
              } as CSSProperties}>

              <TabIcon size={16} />
              {tab.label}
            </button>);

        })}
      </div>

      <form onSubmit={handleSubmit} className="flex flex-col gap-4">

        {/* TAB: Основное */}
        {activeTab === 'basic' &&
        <div className="admin-grid-auto-250-12">
            <div>
              <label className="admin-label-14-500-primary-mb-8">
                {t('admin2.sc_form_name_label')}
              </label>
              <Input
                disabled={isSaving}
              type="text"
              value={formData.name as string}
              onChange={(e) => handleChange('name', e.target.value)}
              required />
            </div>

            <div>
              <label className="admin-label-14-500-primary-mb-8">
                {t('admin2.sc_form_code_label')}
              </label>
              <Input
                disabled={isSaving}
              type="text"
              value={formData.code as string}
              onChange={(e) => handleChange('code', e.target.value)}
              placeholder="K01"
              maxLength={3} />

              {/* UX Audit Admin #2.3: unified status block — 6 подсказок → 1 с приоритетом. */}
              {(() => {
                const codeHint = codePrefixMismatch
                  ? { type: 'error', text: selectedGroupLabel
                      ? t('admin2.sc_code_mismatch_inline_with_group', { code: normalizedCode, group: selectedGroupLabel, prefixes: expectedPrefixLabel })
                      : t('admin2.sc_code_mismatch_inline_no_group', { code: normalizedCode }) }
                  : codeWarning
                  ? { type: 'error', text: codeWarning }
                  : checkingDuplicates
                  ? { type: 'info', text: t('admin2.sc_code_checking') }
                  : (formData.code && !isValidServiceCode(formData.code))
                  ? { type: 'warning', text: t('admin2.sc_code_format_hint') }
                  : (derivedCategoryCode && selectedGroupLabel)
                  ? { type: 'info', text: t('admin2.sc_code_prefix_hint_with_group', { prefix: derivedCategoryCode, expected: expectedPrefixLabel, group: selectedGroupLabel }) }
                  : derivedCategoryCode
                  ? { type: 'info', text: t('admin2.sc_code_prefix_hint_no_group', { prefix: derivedCategoryCode }) }
                  : null;

                if (!codeHint) return null;

                const hintClass = codeHint.type === 'error'
                  ? 'admin-hint-12-error-mt-4-flex'
                  : codeHint.type === 'warning'
                  ? 'admin-hint-12-warning-mt-4'
                  : 'admin-hint-12-tertiary-mt-4';

                return (
                  <div className={hintClass}>
                    {codeHint.type === 'error' && <AlertCircle size={14} />}
                    {codeHint.text}
                  </div>
                );
              })()}
            </div>

            <div>
              <label className="admin-label-14-500-primary-mb-8">
                {t('admin2.sc_form_category_label')}
              </label>
              <Select
                disabled={isSaving}
                key={isSaving ? 'pending' : 'ready'}
              value={formData.category_id as string}
              // RQ-06.b: onValueChange is the canonical Select contract (see
              // RQ-06 queue_tag). The legacy onChange emits an event object, so
              // String(value) stored '[object Object]' and the save turned the
              // category into NaN/null.
              onValueChange={(value) => handleChange('category_id', String(value))}
              options={[
              { value: '', label: t('admin2.sc_form_category_ph') },
              ...categories.map((category) => ({
                // RQ-06.d: string option value — the canonical Select trigger
                // matches its value with strict === against the string form
                // state, so a numeric id here resets the trigger label.
                value: String(category.id),
                label: `${category.name_ru} (${category.specialty})`
              }))]
              } />
            </div>

            <div>
              <label className="admin-label-14-500-primary-mb-8">
                {t('admin2.sc_form_price_label')}
              </label>
              <div className="admin-form-row-gap-8">
                <Input
                  disabled={isSaving}
                type="number"
                value={formData.price as string}
                error={invalidPricePrecision}
                aria-describedby={invalidPricePrecision ? priceInputErrorId : undefined}
                onInput={(e) => {
                  if (!isSaving) setPriceBadInput(e.currentTarget.validity.badInput);
                }}
                onChange={(e) => {
                  if (isSaving) return;
                  setPriceBadInput(e.target.validity.badInput);
                  handleChange('price', e.target.value);
                }}
                min="0"
                step="0.01"
                className="admin-input-flex-1" />

                <Select

                  disabled={isSaving}

                  key={isSaving ? 'pending' : 'ready'}
                value={formData.currency as string}
                placeholder="—"
                aria-label={t('admin2.sbe_field_currency')}
                // RQ-06.b: canonical onValueChange — the legacy onChange emitted
                // an event object, so String(value) sent the literal '[object
                // Object]' currency to the API.
                onValueChange={(value) => handleChange('currency', String(value))}
                options={[
                { value: 'UZS', label: 'UZS' },
                { value: 'USD', label: 'USD' }]
                }
                className="admin-input-min-w-80" />
              </div>
              {invalidPricePrecision && (
                <div id={priceInputErrorId}>
                  <Alert type="error" description={t('admin2.sc_price_exact_format_error')} />
                </div>
              )}
            </div>

            <div>
              <label className="admin-label-14-500-primary-mb-8">
                {t('admin2.sc_form_duration_label')}
              </label>
              <Input
                disabled={isSaving}
              type="number"
              value={formData.duration_minutes as string}
              onChange={(e) => handleChange('duration_minutes', parseInt(e.target.value) || 30)}
              min="5"
              step="5" />
            </div>

            <div>
              <label className="admin-label-14-500-primary-mb-8">
                {t('admin2.sc_form_doctor_label')}
              </label>
              <Select
                disabled={isSaving}
                key={isSaving ? 'pending' : 'ready'}
              value={formData.doctor_id as string}
              // RQ-06.b: canonical onValueChange — the legacy onChange emitted
              // an event object, so String(value) stored '[object Object]' and the
              // save turned the doctor into NaN/null.
              onValueChange={(value) => handleChange('doctor_id', String(value))}
              options={[
              { value: '', label: t('admin2.sc_form_doctor_all') },
              ...doctors.map((doctor) => ({
                // RQ-06.d: string option value — same trigger-label contract
                // as the category select above.
                value: String(doctor.id),
                label: `${doctor.user?.full_name || t('admin2.sc_cell_doctor_default', { id: doctor.id })} (${doctor.specialty})`
              }))]
              } />
            </div>
          </div>
        }

        {/* TAB: Очередь */}
        {activeTab === 'queue' &&
        <div className="flex flex-col gap-4">
            <div className="admin-info-banner-catalog">
              <p className="admin-p-14-secondary-m0">
                {t('admin2.sc_form_queue_banner_desc')}
              </p>
            </div>

            <div>
              <label className="admin-label-14-500-primary-mb-8">
                {t('admin2.sc_form_queue_tag_label')}
              </label>
              <Select
                disabled={isSaving}
                key={isSaving ? 'pending' : 'ready'}
              value={formData.queue_tag as string}
              // RQ-06 (F-05): onValueChange is the canonical Select contract
              // (see UserModal). The legacy onChange emits an event object, so
              // String(value) produced '[object Object]' and no real tag value.
              onValueChange={(value) => handleChange('queue_tag', String(value))}
              options={[
              { value: '', label: t('admin2.sc_form_queue_no_queue') },
              ...buildQueueTagOptions(queueProfiles).map((option) => ({
                value: option.value,
                label: option.label
              }))]
              } />
            </div>

            {Boolean(formData.queue_tag) &&
          <div className="admin-success-banner-catalog">
                <p className="admin-p-14-success-m0">
                  {t('admin2.sc_form_queue_active_hint_prefix')} <strong>{String(formData.queue_tag ?? '')}</strong>
                </p>
              </div>
          }
          </div>
        }

        {/* TAB: Опции */}
        {activeTab === 'options' &&
        <div className="flex flex-col gap-4">
            <div className="admin-grid-auto-200-12">
              <Checkbox
                disabled={isSaving}
              id="active"
              checked={Boolean(formData.active as boolean)}
              onChange={(checked) => handleChange('active', checked)}
              label={t('admin2.sc_form_active_label')} />

              <Checkbox

                disabled={isSaving}
              id="requires_doctor"
              checked={Boolean(formData.requires_doctor as boolean)}
              onChange={(checked) => handleChange('requires_doctor', checked)}
              label={t('admin2.sc_form_requires_doctor_label')} />

              <Checkbox

                disabled={isSaving}
              id="is_consultation"
              checked={Boolean(formData.is_consultation as boolean)}
              onChange={(checked) => handleChange('is_consultation', checked)}
              label={t('admin2.sc_form_is_consultation_label')} />

              <Checkbox

                disabled={isSaving}
              id="allow_doctor_price_override"
              checked={Boolean(formData.allow_doctor_price_override as boolean)}
              onChange={(checked) => handleChange('allow_doctor_price_override', checked)}
              label={t('admin2.sc_form_allow_override_label')} />

            </div>

            <div className="admin-bg-secondary-box-catalog">
              <h5 className="admin-h5-14-600-primary-mb-8">
                {t('admin2.sc_form_hints_heading')}
              </h5>
              <ul className="admin-ul-13-secondary-pl-20">
                <li><strong>{t('admin2.sc_form_requires_doctor_label')}</strong>{t('admin2.sc_form_hint_requires_doctor')}</li>
                <li><strong>{t('admin2.sc_form_hint_consultation_term')}</strong>{t('admin2.sc_form_hint_consultation')}</li>
                <li><strong>{t('admin2.sc_form_allow_override_label')}</strong>{t('admin2.sc_form_hint_allow_override')}</li>
              </ul>
            </div>
          </div>
        }

        {/* Кнопки */}
        <div className="admin-form-actions-catalog">
          {/* UX Audit Admin #2.2: fake progress indicator «1/3, 2/3, 3/3» удалён.
              Табы свободные (можно кликнуть любую), индикатор вводил в заблуждение,
              имитируя wizard с последовательным продвижением. */}
          <div className="admin-form-row-gap-12">
            <Button type="button" variant="outline" onClick={onCancel}>
              <X size={16} className="mr-2" />
              {t('admin2.sc_form_cancel_btn')}
            </Button>
            {isPriorServiceSaving && <span role="status">{t('admin2.sitepub_saving')}</span>}
            <Button type="submit" disabled={isSubmitBlocked} aria-busy={isSaving || isPriorServiceSaving || isPriceRefreshing}
              aria-describedby={isSaveOutcomeUnknown ? unknownSaveWarningId : needsPriceRefresh ? priceConflictWarningId : invalidPricePrecision ? priceInputErrorId : undefined}>
              <Save size={16} className="mr-2" />
              {t('admin2.sc_form_save_btn')}
            </Button>
          </div>
        </div>
      </form>

      {/* ✅ PREVIEW: Changes preview modal */}
      {showPreview && (
        <div className="admin-modal-overlay">
          <div className="admin-modal-body-catalog-800">
            <ServiceChangesPreview
              oldService={service ? { ...service, currency: service.currency ?? '' } : service}
              newService={{ ...formData, price: service && !priceChanged ? service.price : draftPrice }}
              onConfirm={handleConfirmSave}
              onCancel={() => setShowPreview(false)}
            />
          </div>
        </div>
      )}
    </Card>);

};


export default ServiceCatalog;
