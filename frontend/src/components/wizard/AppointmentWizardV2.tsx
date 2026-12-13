import { useWizardEditBirthDate } from './useWizardEditBirthDate';
import { useTranslation } from '../../i18n/useTranslation';
import React, { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import {
  Search,
  Phone,

  X,

  Check,
  ArrowLeft,
  ArrowRight,
  Trash2,
  AlertCircle,
  Stethoscope,
  FlaskConical,
  Syringe,
  ClipboardList,

  Calendar,

  RefreshCw } from
'lucide-react';
import { toast } from 'react-toastify';
import ModernDialog from '../dialogs/ModernDialog';
import {
  Input, Button, Tooltip,
} from '../ui/macos';
import { useRoleAccess } from '../common/RoleGuard';
import { normalizeCategoryCode } from '../../utils/serviceCodeUtils';
import { formatDateDisplay, getLocalDateString } from '../../utils/dateUtils';
import {
  formatUzbekPhoneDisplay,
  isValidUzbekPhone,
  normalizeUzbekPhoneForApi
} from '../../utils/phoneUtils';
// ADR-0015: use useQueueApi + usePatientsApi hooks instead of importing api/queue
// and api/patients directly.
import { useQueueApi } from '../../hooks/useQueueApi';
import { usePatientsApi } from '../../hooks/usePatientsApi';
import { api } from '../../api/client';
import { fetchRegistrarDoctors, fetchRegistrarServices } from '../../api/registrar';
import { getSavedRegistrarBenefitCart, type SavedRegistrarBenefitCart } from '../../api/registrarBenefits';
// UX Audit Stage 3 (Wizard issue 5.1):
// Все 13 raw fetch() к /patients/* и /registrar/cart заменены на
// централизованный patients API client. Это убирает дублирование
// headers/JSON-parsing/error-handling и использует axios-interceptor
// из api/client.js для auth/CSRF/refresh-token.
import logger from '../../utils/logger';
import tokenManager from '../../utils/tokenManager';
// UX Audit Registrar #2: useConfirm hook для замены window.confirm().
import { useConfirm } from '../common/ConfirmDialog';
// ⭐ SSOT: Unified service extraction
import { normalizeServicesFromInitialData } from '../../utils/serviceCodeResolver';
import './AppointmentWizardV2.css';
// UX Audit Stage 3 (Wizard issue 5.2):
// PatientStepV2 и CartStepV2 вынесены в отдельные файлы для уменьшения размера.
import PatientStepV2 from './PatientStepV2';
import CartStepV2 from './CartStepV2';
import RegistrarBenefitReview from './RegistrarBenefitReview';
import type { CartService } from './CartStepV2';
// PR-45 / High-15: extracted sub-components to reduce god component size
import EditModeBanner from './EditModeBanner';
import StepProgressIndicator from './StepProgressIndicator';
import type { CartItem, DoctorData, PatientRecord, RepeatCandidate, VisitGroup, VisitServiceItem } from './wizardTypes';
import { getErrorMessage } from '../../utils/type-guards';

// ============================================================================
// Type definitions (TypeScript strict-mode migration)
// ============================================================================

interface WizardProps {
  isOpen?: boolean;
  onClose?: () => void;
  onComplete?: (result: unknown) => void;
  isProcessing?: boolean;
  setIsProcessing?: (v: boolean) => void;
  activeTab?: string | null;
  editMode?: boolean;
  initialData?: Record<string, unknown> | null;
}

interface PendingBenefitReview {
  cart: SavedRegistrarBenefitCart;
  patientId: number;
  result: Record<string, unknown>;
}

interface WizardAction {
  label?: string;
  variant?: string;
  onClick?: () => void;
  disabled?: boolean;
  loading?: boolean;
  icon?: React.ReactNode;
  [k: string]: unknown;
}

// UX Audit Stage 3 (Wizard issue 5.1):
// API_BASE удалён — все вызовы идут через api-клиент, который сам
// добавляет baseURL. Раньше API_BASE использовался в 13 raw fetch().
// Константа оставлена закомментированной для исторического контекста.
// const API_BASE = '/api/v1';

// UX Audit Stage 3 (Wizard issue 5.2):
// Все utility-функции и константы вынесены в wizardUtils.js для уменьшения
// размера основного файла (с 4175 до ~3870 строк) и возможности переиспользования.
import {
  PATIENT_NAME_PATTERN,
  MIXED_REPEAT_WARNING,
  STEP_PATIENT,
  STEP_CART,
  TOTAL_STEPS,
  normalizeWizardContractValue,
  getWizardRecordKind,
  getWizardSourceKind,
  hasQueueIdentityValue,
  resolveExplicitQueueEntryId,
  getFirstQueueNumberId,
  resolveOnlineQueueEntryId,
  getRemovedQueueEntryIds,
  cancelRemovedQueueEntries,
  normalizeServiceSelectionValue,
  normalizeServiceSelectionName,
  normalizeGenderForForm,
  firstNonEmpty,
  resolvePatientGenderValue,
  genderToPatientSexForApi,
  // Fix E: календарная валидация даты рождения (31.02, високосные, будущие)
  getBirthDateValidationError,
  convertDateToISO,
  convertDateFromISO,
  // Fix A: наследованные поля выбранной карточки не протекают в нового пациента
  isPatientSelectedFromCard,
  buildInheritedPatientClearPatch,
  isPhoneDuplicateErrorMessage,
  // Fix C (cart atomicity): ключ идемпотентности для финального сабмита корзины.
  createIdempotencyKey,
  repeatPreviewCandidateKey,
  resolveQrLockedDoctorId,
  addServiceToWizardCart,
  cartIdempotencyGuard,
  groupCartItemsByVisit,
  TOAST_WARNING_STYLE,
  TOAST_ERROR_STYLE,
  // Fix D (trusted pricing): типы квоты + построение запроса
  type CartQuote,
  type CartQuoteStatus,
  buildCartQuoteRequest,
  buildEditOriginalServiceIdentity,
  buildEditDeltaTargetItems,
  describeUnroutableEditDeltaRows,
  detectRemovedServicesWithinRetainedEntries,
  describeRemovedWithinRetainedRows,
  resolveEditRecordDate,
  isEditDeltaNewItem,
  resolveCartServiceReferences,
  refreshBaselineAfterGenderHydration,
  refreshBaselineAfterServiceResolution,
  useWizardSearchUnmountCleanup,
  wizardContentSignature,
  getWizardDepartmentForService,
  resolveInitialPatientId,
  findCardPersistMismatches,
  serviceCodeToWizardCategory,
  activeTabToWizardCategory,
  resolveInitialServiceCategory,
  findMissingDoctorItems,
  wizardServiceFromCatalogEntry,
  type WizardCatalogServiceData as ServiceData,
  type DoctorsRequestStatus,
  categories
} from './wizardUtils';

const AppointmentWizardV2 = ({
  isOpen,
  onClose,
  onComplete,
  isProcessing = false,
  setIsProcessing = (_v: boolean) => {}, // Дефолтная функция-заглушка
  activeTab = null,
  editMode = false, // ✨ НОВОЕ: Режим редактирования
  initialData = null // ✨ НОВОЕ: Данные для редактирования
}: WizardProps) => {
  // Проверка прав доступа
  const { hasRole } = useRoleAccess();
  // REC-3: 'Receptionist' dropped from the wizard allow-list — the route
  // alias is gone and the canonical spelling is 'Registrar'.
  const hasRegistrarAccess = hasRole(['Admin', 'Registrar']);
  const addServiceToday = !editMode && initialData?.add_service_today === true;
  const [todayCardChoice, setTodayCardChoice] = useState<{ context: typeof initialData; id: number } | null>(null);
  const [todayCardSearch, setTodayCardSearch] = useState<{ context: typeof initialData; query: string } | null>(null);
  const linkedTodayPatientId = addServiceToday && typeof initialData.patient_id === 'number'
    && Number.isSafeInteger(initialData.patient_id) && initialData.patient_id > 0
    ? initialData.patient_id
    : null;
  const canChooseTodayCard = addServiceToday && linkedTodayPatientId === null &&
    initialData?.add_service_choose_patient === true;
  const addServicePatientId = linkedTodayPatientId ??
    (canChooseTodayCard && todayCardChoice && todayCardChoice.context === initialData ? todayCardChoice.id : null);
  const awaitingTodayCard = canChooseTodayCard && addServicePatientId === null;
  const isCurrentTodayCardSearch = todayCardSearch?.context === initialData && todayCardSearch !== null;
  const todayCardQuery = isCurrentTodayCardSearch ? todayCardSearch.query : '';

  // i18n: unified translation hook — required for all t('misc.aw_*') calls below.
  const { t: rawT } = useTranslation();
  const t = rawT;

  // UX Audit Registrar #2: useConfirm hook для замены window.confirm().
  // Codex R9 PR 3097 (P1): tracking «диалог открыт» — ЛОКАЛЬНО в мастере
  // (общий useConfirm восстановлен в исходном 2-элементном контракте —
  // ConfirmDialog в denied scope); флаг читается keydown-обработчиком через ref.
  const [confirmBase, confirmDialog] = useConfirm();
  // Codex R3 PR 3097 (P2): keydown-обработчик читает флаг через ref (фикс. зависимости).
  const confirmDialogOpenRef = useRef(false);
  const confirm = useCallback((options: Record<string, unknown>) => {
    confirmDialogOpenRef.current = true;
    const result = confirmBase(options);
    return result.finally(() => { confirmDialogOpenRef.current = false; });
  }, [confirmBase]);

  // ADR-0015: queue + patients APIs accessed via hooks.
  const { applyRegistrarEditDelta, createQueueEntriesBatch, updateOnlineQueueEntry } = useQueueApi();
  const {
    getPatient,
    createPatient,
    updatePatient,
    searchPatientsByPhone,
    searchPatients: searchPatientsApi,
    checkAuthProbe,
    createRegistrarCart,
    findPatientByPhoneVariants,
  } = usePatientsApi();

  // Состояние мастера
  const [currentStep, setCurrentStep] = useState(STEP_PATIENT);
  const [benefitReview, setBenefitReview] = useState<PendingBenefitReview | null>(null);
  const pendingBenefitReviewRef = useRef<PendingBenefitReview | null>(null);

  // Данные мастера
  const [wizardData, setWizardData] = useState<{
    patient: {
      id: string | number | null;
      fio: string;
      birth_date: string;
      phone: string;
      address: string;
      gender: string;
      [k: string]: unknown;
    };
    cart: {
      items: CartItem[];
      discount_mode: string;
      all_free: boolean;
      notes: string;
      [k: string]: unknown;
    };
    payment: {
      method: string;
      total_amount: number;
      [k: string]: unknown;
    };
    doctors?: unknown[];
    [k: string]: unknown;
  }>({
    patient: {
      id: null,
      fio: '',
      birth_date: '',
      phone: '',
      address: '',
      gender: '' // ✅ Добавлено поле пола
    },
    cart: {
      items: [] as CartItem[],
      discount_mode: 'none', // none|repeat|benefit
      all_free: false,
      notes: ''
    },
    payment: {
      method: 'cash', // Всегда наличные по умолчанию
      total_amount: 0
    },
    doctors: [] as unknown[]
  });

// wizardData now typed with explicit interface (was 'any' — see Type Debt Register)

  // Состояние UI
  const [errors, setErrors] = useState({} as Record<string, unknown>);
  const [patientSuggestions, setPatientSuggestions] = useState<PatientRecord[]>([]);
  const [showSuggestions, setShowSuggestions] = useState(false);
  // Fix F: ошибка поиска пациентов — не маскируется под «не найдено»
  const [patientSearchError, setPatientSearchError] = useState<string | null>(null);
  // Fix F: только самый свежий поиск/проверка телефона применяют свой ответ
  const patientSearchSeqRef = useRef(0);
  const phoneCheckSeqRef = useRef(0);
  const [searchTimeout, setSearchTimeout] = useState<ReturnType<typeof setTimeout> | null>(null);
  const [isSearchingPatients, setIsSearchingPatients] = useState(false); // UX Audit Registrar #11
  const [phoneCheckTimeout, setPhoneCheckTimeout] = useState<ReturnType<typeof setTimeout> | null>(null); // ✅ Timeout для проверки телефона
  const [phoneError, setPhoneError] = useState<{ message?: string; patient?: unknown } | null>(null); // ✅ Ошибка уникальности телефона
  const [servicesData, setServicesData] = useState<ServiceData[]>([]);
  const [doctorsData, setDoctorsData] = useState<DoctorData[]>([]);
  // Round-3 PR #3511 (P2): статус запроса списка врачей. Отличает успешно
  // загруженный ПУСТОЙ roster ('loaded' — тогда закреплённые услуги дают
  // doctor_missing с инструкцией) от незавершённого/упавшего запроса
  // ('loading'/'error' — блок instructions не показываем, нет ложной
  // конфиг-ошибки при сбое загрузки).
  const [doctorsRequestStatus, setDoctorsRequestStatus] = useState<DoctorsRequestStatus>('idle');
  const [filteredServices, setFilteredServices] = useState<ServiceData[]>([]);
  const [showAllServices, setShowAllServices] = useState(false);
  const initialContentRef = useRef<string>('');
  const { formattedBirthDate, setFormattedBirthDate, birthDateEditedRef, handleBirthDateChange: updateBirthDate } =
    useWizardEditBirthDate({ isOpen: Boolean(isOpen), editMode: Boolean(editMode), initialData, getPatient, initialContentRef, setWizardData });
  const [repeatEligibilityByItemId, setRepeatEligibilityByItemId] = useState({} as Record<string, unknown>);
  const [isRepeatEligibilityLoading, setIsRepeatEligibilityLoading] = useState(false);

  // ===================== ИНИЦИАЛИЗАЦИЯ (EDIT MODE vs DRAFT) =====================

  // Эффект для инициализации данных при открытии
  useEffect(() => {
    if (isOpen) {
      birthDateEditedRef.current = false;

      // ✅ ИСПРАВЛЕНО: Строгая проверка editMode перед загрузкой данных
      if (editMode === true && initialData !== null && initialData !== undefined) {
        // 📝 РЕЖИМ РЕДАКТИРОВАНИЯ: Загружаем данные из initialData
        logger.log('📝 AppointmentWizardV2: Initializing EDIT MODE', initialData);

        // Парсим услуги из initialData (предполагаем, что они приходят в определенном формате)
        // В реальном приложении может потребоваться маппинг

        // A worklist birth year is not a date of birth.
        const birthDate = String(initialData.patient_birth_date ?? '');
        const initialDataPatient = (initialData.patient as { fio?: string; phone?: string; address?: string } | null | undefined) ?? {};
        const initialCartItems = (() => {
          const items = normalizeServicesFromInitialData(initialData, []);
          // ⭐ SSOT: унифицированная функция вместо 5 разных источников
          logger.log('📦 SSOT initialized cart:', { count: items.length, source: items[0]?._source, items });
          return items;
        })();
        setActiveServiceCategory(resolveInitialServiceCategory(initialCartItems, activeTab));
        setServiceSearchQuery('');
        setShowAllServices(false);

        setWizardData({
          patient: {
            id: (resolveInitialPatientId(initialData) as string | number | null) ?? null,
            fio: String(initialData.patient_fio || initialData.patient_name || initialDataPatient.fio || ''),
            birth_date: birthDate, // ✅ ИСПРАВЛЕНО: Приоритет полной даты
            phone: formatUzbekPhoneDisplay(
              String(initialData.phone || initialData.patient_phone || initialDataPatient.phone || '')
            ),
            address: String(initialData.address || initialDataPatient.address || ''),
            gender: (() => {
              // ✅ ИСПРАВЛЕНО: Преобразование пола из формата БД (M/F/sex) в формат формы (male/female)
              const genderValue = resolvePatientGenderValue(initialData);
              return normalizeGenderForForm(genderValue);
            })()
          },
          cart: {
            // ⭐ SSOT: Используем унифицированную функцию вместо 5 разных источников
            items: initialCartItems,
            discount_mode: String(initialData.discount_mode || 'none'), // ✅ ИСПРАВЛЕНО: Восстанавливаем скидки
            all_free: Boolean(initialData.all_free || false),
            notes: String(initialData.notes || '')
          },
          payment: {
            method: String(initialData.payment_method || initialData.payment_type || 'cash'),
            total_amount: Number(initialData.total_amount || initialData.cost || 0)
          }
        });

        // Fix F (Codex R1 PR 3097): снимок исходного содержимого мастера.
        // Предупреждение «есть несохранённые данные» показывается только
        // когда пользователь РЕАЛЬНО изменил что-то относительно исходного
        // состояния, а не просто открыл существующую запись (p.id больше
        // не считается «контентом» сам по себе).
        initialContentRef.current = wizardContentSignature({
          patient: {
            id: (resolveInitialPatientId(initialData) as string | number | null) ?? null,
            fio: String(initialData.patient_fio || initialData.patient_name || initialDataPatient.fio || ''),
            phone: formatUzbekPhoneDisplay(
              String(initialData.phone || initialData.patient_phone || initialDataPatient.phone || '')
            ),
            address: String(initialData.address || initialDataPatient.address || ''),
            birth_date: birthDate,
            gender: normalizeGenderForForm(resolvePatientGenderValue(initialData))
          },
          cart: {
            items: initialCartItems as unknown as Array<Record<string, unknown>>,
            discount_mode: String(initialData.discount_mode || 'none'),
            all_free: Boolean(initialData.all_free || false)
          }
        });

        // ✅ ИСПРАВЛЕНО: Синхронизация formattedBirthDate
        setFormattedBirthDate(birthDate ? convertDateFromISO(birthDate) : '');

      } else {
        setActiveServiceCategory(activeTabToWizardCategory(activeTab));
        setServiceSearchQuery('');
        setShowAllServices(false);
        const selectedPatientId = !editMode
          ? (resolveInitialPatientId(initialData) as string | number | null) ?? null
          : null;
        if (addServiceToday) {
          const patient = {
            id: linkedTodayPatientId,
            fio: linkedTodayPatientId !== null ? String(initialData?.patient_fio ?? '') : '',
            phone: '', address: '', birth_date: '', gender: '',
          };
          const cart = { items: [], discount_mode: 'none', all_free: false, notes: '' };
          setWizardData({ patient, cart, payment: { method: 'cash', total_amount: 0 } });
          setCurrentStep(canChooseTodayCard ? STEP_PATIENT : STEP_CART);
          setFormattedBirthDate('');
          initialContentRef.current = wizardContentSignature({ patient, cart });
        } else if (selectedPatientId !== null && selectedPatientId !== '') {
          const initialDataPatient = (initialData?.patient as {
            fio?: string; phone?: string; address?: string; birth_date?: string; sex?: string; gender?: string;
          } | null | undefined) ?? {};
          const fio = String(initialData?.patient_fio || initialData?.patient_name || initialDataPatient.fio || '');
          const birthDate = String(initialData?.patient_birth_date || initialData?.birth_date || initialDataPatient.birth_date || '');
          const phone = formatUzbekPhoneDisplay(
            String(initialData?.patient_phone || initialData?.phone || initialDataPatient.phone || '')
          );
          const address = String(initialData?.patient_address || initialData?.address || initialDataPatient.address || '');
          const gender = normalizeGenderForForm(resolvePatientGenderValue(initialData));
          const patient = { id: selectedPatientId, fio, phone, address, birth_date: birthDate, gender };
          const cart = { items: [], discount_mode: 'none', all_free: false, notes: '' };
          setWizardData({ patient, cart, payment: { method: 'cash', total_amount: 0 } });
          setCurrentStep(STEP_CART);
          setFormattedBirthDate(birthDate ? convertDateFromISO(birthDate) : '');
          initialContentRef.current = wizardContentSignature({ patient, cart });
        } else {
          const patient = { id: null, fio: '', phone: '', address: '', birth_date: '', gender: '' };
          const cart = { items: [], discount_mode: 'none', all_free: false, notes: '' };
          setCurrentStep(STEP_PATIENT);
          setWizardData({ patient, cart, payment: { method: 'cash', total_amount: 0 } });
          setFormattedBirthDate('');
          // New appointment mode intentionally avoids persistent draft storage for patient PHI.
          // Fix F (Codex R1 PR 3097): исходный снимок пустой формы.
          initialContentRef.current = wizardContentSignature({ patient, cart });
        }
      }
    }
  }, [isOpen, editMode, initialData, activeTab, addServiceToday, linkedTodayPatientId, canChooseTodayCard]);

  useEffect(() => {
    if (!isOpen || !editMode || wizardData.patient.gender) return;

    const patientId: string | number | null = (wizardData.patient.id || (resolveInitialPatientId(initialData) as string | number | null)) ?? null;
    if (!patientId) return;

    let cancelled = false;

    const hydrateMissingEditGender = async () => {
      const token = tokenManager.getAccessToken();
      if (!token) return;

      try {
        // UX Audit Stage 3 (Wizard issue 5.1): Заменён raw fetch() с багом двойного префикса `/api/v1/api/v1/patients/{id}`
        // на централизованный api.get() через getPatient().
        // Раньше было: fetch(`${API_BASE}/api/v1/patients/${patientId}`) — двойной префикс!
        const patient = await getPatient(patientId);
        const normalizedGender = normalizeGenderForForm(resolvePatientGenderValue(patient));
        if (!normalizedGender || cancelled) return;

        setWizardData((prev) => {
          if (prev.patient.gender) return prev;
          return {
            ...prev,
            patient: {
              ...prev.patient,
              id: prev.patient.id || patientId,
              gender: normalizedGender
            }
          };
        });

        // Codex R2 PR 3097: авто-гидрация пола — НЕ правка пользователя.
        // Codex R3 PR 3097 (P2): в снимке патчится ТОЛЬКО поле gender —
        // гидрация service_id в нём сохраняется, правки пользователя не
        // попадают.
        const genderBaseline = refreshBaselineAfterGenderHydration(initialContentRef.current, normalizedGender);
        if (genderBaseline) initialContentRef.current = genderBaseline;
      } catch (error: unknown) {
        logger.warn('[AppointmentWizardV2] Failed to hydrate edit-mode patient gender', {
          patientId,
          error: getErrorMessage(error) || error
        });
      }
    };

    hydrateMissingEditGender();

    return () => {
      cancelled = true;
    };
  }, [isOpen, editMode, wizardData.patient.id, wizardData.patient.gender, initialData]);

  // ✅ ИСПРАВЛЕНО: Сброс состояния мастера при закрытии
  useEffect(() => {
    if (!isOpen) {
      pendingBenefitReviewRef.current = null;
      setBenefitReview(null);
      setTodayCardChoice(null);
      setTodayCardSearch(null);
      // Сбрасываем состояние при закрытии
      setWizardData({
        patient: { id: null, fio: '', birth_date: '', phone: '', address: '', gender: '' },
        cart: { items: [], discount_mode: 'none', all_free: false, notes: '' },
        payment: { method: 'cash', total_amount: 0 }
      });
      setCurrentStep(STEP_PATIENT);
      setFormattedBirthDate('');
      setRepeatEligibilityByItemId({});
      setIsRepeatEligibilityLoading(false);
      setActiveServiceCategory('specialists');
      setServiceSearchQuery('');
      setShowAllServices(false);
      // Fix C: незавершённая попытка сабмита отменена закрытием — ключ сбрасываем
      cartIdempotencyKeyRef.current = null;
      cartIdempotencyPayloadRef.current = null;
      // Fix F: при закрытии ничего не «догоняет» форму — общий сброс поисковых состояний.
      resetSearchInteractionState();
    }
  }, [isOpen]);

  // Codex R5 PR 3097 (P2): условное размонтирование минует isOpen-эффект — гасим дебаунсы на unmount.
  useWizardSearchUnmountCleanup(() => [searchTimeout, phoneCheckTimeout]);
  // Codex R10 PR 3097 (P2): общий сброс активного поиска (используется clearDraft и закрытием).
  const resetSearchInteractionState = () => {
    patientSearchSeqRef.current += 1;
    phoneCheckSeqRef.current += 1;
    [searchTimeout, phoneCheckTimeout].forEach((t) => t && clearTimeout(t));
    setSearchTimeout(null); setPhoneCheckTimeout(null);
    setIsSearchingPatients(false);
    setPatientSuggestions([]);
    setShowSuggestions(false);
    setPatientSearchError(null);
  };

  useEffect(() => {
    if (isOpen && canChooseTodayCard) {
      // The same mounted dialog can receive a different QR entry. Reset the
      // choice and invalidate any in-flight search from the previous context.
      setTodayCardChoice(null);
      setTodayCardSearch(null);
      resetSearchInteractionState();
    }
  }, [isOpen, canChooseTodayCard, initialData, activeTab]);

  // Safeguard: Ensure wizardData structure is valid
  useEffect(() => {
    if (!wizardData.patient) {
      logger.warn('⚠️ Wizard data corrupted (missing patient), resetting...');
      setWizardData((prev) => ({
        ...prev,
        patient: { id: null, fio: '', birth_date: '', phone: '', address: '', gender: '' }
      }));
    }
    if (!wizardData.cart) {
      setWizardData((prev) => ({
        ...prev,
        cart: { items: [], discount_mode: 'none', all_free: false, notes: '' }
      }));
    }
  }, [wizardData]);

  // Fix D (trusted pricing): серверная квота цен корзины — единственный
  // достоверный источник суммы (backend — SSOT расчёта скидок).
  const [cartQuote, setCartQuote] = useState<CartQuote | null>(null);
  // Codex R4 PR 3095 (P2): bump → quote effect re-runs (stale-token 409
  // invalidates the quote and immediately requests the current pricing so
  // the registrar can reconfirm instead of resubmitting the stale amount).
  const [quoteRefreshNonce, setQuoteRefreshNonce] = useState(0);
  const [cartQuoteStatus, setCartQuoteStatus] = useState<CartQuoteStatus>('idle');
  const [cartQuoteError, setCartQuoteError] = useState('');
  const cartQuoteRequestIdRef = useRef(0);

  // Состояние онлайн оплаты убрано

  // State for Service Selection (Step 2) - Lifted up for Header
  const [isReloadingServices, setIsReloadingServices] = useState(false);
  const [activeServiceCategory, setActiveServiceCategory] = useState('specialists');
  const [serviceSearchQuery, setServiceSearchQuery] = useState('');

  // Refs
  const fioRef = useRef<HTMLInputElement>(null);
  const phoneRef = useRef<HTMLInputElement>(null);
  const nextStepRef = useRef<() => void>(() => {});
  const handleCompleteRef = useRef<() => Promise<void>>(async () => {});
  // Fix C: защита от повторной отправки (двойной Enter / Ctrl+Enter / клик).
  const submitLockRef = useRef(false);
  // Fix C: один сабмит = один Idempotency-Key (живёт до успеха/закрытия).
  const cartIdempotencyKeyRef = useRef<string | null>(null);
  // Codex R2 PR 3092 (P1): ключ привязан к payload первой попытки —
  // изменённый payload со старым ключом не отправляется (409 от hash-проверки).
  const cartIdempotencyPayloadRef = useRef<string | null>(null);

  // Fix F (Codex R1 PR 3097): снимок исходного содержимого мастера на момент
  // открытия (edit-mode данные или пустая форма). Служит базой для diff'а
  // «есть ли реально несохранённые правки» при закрытии.

  // Общее количество шагов
  const totalSteps = TOTAL_STEPS;

  // ===================== ПРОВЕРКА ТЕЛЕФОНА =====================

  const checkPhoneUniqueness = async (phone: string) => {
    const normalizedPhone = normalizeUzbekPhoneForApi(phone);
    const cleanPhone = normalizedPhone.replace(/\D/g, '');

    // Проверяем только если номер уже канонический
    if (cleanPhone.length !== 12) {
      setPhoneError(null);
      return;
    }

    // Fix F: применяется только самая свежая проверка телефона
    const requestId = ++phoneCheckSeqRef.current;

    try {
      // UX Audit Stage 3: searchPatientsByPhone() из api/patients.
      const data = await searchPatientsByPhone(normalizedPhone) as unknown as PatientRecord[];
      if (requestId !== phoneCheckSeqRef.current) {
        return; // устаревший ответ
      }
      // Если найден пациент и это не тот же самый пациент (если мы редактируем, но тут мы создаем/ищем)
      // В мастере мы всегда предполагаем, что если ID не выбран, то это новый.
      // Если ID выбран, то мы не проверяем (или проверяем, не занят ли другим).

      const existingPatient = data.find((p) => {
        // Сравниваем телефоны (очищенные)
        const pPhone = (p.phone || '').replace(/\D/g, '');
        return pPhone === cleanPhone;
      });

      if (existingPatient && existingPatient.id !== wizardData.patient.id) {
        setPhoneError({
          message: t('misc.aw_phone_already_exists'),
          patient: existingPatient
        });
      } else {
        setPhoneError(null);
      }
    } catch (error: unknown) {
      logger.error('Ошибка проверки телефона:', error);
    }
  };

  const handlePhoneChange = (value: string) => {
    const formatted = formatUzbekPhoneDisplay(value);
    setWizardData((prev) => ({
      ...prev,
      patient: { ...prev.patient, phone: formatted }
    }));

    // Сбрасываем ошибку при изменении
    setPhoneError(null);

    // Fix F (Codex R1 PR 3097): инвалидируем незавершённую проверку при ЛЮБОМ
    // изменении номера, включая неполные/пустые значения. Прежде requestId
    // увеличивался только при запуске новой проверки (после валидности
    // 12 цифр), поэтому ответ по старому валидному номеру мог восстановить
    // предупреждение о дубликате и кнопку выбора чужого пациента, пока
    // пользователь уже стёр или исправил номер.
    phoneCheckSeqRef.current += 1;

    // Дебаунс проверки
    if (phoneCheckTimeout) clearTimeout(phoneCheckTimeout);
    const timeout = setTimeout(() => checkPhoneUniqueness(formatted), 500);
    setPhoneCheckTimeout(timeout);
  };

  // ===================== АВТОСОХРАНЕНИЕ =====================

  // Persistent draft loading is disabled to keep patient PHI out of browser storage.

  // Reset wizard to initial state. QW-08 fix: previously called clearDraft and showed
  // a misleading "Черновик очищен" toast even though no persistent draft existed.
  // Renamed intent is purely in-memory form reset.
  const clearDraft = () => {
    setWizardData({
      patient: { id: null, fio: '', birth_date: '', phone: '', address: '', gender: '' },
      cart: { items: [], discount_mode: 'none', all_free: false, notes: '' },
      payment: { method: 'cash', total_amount: 0 }
    });
    setFormattedBirthDate('');
    setCurrentStep(STEP_PATIENT);
    resetSearchInteractionState();
    // Fix C: очистка формы отменяет текущую попытку сабмита — ключ сбрасываем
    cartIdempotencyKeyRef.current = null;
    cartIdempotencyPayloadRef.current = null;
    toast.success(t('misc.aw_form_cleared'));
  };

  // ===================== МАСКИ ВВОДА (маска даты — в wizardUtils) =====================

  // ===================== ПОИСК ПАЦИЕНТОВ =====================

  const searchPatients = useCallback(async (query: string) => {
    if (!query || query.length < 2) {
      patientSearchSeqRef.current += 1; // инвалидируем незавершённые запросы
      setPatientSuggestions([]);
      setShowSuggestions(false);
      setPatientSearchError(null);
      // Fix F (Codex R1 PR 3097): сбрасываем и спиннер. Прежде при инвалидации
      // короткого запроса isSearchingPatients оставался true навсегда:
      // собственный finally устаревшего запроса уже не совпадал по requestId.
      setIsSearchingPatients(false);
      return;
    }

    // Fix F: применяется только самый свежий ответ — устаревший не затирает
    // результаты нового запроса и не переоткрывает саджесты.
    const requestId = ++patientSearchSeqRef.current;

    // UX Audit Registrar #11: loading indicator во время поиска.
    setIsSearchingPatients(true);
    setPatientSearchError(null);

    try {
      // UX Audit Stage 3: searchPatientsApi() из api/patients.
      const data = await searchPatientsApi(query) as unknown as PatientRecord[];
      if (requestId !== patientSearchSeqRef.current) {
        return; // Fix F: устаревший ответ
      }

      // ✅ Формируем fio из отдельных полей, если его нет
      const patientsWithFio = data.map((patient) => {
          if (!patient.fio && (patient.last_name || patient.first_name)) {
            const parts = [
            patient.last_name || '',
            patient.first_name || '',
            patient.middle_name || ''].
            filter((p) => p);
            patient.fio = parts.join(' ').trim() || t('misc.aw_no_name');
          } else if (!patient.fio) {
            patient.fio = t('misc.aw_no_name');
          }
          return patient;
        });

        // Сортировка по приоритету: телефон > точное ФИО > частичное ФИО
        const sorted = patientsWithFio.sort((a, b) => {
          const queryLower = (query || '').toLowerCase();
          const aPhone = a?.phone || '';
          const bPhone = b?.phone || '';
          const aFio = (a?.fio || '').toLowerCase();
          const bFio = (b?.fio || '').toLowerCase();

          // Приоритет 1: точное совпадение телефона
          if (aPhone === query) return -1;
          if (bPhone === query) return 1;

          // Приоритет 2: точное совпадение ФИО
          if (aFio === queryLower) return -1;
          if (bFio === queryLower) return 1;

          // Приоритет 3: частичное совпадение ФИО
          const aMatch = aFio.includes(queryLower);
          const bMatch = bFio.includes(queryLower);

          if (aMatch && !bMatch) return -1;
          if (!aMatch && bMatch) return 1;

          return 0;
        });

      setPatientSuggestions(sorted.slice(0, 10)); // Максимум 10 результатов
      setShowSuggestions(true);
    } catch (error: unknown) {
      if (requestId !== patientSearchSeqRef.current) {
        return;
      }
      // Fix F: ошибка поиска показывается явно (с возможностью повтора),
      // а не выглядит как «пациенты не найдены — будет создан новый».
      logger.error('Ошибка поиска пациентов:', error);
      setPatientSuggestions([]);
      setPatientSearchError(t('misc.aw_search_failed'));
    } finally {
      if (requestId === patientSearchSeqRef.current) {
        setIsSearchingPatients(false);
      }
    }
  }, [t]);

  const searchForTodayCard = (value: string) => {
    setTodayCardSearch({ context: initialData, query: value });
    resetSearchInteractionState();
    const query = value.trim();
    if (query.length >= 2) {
      setIsSearchingPatients(true);
      setSearchTimeout(setTimeout(() => { void searchPatients(query); }, 300));
    }
  };

  const chooseTodayCard = (record: PatientRecord) => {
    const id = record.id;
    if (!awaitingTodayCard || !isCurrentTodayCardSearch || (typeof id !== 'number' && (typeof id !== 'string' || !/^\d+$/.test(id)))) return;
    const patientId = Number(id);
    if (!Number.isSafeInteger(patientId) || patientId <= 0) return;

    setTodayCardChoice({ context: initialData, id: patientId });
    setWizardData((prev) => ({
      ...prev,
      patient: { ...prev.patient, id: patientId, fio: String(record.fio ?? '') },
    }));
    resetSearchInteractionState();
    setTodayCardSearch(null);
    setCurrentStep(STEP_CART);
  };

  const handlePatientSearch = (value: string) => {
    // 🚨 FIX: Сбрасываем ID при изменении текста, чтобы не было "призраков"
    // Если пользователь меняет имя, это уже не тот пациент, которого выбрали ранее
    //
    // Fix A (data mixing): если текущие данные были унаследованы от выбранной
    // карточки, переход к новому пациенту сбрасывает ВСЕ унаследованные поля.
    // Раньше id очищался, но адрес/телефон/дата рождения/пол и разобранные
    // части ФИО оставались — новый пациент создавался с данными другого человека.
    // В editMode правка ФИО — это переименование той же карточки, там сброс не нужен.
    const shouldClearInherited = !editMode && isPatientSelectedFromCard(wizardData.patient);
    setWizardData((prev) => ({
      ...prev,
      patient: {
        ...prev.patient,
        fio: value,
        id: null, // ✅ Сброс ID
        ...(shouldClearInherited ? buildInheritedPatientClearPatch() : {})
      }
    }));

    if (shouldClearInherited) {
      // Производные UI-состояния унаследованной карточки тоже сбрасываем
      setFormattedBirthDate('');
      setPhoneError(null);
    }
    // Fix F (Codex R1 PR 3097): инвалидируем НЕМЕДЛЕННО при изменении ввода,
    // а не только при старте дебаунс-запроса. Иначе ответ на «Ali» мог
    // приехать в 300-мс окне после ввода «Vali», когда его requestId ещё
    // был актуален, — и саджесты по «Ali» открывались поверх нового ввода.
    patientSearchSeqRef.current += 1;
    if (!value || value.trim().length < 2) {
      // Короткий ввод: не ждём дебаунса, сразу гасим саджесты и спиннер
      setPatientSuggestions([]);
      setShowSuggestions(false);
      setPatientSearchError(null);
      setIsSearchingPatients(false);
    }

    // Дебаунс поиска
    if (searchTimeout) clearTimeout(searchTimeout);
    const timeout = setTimeout(() => searchPatients(value), 300);
    setSearchTimeout(timeout);
  };

  const selectPatient = (patient: PatientRecord) => {
    // Codex R5 PR 3097 (P2): выбор инвалидирует активный поиск (его finally
    // больше не сбросит спиннер) — сбрасываем здесь.
    patientSearchSeqRef.current += 1;
    setIsSearchingPatients(false);
    // ✅ УПРОЩЕНО: Формируем fio из отдельных полей для отображения (Single Source of Truth)
    // Backend уже нормализует ФИО, здесь только форматируем для UI
    let patientFio = patient.fio;
    if (!patientFio && (patient.last_name || patient.first_name)) {
      const parts = [
      patient.last_name || '',
      patient.first_name || '',
      patient.middle_name || ''].
      filter((p) => p);
      patientFio = parts.join(' ').trim() || t('misc.aw_no_name');
    } else if (!patientFio) {
      patientFio = t('misc.aw_no_name');
    }

    // Сохраняем данные пациента (без парсинга ФИО - backend сделает это при создании)
    setWizardData((prev) => ({
      ...prev,
      patient: {
        id: patient.id ?? null,
        fio: patientFio,
        birth_date: patient.birth_date || '',
        phone: patient.phone || '',
        address: String(patient.address || ''),
        gender: (() => {
          // ✅ ИСПРАВЛЕНО: Преобразование пола из формата БД (M/F/sex) в формат формы (male/female)
          const genderValue = resolvePatientGenderValue(patient);
          return normalizeGenderForForm(genderValue);
        })(), // ✅ Заполняем пол с преобразованием
        // Отдельные поля для обратной совместимости (если нужны)
        lastName: patient.last_name || '',
        firstName: patient.first_name || '',
        middleName: patient.middle_name || '',
        // Fix A: маркер «данные взяты целиком из выбранной карточки».
        // Редактирование ФИО после выбора карточки переводит форму в режим
        // нового пациента и обязано сбросить унаследованные поля (data mixing).
        _selectedFromCard: true
      }
    }));

    // Обновляем отформатированную дату
    setFormattedBirthDate(convertDateFromISO(patient.birth_date || ''));
    // Fix A: при явном выборе другой карточки предыдущий конфликт телефона
    // больше не актуален.
    setPhoneError(null);

    // Fix F: выбор карточки отменяет незавершённый поиск — иначе отложенный
    // ответ (debounce 300 мс) переоткрывал саджесты поверх выбранной карточки
    if (searchTimeout) clearTimeout(searchTimeout);
    setSearchTimeout(null);
    patientSearchSeqRef.current += 1;
    setPatientSuggestions([]);
    setShowSuggestions(false);
    setPatientSearchError(null);

    setErrors((prev) => ({ ...prev, fio: null }));
  };

  const handleBirthDateChange = (value: string) => { updateBirthDate(value); };

  // ===================== ЗАГРУЗКА ДАННЫХ =====================

  // PR 3438 review round-2 P2: каталог услуг запрашивается ДЛЯ ДНЯ ЗАПИСИ.
  // Владелец очереди услуги (doctor_selection_required /
  // doctor_booking_available) вычисляется backend'ом date-aware: в edit-
  // режиме это день редактируемой записи (resolveEditRecordDate — тот же
  // SSOT, что edit-квота/сабмит), в новой записи — сегодняшний локальный
  // день, которым addToCart штампует visit_date. Без target_date каталог
  // отвечал бы для серверного «сегодня» независимо от даты записи —
  // read/write drift: каталог обещает resource-owned без врача, а
  // save-гейт на другой день требует врача → 400 на сохранении.
  const catalogTargetDate = useMemo(
    () => (editMode ? resolveEditRecordDate(initialData) : null) ?? getLocalDateString(),
    [editMode, initialData]
  );

  const loadServices = useCallback(async (): Promise<boolean> => {
    try {
      // Codex P2 PR 3309 / RQ-05.b: каталог идёт через типизированный
      // wrapper — RegistrarCatalogService доезжает до потребителя, и
      // переименование/удаление doctor_selection_required в DTO ломает
      // компиляцию, а не молча пропускает шаг 2 без врача.
      const data = await fetchRegistrarServices(catalogTargetDate);

        // Извлекаем все услуги из групп — конверсия из типизированного DTO
        // через SSOT-адаптер wizardServiceFromCatalogEntry (codex P2 PR 3309).
        let allServices: ServiceData[] = [];
        if (data.services_by_group) {
          Object.values(data.services_by_group).forEach((groupServices) => {
            if (Array.isArray(groupServices)) {
              allServices = allServices.concat(groupServices.map(wizardServiceFromCatalogEntry));
            }
          });
        }

        // Каталог мастера охватывает все отделения: вкладка очереди снаружи
        // не должна скрывать других врачей и их услуги на шаге выбора.
        setServicesData(allServices);
        setFilteredServices(allServices);
        return true;
    } catch (error: unknown) {
      logger.error('Ошибка загрузки услуг:', error);
      return false; // REG-FE-070: провал загрузки — НЕ успех
    }
  }, [catalogTargetDate]);

  // ===================== РЕЗОЛВИНГ УСЛУГ (SSOT) =====================

  // ✅ SSOT: Функция для получения названия услуги из servicesData
  const getServiceName = useCallback((item: CartItem): string => {
    if (!item) return t('misc.aw_unknown_service');

    // Приоритет 1: Если есть service_id, ищем в servicesData
    if ((item as { service_id?: string | number }).service_id) {
      const service = servicesData.find((s) => s.id === (item as { service_id?: string | number }).service_id);
      if (service?.name) return service.name;
    }

    // Приоритет 2: Если service_name уже является полным названием (не код), используем его
    let serviceName = (item as { service_name?: string }).service_name;

    // ⭐ DEFENSIVE FIX: Если service_name это объект (например, из-за ошибки в данных), пытаемся достать строку
    if (typeof serviceName === 'object' && serviceName !== null) {
      logger.warn('⚠️ getServiceName encountered an object for service_name:', serviceName);
      serviceName = (serviceName as { name?: string; display_name?: string; displayName?: string }).name || (serviceName as { display_name?: string }).display_name || (serviceName as { displayName?: string }).displayName || String(serviceName);
    }

    if (serviceName && typeof serviceName === 'string' && serviceName.length > 3 && !/^[A-Z]\d+$/i.test(serviceName)) {
      // Если это не код (не формат "K01", "p09" и т.д.), а реальное название
      const foundByName = servicesData.find((s) => s.name === serviceName);
      if (foundByName && foundByName.name) return foundByName.name;
    }

    // Приоритет 3: Пытаемся найти по коду
    let searchName: unknown = item._temp_name || (item as { service_name?: string }).service_name || item.code;

    // ⭐ DEFENSIVE FIX: Если searchName это объект
    if (typeof searchName === 'object' && searchName !== null) {
      const searchNameObj = searchName as { code?: string; service_code?: string; name?: string };
      searchName = searchNameObj.code || searchNameObj.service_code || searchNameObj.name || String(searchName);
    }

    if (searchName && typeof searchName === 'string' && servicesData.length > 0) {
      const searchNameUpper = String(searchName).toUpperCase().trim();
      const searchNameNoZero = searchNameUpper.replace(/^([A-Z])0+(\d+)$/, '$1$2');

      const foundService = servicesData.find((s) => {
        if (!s.service_code) return false;
        const serviceCodeUpper = String(s.service_code).toUpperCase().trim();
        const serviceCodeNoZero = serviceCodeUpper.replace(/^([A-Z])0+(\d+)$/, '$1$2');

        if (serviceCodeUpper === searchNameUpper) return true;
        if (serviceCodeNoZero === searchNameNoZero) return true;
        if (s.name === searchName || s.name === searchNameUpper) return true;
        return false;
      });

      if (foundService?.name) return foundService.name;
    }

    // Fallback: возвращаем service_name (если это название) или код
    // ⭐ FINAL DEFENSIVE: Убеждаемся, что возвращаем строку
    const fallback = serviceName || searchName || t('misc.aw_unknown_service');
    return typeof fallback === 'string' ? fallback : JSON.stringify(fallback);
  }, [servicesData, t]);

  // Эффект для обогащения данных корзины реальными ID и ценами после загрузки servicesData
  useEffect(() => {
    // ✅ ИСПРАВЛЕНО: Разрешаем услуги не только в editMode, но и когда servicesData загружены
    if (servicesData.length > 0 && wizardData.cart.items.length > 0) {
      // Codex R2 PR 3097: резолвинг вынесен в resolveCartServiceReferences (потолок LOC PR-45)
      const resolution = resolveCartServiceReferences(
        wizardData.cart.items as unknown as Array<Record<string, unknown>>,
        servicesData as unknown as Array<Record<string, unknown>>
      );
      if (!resolution) return;

      logger.log('✅ Updating cart with resolved services:', resolution.items.length);

      setWizardData((prev) => ({
        ...prev,
        cart: {
          ...prev.cart,
          items: resolution.items as unknown as CartItem[]
        }
      }));

      // Codex R2 PR 3097: гидрация service_id — НЕ правка пользователя.
      // Codex R3 PR 3097 (P2): в снимок вносится ТОЛЬКО гидрированный
      // service_id; правки пользователя (ФИО/телефон/врач/количество),
      // сделанные, пока шёл запрос /registrar/services, в снимок не
      // попадают — закрытие не теряет их молча.
      const refreshedBaseline = refreshBaselineAfterServiceResolution(initialContentRef.current, resolution.items);
      if (refreshedBaseline) initialContentRef.current = refreshedBaseline;
    }
  }, [servicesData, wizardData.cart.items]); // ✅ ИСПРАВЛЕНО: Триггерим при изменении servicesData или корзины

  const loadDoctors = useCallback(async () => {
    setDoctorsRequestStatus('loading');
    try {
      const { doctors } = await fetchRegistrarDoctors();
      setDoctorsData(doctors.map((doctor): DoctorData => ({ ...doctor })));
      setDoctorsRequestStatus('loaded');
    } catch (error: unknown) {
      logger.error('Ошибка загрузки врачей:', error);
      setDoctorsRequestStatus('error');
    }
  }, []);

  useEffect(() => {
    if (isOpen) {
      loadServices();
      loadDoctors();
    }
  }, [isOpen, loadServices, loadDoctors]); // ✅ Обновляем услуги при смене вкладки

  const getServiceById = useCallback((serviceId: string | number) => {
    if (!serviceId) return null;
    return servicesData.find((service) => service.id === serviceId) || null;
  }, [servicesData]);

  const consultationCartItems = useMemo(() =>
  (wizardData.cart.items || []).
  map((item) => ({ item, service: getServiceById((item as { service_id?: string | number }).service_id as string | number) })).
  filter(({ service }) => Boolean(service?.is_consultation)),
  [wizardData.cart.items, getServiceById]);

  useEffect(() => {
    if (!isOpen) {
      return;
    }

    if (!consultationCartItems.length) {
      setRepeatEligibilityByItemId({});
      setIsRepeatEligibilityLoading(false);
      return;
    }

    const patientId = wizardData.patient.id;
    const todayLocal = (() => {
      const now = new Date();
      const year = now.getFullYear();
      const month = String(now.getMonth() + 1).padStart(2, '0');
      const day = String(now.getDate()).padStart(2, '0');
      return `${year}-${month}-${day}`;
    })();

    const initialMap: Record<string, { eligible: boolean; reason?: string; repeat_discount_percent?: number; [k: string]: unknown }> = {};
    const previewCandidates: RepeatCandidate[] = [];

    consultationCartItems.forEach(({ item, service }) => {
      if (!service) return;
      if (!patientId) {
        initialMap[String(item.id)] = {
          eligible: false,
          reason: t('misc.aw_repeat_check_needs_patient'),
          repeat_discount_percent: 0,
          repeat_window_days: 0
        };
        return;
      }

      if (!(item as { doctor_id?: string | number }).doctor_id) {
        initialMap[String(item.id)] = {
          eligible: false,
          reason: t('misc.aw_repeat_check_needs_doctor'),
          repeat_discount_percent: 0,
          repeat_window_days: 0
        };
        return;
      }

      previewCandidates.push({
        candidate_key: String(item.id),
        doctor_id: (item as { doctor_id?: string | number }).doctor_id,
        service_id: (item as { service_id?: string | number }).service_id,
        visit_date: item.visit_date || todayLocal
      });
    });

    let isCancelled = false;

    const runPreview = async () => {
      if (!patientId || previewCandidates.length === 0) {
        if (!isCancelled) {
          setRepeatEligibilityByItemId(initialMap);
          setIsRepeatEligibilityLoading(false);
        }
        return;
      }

      if (!isCancelled) {
        setIsRepeatEligibilityLoading(true);
      }

      try {
        const response = await api.post('/registrar/repeat-eligibility-preview', {
          patient_id: patientId,
          candidates: previewCandidates
        }) as import('axios').AxiosResponse<Record<string, unknown>>;

        const mergedMap = { ...initialMap };
        const candidateKeys = new Set(previewCandidates.map((candidate) => candidate.candidate_key));
        ((response?.data?.items as Array<{ candidate_key?: string | number; eligible?: boolean; reason?: string; repeat_discount_percent?: number; repeat_window_days?: number }>) || []).forEach((resultItem) => {
          const key = repeatPreviewCandidateKey(resultItem?.candidate_key);
          if (key !== null && candidateKeys.has(key)) {
            mergedMap[key] = {
              eligible: Boolean(resultItem?.eligible),
              reason: resultItem?.reason || '',
              repeat_discount_percent: Number(resultItem?.repeat_discount_percent || 0),
              repeat_window_days: Number(resultItem?.repeat_window_days || 0)
            };
          }
        });

        if (!isCancelled) {
          setRepeatEligibilityByItemId(mergedMap);
        }
      } catch (error: unknown) {
        logger.error('❌ Ошибка preview повторной скидки:', error);
        const fallbackMap = { ...initialMap };
        previewCandidates.forEach((candidate) => {
          const key = repeatPreviewCandidateKey(candidate.candidate_key);
          if (key !== null) {
            fallbackMap[key] = {
              eligible: false,
              reason: t('misc.aw_repeat_check_failed'),
              repeat_discount_percent: 0,
              repeat_window_days: 0
            };
          }
        });
        if (!isCancelled) {
          setRepeatEligibilityByItemId(fallbackMap);
        }
      } finally {
        if (!isCancelled) {
          setIsRepeatEligibilityLoading(false);
        }
      }
    };

    runPreview();

    return () => {
      isCancelled = true;
    };
  }, [isOpen, wizardData.patient.id, consultationCartItems]);

  // Fix D (Codex R1 PR 3095): исходные услуги edit-записи — единый источник
  // для сабмита и edit-квоты (см. buildEditOriginalServiceIdentity).
  const editOriginalServiceIdentity = useMemo(
    () => buildEditOriginalServiceIdentity(Boolean(editMode), initialData, servicesData),
    [editMode, initialData, servicesData]
  );

  // W2-PR2: день редактируемой записи — edit-квота и edit-сабмит целились в
  // НЕГО, а не в «сегодня» (getLocalISODate терял будущую дату записи).
  // Backend дополнительно канонизирует день по preferred-записям.
  const editRecordDate = useMemo(
    () => (editMode ? resolveEditRecordDate(initialData) : null),
    [editMode, initialData]
  );

  // Codex R2 PR 3095 (P1): маршрут команды edit-записи. QR-записи
  // (online_queue + source=online) сабмитятся через /queue/online-entry/
  // {id}/full-update (ПОЛНАЯ корзина, свои правила цен) — квота обязана
  // использовать контракт этого маршрута, а не edit_delta. Предикат
  // синхронизирован с сабмитом (handleComplete, блок hasQueueEntries).
  const fullUpdateQuoteRoute = useMemo(() => {
    if (!editMode || !initialData) return false;
    const recordKind = getWizardRecordKind(initialData);
    const sourceKind = getWizardSourceKind(initialData);
    const effectiveSource = sourceKind || (recordKind === 'visit' || recordKind === 'appointment' ? 'desk' : 'online');
    const isOnlineQueueEntry = recordKind === 'online_queue' && effectiveSource === 'online';
    if (!isOnlineQueueEntry) return false;
    const queueEntryId = resolveOnlineQueueEntryId(initialData, recordKind, effectiveSource);
    return Boolean(queueEntryId);
  }, [editMode, initialData]);

  // QR full-update keeps the entry's queue owner and has no doctor field.
  // undefined means another route; null means resource or unknown owner.
  const qrLockedDoctorId = useMemo(
    () => resolveQrLockedDoctorId(fullUpdateQuoteRoute, initialData),
    [fullUpdateQuoteRoute, initialData],
  );

  // ===================== FIX D: КВОТА ЦЕН КОРЗИНЫ =====================

  // Любое изменение корзины/скидки инвалидирует предыдущую квоту и
  // перезапрашивает расчёт. Только ПОСЛЕДНИЙ ответ применяется
  // (cartQuoteRequestIdRef) — устаревший ответ не затирает новый.
  useEffect(() => {
    if (!isOpen) {
      return;
    }

    // Fix D (Codex R1 PR 3095, P1): в edit-режиме /registrar/cart/edit-delta
    // выставляет ТОЛЬКО новые услуги и по СВОИМ правилам (без repeat/benefit
    // скидок, только all_free→0). Квота обязана показывать ровно то, что
    // будет в invoice: считаем дельту тем же предикатом, что и сабмит.
    // Codex R2 PR 3095 (P1): для QR-записей (online_queue) сабмит идёт через
    // /queue/online-entry/{id}/full-update ПОЛНОЙ корзины — квотируем всю
    // корзину по контракту этого маршрута (pricing_mode='full_update'),
    // иначе repeat/benefit-консультации квотировались по полной каталоговой
    // цене, а сохранялись бесплатно.
    const isEditModeQuote = editMode === true;
    const rawCartItems = (wizardData.cart.items ?? []) as Array<Record<string, unknown>>;
    let quoteSourceItems: Array<Record<string, unknown>> = rawCartItems;
    let quotePricingMode: 'cart' | 'edit_delta' | 'full_update' = 'cart';
    if (isEditModeQuote && !fullUpdateQuoteRoute) {
      quotePricingMode = 'edit_delta';
      // W2-PR1: квота зеркалит сабмит 1-в-1 — та же buildEditDeltaTargetItems
      // (новые услуги + изменившиеся количества существующих позиций).
      // Раньше квотировались только новые услуги, и подтверждённая сумма
      // игнорировала изменение количества существующей позиции.
      const editDeltaBuild = buildEditDeltaTargetItems(
        rawCartItems,
        servicesData,
        editOriginalServiceIdentity,
      );
      // Codex R9 PR 3118 (P1): visit-only позиции (визит без записи очереди)
      // не маршрутизируются edit-delta — подтверждение блокируется громкой
      // ошибкой ещё на этапе квоты, а не молча исключается из суммы.
      if (editDeltaBuild.unroutable.length > 0) {
        cartQuoteRequestIdRef.current += 1;
        setCartQuote(null);
        setCartQuoteStatus('error');
        setCartQuoteError(describeUnroutableEditDeltaRows(editDeltaBuild.unroutable));
        return;
      }
      quoteSourceItems = editDeltaBuild.items as unknown as Array<Record<string, unknown>>;
    } else if (isEditModeQuote && fullUpdateQuoteRoute) {
      quotePricingMode = 'full_update';
    }

    const quoteRequest = buildCartQuoteRequest(wizardData.cart, {
      pricingMode: quotePricingMode,
      itemsOverride: quoteSourceItems,
      // Codex R6 PR 3095 (P2): edit-delta контекст — backend биллит в квоте
      // ту же дельту, которую реально выставит команда (активная запись того
      // же дня, уже содержащая услугу, биллит только недостающее количество).
      // W2-PR2: зеркало сабмита — день редактируемой записи (не «сегодня»).
      ...(quotePricingMode === 'edit_delta'
        ? {
            patientId: wizardData.patient?.id ?? null,
            targetDate: editRecordDate ?? getLocalDateString(),
            preferredEntryIds: Array.from(editOriginalServiceIdentity.queueIds),
          }
        : {}),
    });
    if (!quoteRequest) {
      cartQuoteRequestIdRef.current += 1; // инвалидируем незавершённые запросы
      if (isEditModeQuote) {
        // Codex R2 PR 3095 (P1): пустая дельта — ВАЛИДНЫЙ edit-флоу (изменили
        // только данные пациента или удалили услуги). Раньше квота оставалась
        // в 'idle' и handleComplete блокировал сабмит требованием 'ready'.
        // Нулевая готовая квота подтверждение не блокирует.
        setCartQuote({ items: [], total_amount: 0, approval_status: 'approved' });
        setCartQuoteStatus('ready');
        setCartQuoteError('');
      } else {
        setCartQuote(null);
        setCartQuoteStatus('idle');
        setCartQuoteError('');
      }
      return;
    }

    const requestId = ++cartQuoteRequestIdRef.current;
    setCartQuoteStatus('loading');

    const timeout = setTimeout(async () => {
      try {
        const response = await api.post('/registrar/cart/quote', quoteRequest) as import('axios').AxiosResponse<Record<string, unknown>>;
        if (requestId !== cartQuoteRequestIdRef.current) {
          return; // устаревший ответ: корзина уже изменилась
        }
        // Codex R4 PR 3095 (P1): токен привязки сохраняется для ВСЕХ режимов —
        // каждая команда сохранения (cart / edit-delta / full-update)
        // переиспользует свой подтверждённый квота-токен и пере-проверяет
        // цены на момент подтверждения.
        setCartQuote(response.data as unknown as CartQuote);
        setCartQuoteStatus('ready');
        setCartQuoteError('');
      } catch (error: unknown) {
        if (requestId !== cartQuoteRequestIdRef.current) {
          return;
        }
        logger.warn('[AppointmentWizardV2] cart quote failed', error);
        setCartQuote(null);
        setCartQuoteStatus('error');
        setCartQuoteError(getErrorMessage(error) || '');
      }
    }, 250);

    return () => clearTimeout(timeout);
  }, [isOpen, editMode, wizardData.cart, servicesData, editOriginalServiceIdentity, editRecordDate, fullUpdateQuoteRoute, quoteRefreshNonce, wizardData.patient?.id]);

  const repeatSuggestionSummary = useMemo(() => {
    if (!consultationCartItems.length) {
      return {
        hasConsultations: false,
        fullyEligible: false,
        hasMixed: false,
        maxDiscountPercent: 0,
        hasUnknown: false
      };
    }

    let eligibleCount = 0;
    let ineligibleCount = 0;
    let unknownCount = 0;
    let maxDiscountPercent = 0;

    consultationCartItems.forEach(({ item }) => {
      const eligibility = repeatEligibilityByItemId[item.id as string] as { eligible?: boolean; repeat_discount_percent?: number; [k: string]: unknown } | undefined;
      if (!eligibility) {
        unknownCount += 1;
        return;
      }
      if (eligibility.eligible) {
        eligibleCount += 1;
        maxDiscountPercent = Math.max(
          maxDiscountPercent,
          Number(eligibility.repeat_discount_percent || 0)
        );
      } else {
        ineligibleCount += 1;
      }
    });

    const fullyEligible = eligibleCount === consultationCartItems.length && consultationCartItems.length > 0;
    const hasMixed = eligibleCount > 0 && ineligibleCount > 0;

    return {
      hasConsultations: true,
      fullyEligible,
      hasMixed,
      maxDiscountPercent,
      hasUnknown: unknownCount > 0
    };
  }, [consultationCartItems, repeatEligibilityByItemId]);

  const applyRepeatSuggestion = useCallback(() => {
    if (!repeatSuggestionSummary.hasConsultations) {
      toast.info(t('misc.aw_repeat_add_consultation'));
      return;
    }

    if (repeatSuggestionSummary.hasUnknown || isRepeatEligibilityLoading) {
      toast.info(t('misc.aw_repeat_wait_check'));
      return;
    }

    if (repeatSuggestionSummary.fullyEligible) {
      setWizardData((prev) => ({
        ...prev,
        cart: {
          ...prev.cart,
          discount_mode: 'repeat'
        }
      }));
      const discountPercent = repeatSuggestionSummary.maxDiscountPercent;
      toast.success(
        discountPercent > 0 ?
        t('misc.aw_repeat_applied_with_percent', { percent: discountPercent }) :
        t('misc.aw_repeat_mode_applied')
      );
      return;
    }

    toast.warning(MIXED_REPEAT_WARNING);
  }, [repeatSuggestionSummary, isRepeatEligibilityLoading, t]);

  // 🔧 УПРОЩЕННАЯ ФИЛЬТРАЦИЯ: Показываем все услуги без привязки к врачам
  const filterServices = (allServices: ServiceData[]) => {

    // Если нет услуг, показываем пустой массив
    if (!Array.isArray(allServices) || allServices.length === 0) {
      setFilteredServices([]);
      return;
    }

    // 🎯 НОВАЯ ЛОГИКА: Всегда показываем ВСЕ услуги
    // Пользователь может выбирать любые услуги независимо от врачей
    setFilteredServices(allServices);
  };

  // ===================== КОРЗИНА =====================

  const addToCart = (service: CartService, doctor: DoctorData | null = null) => {
    // ✅ SSOT: Всегда используем данные из servicesData
    if (service.id == null) return;
    const serviceFromData = servicesData.find((s) => String(s.id) === String(service.id));
    if (!serviceFromData) return;
    if (qrLockedDoctorId !== undefined && doctor &&
      (qrLockedDoctorId === null || String(doctor.id) !== String(qrLockedDoctorId))) return;

    setWizardData((prev) => ({
      ...prev,
      cart: {
        ...prev.cart,
        items: addServiceToWizardCart(
          prev.cart.items,
          serviceFromData,
          doctor,
          createIdempotencyKey(),
          addServiceToday ? catalogTargetDate : getLocalDateString(),
        )
      }
    }));

    // Обновляем фильтрацию
    filterServices(servicesData);
  };

  const removeFromCart = (itemId: string | number | undefined) => {
    const newItems = wizardData.cart.items.filter((item) => item.id !== itemId);
    setWizardData((prev) => ({
      ...prev,
      cart: {
        ...prev.cart,
        items: newItems
      }
    }));

    filterServices(servicesData);
  };

  const updateCartItem = (itemId: string | number | undefined, field: string, value: unknown) => {
    const newItems = wizardData.cart.items.map((item) =>
    item.id === itemId ? { ...item, [field]: value } : item
    );

    setWizardData((prev) => ({
      ...prev,
      cart: {
        ...prev.cart,
        items: newItems
      }
    }));
  };

  // ===================== РАСЧЁТ СУММЫ =====================

  const calculateTotal = () => {
    let total = 0;

    wizardData.cart.items.forEach((item) => {
      let itemPrice = Number(item.service_price ?? 0) * Number((item as { quantity?: number }).quantity ?? 1);

      // Применяем скидки
      const service = servicesData.find((s) => s.id === (item as { service_id?: string | number }).service_id);
      if (service) {
        if (wizardData.cart.discount_mode === 'repeat' && service.is_consultation) {
          itemPrice = 0; // Повторная консультация бесплатна
        } else if (wizardData.cart.all_free) {
          itemPrice = 0; // Всё бесплатно
        }
      }

      total += itemPrice;
    });

    return Math.round(total); // Округляем до целых
  };

  const validatePatientFio = (rawFio: string) => {
    const normalizedFio = rawFio.trim();

    if (!normalizedFio) {
      return t('misc.aw_fio_enter');
    }

    if (!PATIENT_NAME_PATTERN.test(normalizedFio)) {
      return t('misc.aw_fio_invalid_chars');
    }

    if (/\s{3,}/.test(normalizedFio)) {
      return t('misc.aw_fio_too_many_spaces');
    }

    const nameParts = normalizedFio.split(/\s+/).filter(Boolean);
    const lastName = nameParts[0] || '';
    const firstName = nameParts[1] || (nameParts[0] || '');
    const middleName = nameParts.length > 2 ? nameParts.slice(2).join(' ') : '';

    if (lastName.length < 2) {
      return t('misc.aw_lastname_too_short');
    }

    if (firstName.length < 2) {
      return t('misc.aw_firstname_too_short');
    }

    if (middleName && middleName.length < 2) {
      return t('misc.aw_middlename_too_short');
    }

    return null;
  };

  // ===================== НАВИГАЦИЯ =====================

  const validateStep = (step: number) => {
    const newErrors: Record<string, string> = {};

    if (step === 1) {
      const fioError = validatePatientFio(wizardData.patient.fio);
      if (fioError) {
        newErrors.fio = fioError;
      }
      // ✅ Телефон теперь необязателен (дети, пожилые без телефона)
      // Проверяем формат только если телефон указан
      if (wizardData.patient.phone.trim() && !isValidUzbekPhone(wizardData.patient.phone)) {
        newErrors.phone = t('misc.aw_phone_invalid_format');
      }
      if (!wizardData.patient.gender) {// ✅ Валидация пола
        newErrors.gender = t('misc.aw_gender_required');
      }
      // Валидация даты рождения
      // Fix E: календарная проверка (31.02 отклоняется, високосные ок,
      // будущие даты — целиком), неполный ввод не проходит молча.
      if (formattedBirthDate && formattedBirthDate !== '00.00.0000') {
        const birthCheck = getBirthDateValidationError(formattedBirthDate);
        if (birthCheck === 'future') {
          newErrors.birth_date = t('misc.aw_birth_date_future');
        } else if (birthCheck !== 'ok' && birthCheck !== 'empty') {
          newErrors.birth_date = t('misc.aw_birth_date_invalid');
        }
      }
    } else if (step === 2) {
      if (wizardData.cart.items.length === 0) {
        newErrors.cart = t('misc.aw_cart_empty');
      }
      // Гейт «врач обязателен ровно там, где требует сервер» —
      // SSOT-хелпер по DTO-флагу doctor_selection_required каталога.
      const missingDoctors = findMissingDoctorItems(
        wizardData.cart.items,
        servicesData
      );
      if (missingDoctors.length > 0) {
        newErrors.doctors = t('misc.aw_doctors_required');
      }
    }
    // Убрана валидация для шагов 3 и 4

    setErrors(newErrors);
    return Object.keys(newErrors).length === 0;
  };

  const nextStep = () => {
    if (validateStep(currentStep)) {
      setCurrentStep((prev) => Math.min(prev + 1, totalSteps));
    }
  };
  nextStepRef.current = nextStep;

  const prevStep = () => {
    setCurrentStep((prev) => Math.max(prev - 1, 1));
  };

  // ===================== ЗАКРЫТИЕ С ЗАЩИТОЙ (Fix F) =====================

  // Есть ли введённый пользователем контент, который будет потерян
  const wizardHasUserContent = (): boolean => {
    // Fix F (Codex R1 PR 3097): «контент» больше не выводится из полей напрямую
    // (p.id делал любую открытую в edit-mode запись «грязной» сразу после
    // загрузки). Вместо этого текущее состояние сравнивается со снимком
    // исходного содержимого на момент открытия мастера.
    const p = wizardData.patient;
    const current = wizardContentSignature({
      patient: {
        id: p.id ?? null,
        fio: p.fio || '',
        phone: p.phone || '',
        address: p.address || '',
        // Codex R4 PR 3097 (P2): частичная маска («01.0») живёт только в
        // formattedBirthDate (ISO пуст) — иначе закрытие молча теряло ввод.
        birth_date: p.birth_date || convertDateToISO(formattedBirthDate) || formattedBirthDate || '',
        gender: p.gender || ''
      },
      cart: {
        items: (wizardData.cart.items ?? []) as unknown as Array<Record<string, unknown>>,
        discount_mode: wizardData.cart.discount_mode || 'none',
        all_free: Boolean(wizardData.cart.all_free)
      }
    });
    return current !== initialContentRef.current;
  };

  // Codex R11 PR 3097 (P2): проп isProcessing перегружен ЗАГРУЗКОЙ пациента
  const submitInFlightRef = useRef(false);
  const requestCloseInFlightRef = useRef(false);
  const requestClose = async () => {
    if (submitInFlightRef.current) return;
    if (requestCloseInFlightRef.current) return; // без второго диалога подтверждения
    requestCloseInFlightRef.current = true;

    try {
      if (wizardHasUserContent()) {
        const discardConfirmed = await confirm({
          title: t('misc.aw_discard_changes_title'),
          message: t('misc.aw_discard_changes_message'),
          confirmLabel: t('misc.aw_discard_changes_confirm'),
          cancelLabel: t('misc.cancel'),
          intent: 'danger',
        });
        if (!discardConfirmed) return;
      }
      onClose?.();
    } finally {
      requestCloseInFlightRef.current = false;
    }
  };

  const requestCloseRef = useRef<() => void>(() => {});
  requestCloseRef.current = requestClose;

  // ===================== ГОРЯЧИЕ КЛАВИШИ =====================

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (!isOpen || awaitingTodayCard || pendingBenefitReviewRef.current) return;
      // Codex R3 PR 3097 (P2): при открытом диалоге подтверждения шорткаты
      // принадлежат ему (иначе Enter продвигал мастер под диалогом, а второй
      // confirm() заменял ожидающий).
      if (confirmDialogOpenRef.current) return;
      const target = e.target as HTMLElement | null;

      // Ctrl+Enter — завершить: обрабатывается ДО guard'а интерактивных
      // целей (Codex R1 PR 3096), иначе фокус на кнопке гасил шорткат.
      if (e.key === 'Enter' && e.ctrlKey) {
        e.preventDefault();
        handleCompleteRef.current();
        return;
      }

      // Fix E: Enter не перехватывается на интерактивных элементах —
      // кнопки/ссылки/селекты нажимаются штатно (раньше preventDefault
      // глушил их, и Enter прыгал к следующему шагу).
      const interactiveTags = ['BUTTON', 'A', 'SELECT'];
      const isInteractiveTarget =
        Boolean(target && interactiveTags.includes(target.tagName)) ||
        Boolean(target?.isContentEditable);
      if (isInteractiveTarget) return;
      // Fix C: во время обработки повторный Enter/Ctrl+Enter игнорируется —
      // раньше двойное нажатие дважды запускало handleComplete (две корзины).
      if (isProcessing) return;

      // Fix F: Escape закрывает мастер через СОБСТВЕННУЮ защиту
      // (несохранённые данные → подтверждение; сохранение → блокировка).
      // Панельный setShowWizard(false) больше не обходит эту защиту.
      if (e.key === 'Escape') {
        e.preventDefault();
        requestCloseRef.current();
        return;
      }

      // Enter - следующий шаг (кроме textarea)
      if (e.key === 'Enter' && !e.shiftKey && !e.ctrlKey && target?.tagName !== 'TEXTAREA') {
        e.preventDefault();
        if (currentStep < totalSteps) {
          nextStepRef.current();
        } else {
          handleCompleteRef.current();
        }
      }

      // Shift+Enter в textarea - перенос строки (по умолчанию)
    };

    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, currentStep, totalSteps, isProcessing, awaitingTodayCard]);

  // ===================== ЗАВЕРШЕНИЕ =====================

  const selectedPatientId = Number(wizardData.patient.id);
  const canStartBenefitReview = hasRole(['Admin']) && !editMode && currentStep === totalSteps &&
    Number.isInteger(selectedPatientId) && selectedPatientId > 0 &&
    wizardData.cart.discount_mode === 'none' && !wizardData.cart.all_free &&
    cartQuoteStatus === 'ready' && Number(cartQuote?.total_amount) > 0;

  const finishBenefitReview = useCallback((verifiedTotal: string | null) => {
    const saved = pendingBenefitReviewRef.current;
    if (!saved) return;
    pendingBenefitReviewRef.current = null;
    onComplete?.(verifiedTotal === null
      ? { ...saved.result, payment_dialog_deferred: true }
      : { ...saved.result, total_amount: verifiedTotal });
    onClose?.();
  }, [onComplete, onClose]);

  const handleComplete = async (reviewBenefit = false) => {
    if (benefitReview || pendingBenefitReviewRef.current || (reviewBenefit && !canStartBenefitReview)) return;
    // Fix C: реентерабельный лок — повторный вызов во время обработки
    // (двойной Enter, Enter + Ctrl+Enter, клик + Enter) игнорируется.
    if (submitLockRef.current) {
      logger.warn('[AppointmentWizardV2] handleComplete re-entered while processing; ignored');
      return;
    }
    submitLockRef.current = true;
    try {
      await runHandleComplete(reviewBenefit);
    } finally {
      submitLockRef.current = false;
    }
  };
  const runHandleComplete = async (reviewBenefit: boolean) => {
    if (addServiceToday && (addServicePatientId === null || wizardData.patient.id !== addServicePatientId)) {
      toast.error(t('misc.aw_patient_not_determined'));
      return;
    }
    if (!validateStep(currentStep)) return;

    // P-022 fix: previously used toast.warning/toast.info as blocking validation
    // (early return after toast). Toasts are non-modal and easy to miss — the
    // user clicks "Завершить" and nothing visible happens besides a transient
    // notification. Now we surface these as inline errors in the cart via
    // errors.repeat, which is rendered next to the cart content (see cart
    // error block at the bottom of Step 2). Toasts are kept only for the
    // auth-token check below, which is not cart-validation.
    const isRepeatMode = wizardData.cart.discount_mode === 'repeat' && !wizardData.cart.all_free;
    if (isRepeatMode) {
      if (!repeatSuggestionSummary.hasConsultations) {
        setErrors((prev) => ({ ...prev, repeat: t('misc.aw_repeat_only_consultations') }));
        setCurrentStep(STEP_CART); // Ensure user is on the cart step to see the error
        return;
      }
      if (repeatSuggestionSummary.hasUnknown || isRepeatEligibilityLoading) {
        setErrors((prev) => ({ ...prev, repeat: t('misc.aw_repeat_wait_before_complete') }));
        setCurrentStep(STEP_CART);
        return;
      }
      if (!repeatSuggestionSummary.fullyEligible) {
        setErrors((prev) => ({ ...prev, repeat: MIXED_REPEAT_WARNING }));
        setCurrentStep(STEP_CART);
        return;
      }
      // Clear any prior repeat error if validation now passes
      setErrors((prev) => {
        if (!prev.repeat) return prev;
        const next = { ...prev };
        delete next.repeat;
        return next;
      });
    } else {
      // Clear stale repeat error when not in repeat mode
      setErrors((prev) => {
        if (!prev.repeat) return prev;
        const next = { ...prev };
        delete next.repeat;
        return next;
      });
    }

    // Проверяем токен авторизации
    const token = tokenManager.getAccessToken();
    if (!token) {
      toast.error(t('misc.aw_auth_required'));
      return;
    }

    // UX Audit Registrar #9: Summary confirmation перед завершением.
    // Показываем что именно будет создано — услуги, количество визитов, сумма.
    // Раньше кнопка «Завершить» сразу создавала запись без preview.
    const cartItems = wizardData.cart.items || [];
    const doctorCount = new Set(cartItems.map((item) => (item as { doctor_id?: string | number }).doctor_id).filter(Boolean)).size;

    // Fix D (trusted pricing): подтверждение показывает ТОЛЬКО серверный
    // расчёт (квота). Раньше сумма считалась из item.price (несуществующее
    // поле) и показывала 0 для платных услуг. Если квота не готова —
    // завершение блокируется: недостоверную сумму показывать нельзя.
    if (cartQuoteStatus !== 'ready' || !cartQuote) {
      const quoteError =
        cartQuoteStatus === 'loading'
          ? t('misc.aw_quote_calculating')
          : t('misc.aw_quote_error');
      setErrors((prev) => ({ ...prev, quote: quoteError }));
      setCurrentStep(STEP_CART);
      return;
    }
    setErrors((prev) => {
      if (!prev.quote) return prev;
      const next = { ...prev };
      delete next.quote;
      return next;
    });

    const totalAmount = Number(cartQuote.total_amount) || 0;

    // Itemized breakdown из квоты: услуга × количество, скидка, итог строки
    // Codex R8 PR 3115 (P2): отрицательные значения снижения показываются СО
    // ЗНАКОМ — «бесплатно» только для ровно нуля; otherwise the confirmation
    // hid the invoice reduction and mispresented an adjustment as a freebie.
    const formatQuoteAmount = (value: number) =>
      `${new Intl.NumberFormat('ru-RU').format(value)} ${t('misc.aw_currency_sum')}`;
    const itemizedLines = cartQuote.items.map((item) => {
      const qty = Number(item.quantity ?? 1);
      const finalPrice = Number(item.final_price) || 0;
      const discountSuffix = item.discount_percent > 0 ? ` (−${item.discount_percent}%)` : '';
      const priceStr = finalPrice !== 0 ? formatQuoteAmount(finalPrice) : t('misc.aw_free');
      return `• ${item.service_name}${qty > 1 ? ` ×${qty}` : ''}${discountSuffix} — ${priceStr}`;
    });

    const summaryLines = [
      t('misc.aw_summary_patient', { name: wizardData.patient.fio || '—' }),
      '',
      ...itemizedLines,
      '',
      doctorCount > 1 ? t('misc.aw_summary_doctors_count', { count: doctorCount }) : null,
      totalAmount !== 0 ? t('misc.aw_summary_total', { amount: formatQuoteAmount(totalAmount) }) : t('misc.aw_summary_free'),
      cartQuote.approval_status === 'pending' ? t('misc.aw_quote_pending_approval') : null,
      reviewBenefit ? t('misc.aw_benefit_save_first') : null,
    ].filter(Boolean);

    // UX Audit Registrar #2: window.confirm() → useConfirm hook.
    // PR-24: parameterize title/CTA by editMode so user sees "Обновить" not "Создать"
    const confirmed = await confirm({
      title: editMode ? t('misc.aw_confirm_update_title') : t('misc.aw_confirm_create_title'),
      message: editMode ? t('misc.aw_confirm_update_message') : t('misc.aw_confirm_create_message'),
      description: summaryLines.join('\n'),
      confirmLabel: editMode ? t('misc.aw_confirm_update_label') : t('misc.aw_confirm_create_label'),
      cancelLabel: t('misc.cancel'),
      intent: 'primary',
    });
    if (!confirmed) {
      return;
    }

    // UX Audit Stage 3 (Wizard issue 5.1):
    // Проверяем валидность токена через централизованный helper.
    // Раньше это был raw fetch() с проверкой status === 401.
    try {
      const isAuthorized = await checkAuthProbe();
      if (!isAuthorized) {
        toast.error(t('misc.aw_session_expired'));
        return;
      }
    } catch (error: unknown) {
      logger.error('❌ Ошибка проверки токена:', error);
      toast.error(t('misc.aw_auth_check_failed'));
      return;
    }

    setIsProcessing(true);
    submitInFlightRef.current = true; // R11 PR 3097: окно сабмита открыто
    try {
      // ✅ ИСПРАВЛЕНО: Валидация корзины перед подготовкой данных
      if (!wizardData.cart.items || wizardData.cart.items.length === 0) {
        toast.error(t('misc.aw_cart_empty_add_services'));
        return;
      }

      // Проверяем, что все элементы корзины имеют service_id
      const itemsWithoutServiceId = wizardData.cart.items.filter((item) => !(item as { service_id?: string | number }).service_id);
      if (itemsWithoutServiceId.length > 0) {
        logger.error('❌ Найдены элементы корзины без service_id:', itemsWithoutServiceId);
        toast.error(t('misc.aw_services_unprocessable_readd'));
        return;
      }

      // ✅ ИСПРАВЛЕНО: Сначала группируем услуги по визитам
      let visits: unknown[] = groupCartItemsByVisit(
        wizardData.cart.items as Parameters<typeof groupCartItemsByVisit>[0],
        getDepartmentByService,
        getResourceQueueTagByService,
      );
      if (!visits || visits.length === 0) {
        toast.error(t('misc.aw_cart_empty_or_invalid'));
        return;
      }

      // Проверяем, что все визиты имеют хотя бы одну услугу с service_id
      const invalidVisits = visits.filter((visit) => {
        const v = visit as { services?: Array<{ service_id?: string | number }> };
      return !v.services ||
      v.services.length === 0 ||
      v.services.some((s) => !s.service_id)
      ;
      });

      if (invalidVisits.length > 0) {
        logger.error('❌ Найдены визиты с невалидными услугами:', invalidVisits);
        toast.error(t('misc.aw_services_unprocessable_reload'));
        return;
      }

      // ✅ НОВОЕ: Локальная переменная для patient_id, которую будем заполнять по мере создания/поиска пациента
      let patientId = wizardData.patient.id;
      const initialPatientId = resolveInitialPatientId(initialData);
      if (editMode && initialPatientId && !patientId) {
        patientId = initialPatientId as string | number;
        logger.warn('[AppointmentWizardV2] Restored edit-mode patient_id from initialData before submit', {
          patientId: initialPatientId
        });
      }
      const normalizedPhone = wizardData.patient.phone
        ? normalizeUzbekPhoneForApi(wizardData.patient.phone)
        : null;
      const selectedPatientSex = genderToPatientSexForApi(wizardData.patient.gender);

      // === ШАГ 1: ОПРЕДЕЛЯЕМ ИЛИ НАХОДИМ patient_id ===

      // В режиме EDIT MODE с QR-пациентом (patient_id = null)
      if (editMode && !patientId && wizardData.patient.phone) {
        logger.log('🔍 Edit mode: patient_id is null, searching for existing patient by phone...');
        // REG-FE-013 (audit ledger 3803): значения пациента (ФИО/телефон/
        // дата рождения) не логируются — только факт поиска.
        logger.log('📞 Patient data: <redacted — resolving by phone>');

        // Ищем пациента по телефону
        // UX Audit Stage 3 (Wizard issue 5.1 + 5.3):
        // Заменён двойной raw fetch() (по форматированному + очищенному телефону)
        // на единый helper findPatientByPhoneVariants из api/patients.
        const foundPatient = await findPatientByPhoneVariants(normalizedPhone as string);
        if (foundPatient) {
          logger.log('📋 Found existing patient by phone:', foundPatient.id);
        }

        if (foundPatient) {
          // Fix A (safe patient selection): авто-привязка к найденной по телефону
          // карточке допустима только при совпадении ФИО. Семейный телефон не
          // должен молча менять пациента — при расхождении требуется явное
          // подтверждение регистратора.
          const foundFio = String(
            foundPatient.full_name || foundPatient.name || foundPatient.last_name || ''
          ).trim();
          const formFio = String(wizardData.patient.fio || '').trim();
          const identityMatches =
            foundFio.length > 0 &&
            formFio.length > 0 &&
            foundFio.toLowerCase() === formFio.toLowerCase();

          if (!identityMatches) {
            const attachConfirmed = await confirm({
              title: t('misc.aw_attach_found_patient_title'),
              message: t('misc.aw_attach_found_patient_message', { fio: foundFio || '—', phone: wizardData.patient.phone }),
              description: t('misc.aw_attach_found_patient_description'),
              confirmLabel: t('misc.aw_attach_found_patient_confirm'),
              cancelLabel: t('misc.cancel'),
              intent: 'primary',
            });

            if (!attachConfirmed) {
              logger.warn('[AppointmentWizardV2] Edit-mode phone attach declined by user; stopping for explicit choice');
              setPhoneError({
                message: t('misc.aw_patient_phone_conflict_stop'),
                patient: foundPatient
              });
              setCurrentStep(STEP_PATIENT);
              toast.error(t('misc.aw_patient_phone_conflict_stop'));
              return;
            }
          }

          // Обновляем локальный patientId и wizardData
          patientId = foundPatient.id as string | number;
          setWizardData((prev) => ({
            ...prev,
            patient: { ...prev.patient, id: foundPatient.id as string | number }
          }));
          logger.log('✅ Found existing patient:', foundPatient.id);

          // Обновляем данные пациента если нужно
          const foundPatientSex = genderToPatientSexForApi(resolvePatientGenderValue(foundPatient));
          const needsUpdate =
          wizardData.patient.birth_date && wizardData.patient.birth_date !== foundPatient.birth_date ||
          wizardData.patient.address && wizardData.patient.address !== foundPatient.address ||
          selectedPatientSex && selectedPatientSex !== foundPatientSex;

          if (needsUpdate) {
            logger.log('🔄 Updating patient data...');
            const updateData: Record<string, unknown> = {};

            if (wizardData.patient.birth_date) updateData.birth_date = wizardData.patient.birth_date;
            if (wizardData.patient.address) updateData.address = wizardData.patient.address;
            if (selectedPatientSex) updateData.sex = selectedPatientSex;

            try {
              // UX Audit Stage 3: заменён raw fetch() PUT на updatePatient().
              await updatePatient(foundPatient.id as string | number, updateData);
              // E-054 leftover 2 (superseded PR 3086 Fix B): 200 не доказывает
              // сохранение — перечитываем карточку и сверяем отправленные
              // поля. Расхождение → остановка отправки без корзины.
              const cardReadBack = await getPatient(foundPatient.id as string | number);
              const persistMismatches = findCardPersistMismatches(
                updateData,
                cardReadBack as unknown as Record<string, unknown>,
              );
              if (persistMismatches.length > 0) {
                logger.error('❌ Card save not persisted:', persistMismatches);
                toast.error(t('misc.aw_patient_profile_verify_failed'));
                return;
              }
              logger.log('✅ Patient data updated (read-back verified)');
            } catch (e: unknown) {
              // Раньше ошибка здесь проглатывалась (logger.warn + продолжение
              // потока) и корзина создавалась с несохранёнными правками
              // карточки — тихая потеря данных. Теперь отправка
              // останавливается с явной ошибкой, корзина не создаётся.
              const saveErr = e as Error & { status?: number; message?: string };
              logger.error('❌ Failed to update patient:', saveErr.status, saveErr.message);
              toast.error(t('misc.aw_patient_profile_save_failed', { message: saveErr.message || '' }));
              return;
            }
          }
        } else {
          // ✅ НОВОЕ: Если в режиме редактирования по QR пациент по телефону не найден,
          // создаем НОВОГО пациента с данными из формы, чтобы не блокировать завершение мастера.
          // REG-FE-013: телефон не интерполируется в сообщение лога.
          logger.warn('⚠️ Пациент с привязанным телефоном не найден. Создаем нового пациента (editMode + QR).');

          const patientData: Record<string, unknown> = {
            full_name: wizardData.patient.fio.trim(),
            sex: selectedPatientSex,
            last_name: wizardData.patient.lastName || '',
            first_name: wizardData.patient.firstName || '',
            middle_name: wizardData.patient.middleName || null,
            phone: normalizedPhone,
            address: wizardData.patient.address || null
          };

          if (wizardData.patient.birth_date) {
            patientData.birth_date = wizardData.patient.birth_date;
          }

          logger.log('📋 Данные для СОЗДАНИЯ пациента в editMode (QR fallback):', patientData);

          // UX Audit Stage 3: заменён raw fetch() POST на createPatient().
          // createPatient() бросает Error с детальным сообщением при неудаче
          // (например, «пациент уже существует»), нам не нужен else-блок.
          const newPatient = await createPatient(patientData);
          patientId = newPatient.id;
          setWizardData((prev) => ({
            ...prev,
            patient: { ...prev.patient, id: newPatient.id }
          }));
          logger.log('✅ Новый пациент создан в editMode (QR fallback):', newPatient.id);
        }
      }
      // В обычном режиме (не edit) создаем пациента если нужно
      else if (!editMode && !patientId) {
        // ✅ УПРОЩЕНО: Отправляем полное ФИО в API, backend нормализует его (Single Source of Truth)
        // Валидация обязательных полей
        if (!wizardData.patient.fio || !wizardData.patient.fio.trim()) {
          throw new Error(t('misc.aw_fio_required'));
        }

        // audit/phase-2, BS-52: removed two `logger.log` lines that printed
        // the first 20 chars of the JWT to the browser console. The logger's
        // PHI sanitizer only scrubs object arguments — primitive strings pass
        // through unchanged, so the JWT substring was visible in devtools.
        // PR-39/Medium-12 already removed the same pattern from api/client.ts;
        // this is the same regression in the wizard. The presence of a token
        // is implicit in the request succeeding; if we need explicit "no token"
        // signalling for debugging, it should be a boolean flag, never a
        // substring of the secret.
        const _token = tokenManager.getAccessToken();
        void _token;

        // Подготовка данных пациента - отправляем полное ФИО, backend нормализует
        const patientData: Record<string, unknown> = {
          full_name: wizardData.patient.fio.trim(),
          sex: selectedPatientSex,
          // Для обратной совместимости также отправляем отдельные поля (если есть)
          last_name: wizardData.patient.lastName || '',
          first_name: wizardData.patient.firstName || '',
          middle_name: wizardData.patient.middleName || null,
          phone: normalizedPhone,
          address: wizardData.patient.address || null
        };

        // Добавляем дату рождения только если она есть
        if (wizardData.patient.birth_date) {
          patientData.birth_date = wizardData.patient.birth_date;
        }

        logger.log('📋 Данные для создания пациента:', patientData);

        // UX Audit Stage 3 (Wizard issue 5.1):
        // Заменён большой raw fetch() блок (с if/else if/else для 200/400/other)
        // на createPatient() из api/patients, который инкапсулирует 400-логику.
        try {
          const patient = await createPatient(patientData);
          patientId = patient.id;
          setWizardData((prev) => ({
            ...prev,
            patient: { ...prev.patient, id: patient.id }
          }));
          logger.log('✅ Пациент создан успешно:', patient.id);
        } catch (createError: unknown) {
          // Fix A (safe patient selection): произвольный HTTP 400 больше НЕ
          // считается признаком «пациент уже существует». Прежняя логика при
          // любом 400 с телефоном автоматически привязывала форму к найденной
          // по телефону карточке — валидационная ошибка приводила к записи
          // визитов чужого пациента, а семейный телефон молча менял пациента.
          const createErr = createError as Error & { status?: number; message: string; code?: string };
          // E-054 leftover 3: дубль распознаётся по структурному коду
          // patient_phone_exists (backend detail {code, message}) ИЛИ по
          // строке (легаси/прочие источники 400) — OR conservativo.
          const isPhoneDuplicate =
            createErr.status === 400 &&
            (createErr.code === 'patient_phone_exists' || isPhoneDuplicateErrorMessage(createErr.message));

          if (isPhoneDuplicate && wizardData.patient.phone) {
            let conflictPatient: PatientRecord | null = null;
            try {
              // UX Audit Stage 3 (issue 5.3): используем findPatientByPhoneVariants
              conflictPatient = (await findPatientByPhoneVariants(
                normalizedPhone as string
              )) as unknown as PatientRecord | null;
            } catch (lookupError: unknown) {
              logger.warn('[AppointmentWizardV2] Phone lookup after duplicate-phone 400 failed', lookupError);
            }

            if (conflictPatient) {
              // Явная остановка: пользователь обязан сам выбрать карточку
              // (кнопка «Выбрать …» на шаге пациента) или изменить данные.
              // patient_id автоматически НЕ меняется.
              logger.warn('[AppointmentWizardV2] Duplicate phone on create; stopping for explicit patient choice');
              setPhoneError({
                message: t('misc.aw_patient_phone_conflict_stop'),
                patient: conflictPatient
              });
              setCurrentStep(STEP_PATIENT);
              toast.error(t('misc.aw_patient_phone_conflict_stop'));
              return;
            }

            throw new Error(t('misc.aw_patient_phone_exists_not_found', { phone: wizardData.patient.phone }));
          }

          if (createErr.status === 400) {
            // Нет телефона/не дубликат телефона — это ошибка валидации
            throw new Error(t('misc.aw_patient_validation_error', { message: createErr.message }));
          }

          // Другие ошибки (5xx, network)
          logger.error('❌ Ошибка создания пациента:', createErr.status, createErr.message);
          throw new Error(t('misc.aw_patient_creation_error', { status: createErr.status || '', message: createErr.message }));
        }
      }

      // На этом этапе patientId должен быть определён
      if (!patientId) {
        logger.error('❌ Не удалось определить patient_id перед созданием корзины', {
          wizardPatient: wizardData.patient
        });
        toast.error(t('misc.aw_patient_not_determined'));
        return;
      }

      const initialPatientSex = genderToPatientSexForApi(resolvePatientGenderValue(initialData));
      const hasEditDeltaRemoval = editMode && !fullUpdateQuoteRoute &&
        detectRemovedServicesWithinRetainedEntries(editOriginalServiceIdentity, wizardData.cart.items).length > 0;
      // For a partial removal, edit-delta alone persists demographic edits so
      // a rejected service change cannot partially save the patient's data.
      if (editMode && !hasEditDeltaRemoval && patientId && selectedPatientSex && selectedPatientSex !== initialPatientSex) {
        // UX Audit Stage 3 (Wizard issue 5.1): Заменён raw fetch() PUT на updatePatient() из api/patients.
        try {
          await updatePatient(patientId, { sex: selectedPatientSex });
          logger.log('[AppointmentWizardV2] Persisted edit-mode patient gender before submit', {
            patientId,
            sex: selectedPatientSex
          });
        } catch (updateError: unknown) {
          const updateErr = updateError as Error & { status?: number; message: string };
          logger.error('[AppointmentWizardV2] Failed to persist patient gender before edit submit', {
            patientId,
            status: updateErr.status,
            errorText: updateErr.message
          });
          toast.error(t('misc.aw_patient_gender_save_failed'));
          return;
        }
      }

      // Проверяем, редактируется ли запись в очереди (QR/desk/visit/appointment)
      const initialRecordKind = getWizardRecordKind(initialData);
      const initialSourceKind = getWizardSourceKind(initialData);
      const hasQueueEntries = editMode && initialData && (
      Array.isArray(initialData.queue_numbers) && initialData.queue_numbers.length > 0 ||
      initialSourceKind === 'online' ||
      initialSourceKind === 'desk' ||
      initialRecordKind === 'online_queue' ||
      initialRecordKind === 'visit' ||
      initialRecordKind === 'appointment');

      // Fix D (Codex R1 PR 3095): identity множеств считаются ОДИН раз через
      // useMemo (buildEditOriginalServiceIdentity) и шарятся сабмитом и
      // edit-квотой — квота строится из РОВНО того же edit-delta payload.
      const editOriginalIdentity = editOriginalServiceIdentity;
      const originalServiceIds = editOriginalIdentity.serviceIds;
      const originalQueueIds = editOriginalIdentity.queueIds; // ✅ available throughout handleComplete
      const entryUpdatedAtMap = editOriginalIdentity.entryUpdatedAtMap;

      // Legacy full-update and non-queue paths still do not support a
      // partial removal. Edit-delta prices and saves the explicit zero target.
      if (editMode && (fullUpdateQuoteRoute || !hasQueueEntries)) {
        const removed = detectRemovedServicesWithinRetainedEntries(
          editOriginalIdentity, wizardData.cart.items);
        if (removed.length > 0) {
          const refusal = describeRemovedWithinRetainedRows(removed);
          logger.warn('[AppointmentWizardV2] REG-FE-084: blocking submit', removed);
          setErrors((prev) => ({ ...prev, quote: refusal }));
          setCurrentStep(STEP_CART);
          toast.error(refusal, { style: TOAST_ERROR_STYLE });
          return; // НЕ сабмитим, НЕ рапортуем успех
        }
      }

      if (hasQueueEntries) {
        // ✅ Устанавливаем source по умолчанию для записей типа visit
        const effectiveSource = initialSourceKind || (
        initialRecordKind === 'visit' || initialRecordKind === 'appointment' ? 'desk' : 'online');

        const recordType = effectiveSource === 'online' ? 'QR-запись' : 'ручная запись';
        logger.log(`📝 Редактирование ${recordType}: проверяем новые услуги`, {
          source: initialData.source,
          effectiveSource,
          services: Array.isArray(initialData.services) ? initialData.services.length : 0
        });

        // ⭐ SSOT: Для чистых QR-записей (online_queue) обновляем существующую запись вместо создания новой
        const isOnlineQueueEntry = initialRecordKind === 'online_queue' && effectiveSource === 'online';
        // ✅ SSOT FIX: queue_entry_id приходит из backend для QR-визитов, иначе из queue_numbers
        const queueEntryId = resolveOnlineQueueEntryId(initialData, initialRecordKind, effectiveSource);

        if (isOnlineQueueEntry && queueEntryId) {
          logger.log(`⭐ SSOT: QR-запись ID=${queueEntryId}, обновляем через full-update endpoint...`);

          try {
            // Подготавливаем данные пациента
            const patientData: Record<string, unknown> = {
              patient_name: wizardData.patient.fio || wizardData.patient.name,
              phone: normalizedPhone,
              ...(birthDateEditedRef.current && wizardData.patient.birth_date
                ? { birth_date: wizardData.patient.birth_date }
                : {}),
              address: wizardData.patient.address || null
            };

            // Подготавливаем услуги из корзины
            const cartServices = wizardData.cart.items.map((item) => ({
              service_id: (item as { service_id?: string | number }).service_id,
              quantity: item.quantity || 1
            })).filter((s) => s.service_id != null) as Array<{ service_id: string | number; quantity: unknown }>;

            // Определяем visit_type и discount_mode
            const visitType = wizardData.cart.discount_mode === 'repeat' ? 'repeat' :
            wizardData.cart.discount_mode === 'benefit' ? 'benefit' : 'paid';
            const discountMode = wizardData.cart.discount_mode || 'none';
            const allFree = Boolean(wizardData.cart.all_free);

            // logger.log('📤 Вызов updateOnlineQueueEntry:', { ... }); // Removed to reduce noise

            // ⭐ FIX: Собираем все ID из объединённой строки для проверки дубликатов
            const aggregatedIds: Array<string | number> = (initialData.aggregated_ids as Array<string | number> | undefined) ||
            ((initialData.queue_numbers as Array<{ id?: string | number }> | undefined) || []).map((qn) => qn.id).filter((id): id is string | number => Boolean(id));

            const updateResult = await updateOnlineQueueEntry({
              entryId: queueEntryId,
              patientData,
              visitType,
              discountMode,
              services: cartServices,
              allFree,
              aggregatedIds, // ⭐ FIX: Передаём все ID для проверки дубликатов
              // Codex R4 PR 3095 (P1): привязка подтверждённой full-update квоты
              quoteToken: cartQuote?.quote_token
            });

            logger.log('✅ QR-запись успешно обновлена:', updateResult);
            toast.success(t('misc.aw_record_updated_success'));

            // Завершаем без создания новых записей
            // (QW-08: removed dead if(!editMode){localStorage.removeItem(...)} block)
            onComplete?.(updateResult);
            onClose?.();
            return; // ⭐ ВАЖНО: Завершаем handleComplete, не продолжаем с cart endpoint
          } catch (updateError: unknown) {
            // ⭐ FIX: Не продолжаем с fallback - это создавало дубликаты!
            logger.error('❌ Ошибка обновления QR-записи:', updateError);
            const errorMessage = getErrorMessage(updateError) || t('misc.aw_unknown_error');
            // Codex R6 PR 3095 (P2): stale-quote 409 — invalidate + refetch
            // (как в create-пути), иначе каждый retry resubmit'ит
            // отвергнутый токен, пока регистратор не тронет корзину.
            const updErr = updateError as Error & { status?: number; response?: { status?: number } };
            if (updErr.status === 409 || updErr.response?.status === 409) {
              setCartQuote(null);
              setCartQuoteStatus('idle');
              setQuoteRefreshNonce((n) => n + 1);
            }
            toast.error(t('misc.aw_record_update_error', { message: errorMessage }));
            setIsProcessing(false);
            return; // ⭐ CRITICAL: Не создаём дубликаты через cart endpoint
          }
        }

        // Fix D (Codex R1 PR 3095): множества исходных услуг вынесены в
        // buildEditOriginalServiceIdentity (wizardUtils); здесь используются
        // те же значения, что и в edit-квоте.
        const originalServiceCodes = editOriginalIdentity.serviceCodes;
        const originalServiceNames = editOriginalIdentity.serviceNames;

        // Определяем новые услуги (которых не было в исходной записи)
        // Сначала собираем все новые услуги с doctor_id для последующей конвертации
        const newServicesWithDoctorId: Array<{ doctor_id: string | number; service_id: string | number | undefined; service_name: string; quantity: number }> = [];
        const newServicesWithoutDoctor: Array<{ service_id: string | number | undefined; quantity: number }> = [];
        const existingServices: Array<{ service_id?: string | number; service_name?: string; service_price?: number; quantity?: number; original_queue_id?: string | number; [k: string]: unknown }> = [];

        for (const visit of visits as Array<{ doctor_id?: string | number; services: Array<{ service_id?: string | number; service_name?: string; service_price?: number; quantity?: number; original_queue_id?: string | number; [k: string]: unknown }>; [k: string]: unknown }>) {
          logger.log(`🔍 Проверка визита: doctor_id=${visit.doctor_id}, services count=${visit.services.length}`);
          for (const serviceItem of visit.services) {
            const service = servicesData.find((s) => s.id === serviceItem.service_id);
            if (!service) {
              logger.warn('⚠️ Услуга не найдена в servicesData:', serviceItem.service_id);
              continue;
            }

            // Проверяем, является ли услуга новой
            const hasExistingQueueIdentity = Boolean(serviceItem.original_queue_id);
            const isNewService = !hasExistingQueueIdentity &&
            !originalServiceIds.has(serviceItem.service_id) &&
            !originalServiceCodes.has((service.service_code || '').toUpperCase().trim()) &&
            !originalServiceNames.has((service.name || '').toLowerCase().trim());

            logger.log(`  🔍 Услуга "${service.name}" (ID: ${serviceItem.service_id}, код: ${service.service_code}):`, {
              isNewService,
              inServiceIds: originalServiceIds.has(serviceItem.service_id),
              inServiceCodes: originalServiceCodes.has((service.service_code || '').toUpperCase().trim()),
              inServiceNames: originalServiceNames.has((service.name || '').toLowerCase().trim()),
              hasExistingQueueIdentity,
              hasDoctorId: !!visit.doctor_id
            });

            if (isNewService) {
              // Новая услуга - нужно добавить через batch endpoint
              // specialist_id в batch endpoint канонически использует Doctor.id
              // Для услуг без врача (лаборатория) пропускаем batch endpoint
              if (visit.doctor_id) {
                logger.log(`  ✅ Новая услуга с врачом: "${service.name}", doctor_id=${visit.doctor_id}`);
                newServicesWithDoctorId.push({
                  doctor_id: visit.doctor_id,
                  service_id: serviceItem.service_id,
                  service_name: service.name,
                  quantity: serviceItem.quantity || 1
                });
              } else {
                // Услуга без врача - обработаем через обычный cart endpoint
                logger.log(`  ℹ️ Новая услуга без врача: "${service.name}", будет обработана через cart endpoint`);
                newServicesWithoutDoctor.push({
                  service_id: serviceItem.service_id,
                  quantity: serviceItem.quantity || 1
                });
              }
            } else {
              logger.log(`  ℹ️ Существующая услуга: "${service.name}"`);
              existingServices.push(serviceItem);
            }
          }
        }

        // ✅ Готовим batch payload в каноническом формате Doctor.id
        const newServices: Array<{ specialist_id: string | number | undefined; service_id: string | number | undefined; quantity: number }> = [];
        if (newServicesWithDoctorId.length > 0) {
          logger.log(`🔄 Подготовка ${newServicesWithDoctorId.length} новых услуг для batch endpoint через Doctor.id...`);
          newServicesWithDoctorId.forEach((item) => {
            newServices.push({
              specialist_id: item.doctor_id,
              service_id: item.service_id,
              quantity: item.quantity
            });
          });
        }

        // ✅ ИСПРАВЛЕНИЕ: Проверяем наличие новых услуг (как с врачами, так и без)
        const hasNewServices = newServices.length > 0 || newServicesWithoutDoctor.length > 0;

        // W2-PR1: edit-delta отправляет ЦЕЛЕВОЕ СОСТОЯНИЕ корзины — новые
        // услуги И изменившиеся количества существующих позиций (знаковая
        // дельта на backend). Раньше существующие позиции не отправлялись
        // вовсе: изменение количества/скидки без добавления новой услуги
        // завершалось «успехом», обновляя только данные пациента.
        const editDeltaBuild = buildEditDeltaTargetItems(
          (wizardData.cart.items ?? []) as Array<Record<string, unknown>>,
          servicesData,
          editOriginalIdentity,
        );

        // Codex R9 PR 3118 (P1): visit-only позиции (визит без записи очереди)
        // громко блокируют сабмит — edit-delta не маршрутизирует правку без
        // записи очереди; включение создало бы дублирующий визит на backend.
        if (editDeltaBuild.unroutable.length > 0) {
          setErrors((prev) => ({ ...prev, quote: describeUnroutableEditDeltaRows(editDeltaBuild.unroutable) }));
          setCurrentStep(STEP_CART);
          return;
        }

        if (editMode && editDeltaBuild.items.length > 0) {
          const patientDataForEditDelta: Record<string, unknown> = {
            full_name: wizardData.patient.fio || wizardData.patient.name,
            phone: normalizedPhone,
            birth_date: birthDateEditedRef.current ? wizardData.patient.birth_date || undefined : undefined,
            sex: selectedPatientSex,
            address: wizardData.patient.address || null
          };
          Object.keys(patientDataForEditDelta).forEach((key) => {
            if (patientDataForEditDelta[key] === undefined) {
              delete patientDataForEditDelta[key];
            }
          });

          try {
            logger.log('[AppointmentWizardV2] edit mode with service delta; applying edit delta', {
              serviceCount: editDeltaBuild.items.length,
              hasNew: editDeltaBuild.hasNew,
              hasQuantityChange: editDeltaBuild.hasQuantityChange,
              existingQueueEntryIds: Array.from(originalQueueIds)
            });
            const editDeltaResult = await applyRegistrarEditDelta({
              patientId,
              // W2-PR2: день редактируемой записи (зеркало edit-квоты и
              // backend-канонизации по preferred-записям) — правка будущей
              // записи больше не переносится в «сегодня».
              targetDate: editRecordDate ?? getLocalDateString(),
              patientData: patientDataForEditDelta,
              paymentMethod: wizardData.payment.method,
              discountMode: wizardData.cart.discount_mode,
              allFree: wizardData.cart.all_free,
              services: editDeltaBuild.items,
              existingQueueEntryIds: Array.from(originalQueueIds),
              // PR-14: pass optimistic-locking map so backend can detect
              // concurrent edits (last-write-wins → 409 Conflict).
              expectedEntryUpdatedAt: Object.keys(entryUpdatedAtMap).length > 0 ? entryUpdatedAtMap : null,
              // Codex R4 PR 3095 (P1): привязка подтверждённой edit-квоты
              quoteToken: cartQuote?.quote_token,
            });

            if (!editDeltaResult?.success) {
              throw new Error(editDeltaResult?.message || 'Edit delta failed');
            }

            // Codex R14 PR 3121 (P1): неудача отмены удалённых записей ПОСЛЕ
            // успешного edit-delta — частичное сохранение. Отдельный catch
            // (не общий R6-обработчик ниже): повторы edit-delta здесь
            // недопустимы (правка уже применена), успех/закрытие не
            // выполняются — пользователь видит явную ошибку и открытый
            // мастер.
            try {
              await cancelRemovedQueueEntries(Array.from(originalQueueIds), wizardData.cart.items, 'edit-delta');
            } catch (cancelError: unknown) {
              logger.error('[AppointmentWizardV2] removed-entry cancellation failed after edit-delta save (partial state)', cancelError);
              toast.error(getErrorMessage(cancelError) || t('misc.aw_record_update_failed'));
              return;
            }
            toast.success(t('misc.aw_record_updated_short'));
            onComplete?.(editDeltaResult);
            onClose?.();
            return;
          } catch (editDeltaError: unknown) {
            logger.error('[AppointmentWizardV2] edit delta failed', editDeltaError);
            // Codex R6 PR 3095 (P2): stale-quote 409 — invalidate + refetch
            // (как в create-пути), иначе retry повторяет отвергнутый токен.
            const deltaErr = editDeltaError as Error & { status?: number; response?: { status?: number } };
            if (deltaErr.status === 409 || deltaErr.response?.status === 409) {
              setCartQuote(null);
              setCartQuoteStatus('idle');
              setQuoteRefreshNonce((n) => n + 1);
            }
            toast.error(getErrorMessage(editDeltaError) || t('misc.aw_record_update_failed'));
            return;
          }
        }

        if (editMode && !hasNewServices) {
          logger.log('[AppointmentWizardV2] edit mode without new services; bypassing registrar/cart to avoid duplicate visits');
          visits = [];
        }

        if (hasNewServices) {
          logger.log(`✅ Найдены новые услуги для ${recordType}:`, {
            withDoctor: newServices.length,
            withoutDoctor: newServicesWithoutDoctor.length
          });

          // Фильтруем услуги, которые требуют специалиста (имеют specialist_id)
          const servicesWithSpecialist = newServices.filter((s) => s.specialist_id) as Array<{ specialist_id: string | number; service_id: string | number; quantity?: number }>;

          if (servicesWithSpecialist.length > 0) {
            // Используем batch endpoint для добавления новых услуг с специалистами
            try {
              // ✅ Сохраняем оригинальный source (online для QR, desk для ручных записей)
              const originalSource = effectiveSource; // Используем effectiveSource, установленный выше
              logger.log(`📤 Вызов batch endpoint для ${servicesWithSpecialist.length} новых услуг с source="${originalSource}"...`);

              const batchResult = await createQueueEntriesBatch({
                patientId: patientId,
                source: originalSource, // ⭐ Сохраняем оригинальный source
                services: servicesWithSpecialist
              });

              logger.log('✅ Batch endpoint успешно создал записи:', batchResult);
              toast.success(t('misc.aw_added_new_services_to_queue', { count: servicesWithSpecialist.length }));

              // Если есть услуги без специалиста, обрабатываем их через обычный cart endpoint
              if (newServicesWithoutDoctor.length > 0) {
                logger.log('ℹ️ Найдены услуги без специалиста, обрабатываем через cart endpoint');
                // Продолжаем с обычным cart endpoint для услуг без специалиста
              } else {
                // Все услуги обработаны через batch endpoint
                // Обновляем данные пациента через cart endpoint (если нужно обновить личные данные)
                // Но не создаем новые визиты, так как новые услуги уже добавлены в очередь
                logger.log('✅ Все новые услуги обработаны через batch endpoint');

                // Если нужно обновить личные данные пациента, вызываем cart endpoint с существующими услугами
                // Иначе просто завершаем
                if (existingServices.length > 0 || Object.keys(wizardData.patient).some((key) => {
                  const initialValue = initialData[`patient_${key}`] || initialData[key];
                  const currentValue = wizardData.patient[key];
                  return initialValue !== currentValue;
                })) {
                  logger.log('ℹ️ Обновляем личные данные пациента через cart endpoint...');
                  // ✅ ИСПРАВЛЕНО Bug 1: В режиме редактирования, когда все новые услуги обработаны через batch,
                  // не отправляем существующие визиты в cart endpoint, чтобы избежать дубликатов
                  // Cart endpoint используется только для обновления данных пациента, не для создания визитов
                  if (editMode) {
                    visits = []; // Пустой массив - не создаем новые визиты, только обновляем данные пациента
                    logger.log('📝 Режим редактирования: visits установлен в [] для обновления только данных пациента');
                  }
                  // Продолжаем с cart endpoint для обновления данных
                } else {
                  // Нет изменений в данных, просто завершаем
                  // ✅ НОВОЕ: Обработка удаленных записей очереди
                  // Находим записи, которых больше нет в корзине.
                  // REG-FE-085: единая нормализованная идентичность записи
                  // (String) — как в cancelRemovedQueueEntries; инлайн-Set
                  // со смешанными типами (42 vs "42") ошибочно отменял
                  // СОХРАНЯЕМУЮ запись.
                  const removedQueueIds = getRemovedQueueEntryIds(
                    Array.from(originalQueueIds),
                    wizardData.cart.items
                  );

                  if (removedQueueIds.length > 0) {
                    logger.log(`🗑️ Найдены удаленные записи очереди: ${removedQueueIds.join(', ')}. Отменяем их...`);
                    try {
                      // Параллельная отмена всех удаленных записей
                      await Promise.all(removedQueueIds.map((id) =>
                      api.post(`/online-queue/entries/${id}/cancel`).
                      catch((err) => {
                        logger.error(`❌ Ошибка отмены записи очереди ${id}:`, err);
                        // Не прерываем процесс, если одна отмена не удалась
                      })
                      ));
                      logger.log('✅ Все удаленные записи очереди успешно отменены');
                    } catch (error: unknown) {
                      logger.error('❌ Ошибка при отмене записей очереди:', error);
                    }
                  } else {
                    logger.log('ℹ️ Нет удаленных записей очереди для отмены');
                  }

                  // (QW-08: removed dead if(!editMode){localStorage.removeItem(...)} block)
                  onComplete?.(batchResult);
                  onClose?.();
                  return;
                }
              }
            } catch (batchError: unknown) {
              const batchErr = batchError as Error & { message?: string };
              logger.error('❌ Ошибка batch endpoint:', batchError);
              toast.error(t('misc.aw_add_services_error', { message: batchErr.message || t('misc.aw_unknown_error') }));
              // Продолжаем с обычным cart endpoint как fallback
              logger.log('ℹ️ Продолжаем с cart endpoint как fallback...');
            }
          }

          // ✅ Обработка услуг без специалиста (лаборатория и т.д.)
          if (newServicesWithoutDoctor.length > 0) {
            logger.log('ℹ️ Новые услуги не требуют специалиста, используем обычный cart endpoint');

            // ✅ ИСПРАВЛЕНИЕ: В режиме редактирования создаем визиты только из НОВЫХ услуг
            if (editMode) {
              logger.log('📝 Режим редактирования: создаем визиты только из новых услуг');

              // ✅ ИСПРАВЛЕНО: Сохраняем существующие визиты и добавляем только новые
              // По сценарию 5: новые услуги создают новые визиты, существующие не изменяются
              // Но для cart endpoint нужно отправить только новые визиты (существующие уже в БД)
              const visitDate = getLocalDateString();
              const newVisitsOnly = groupCartItemsByVisit(
                newServicesWithoutDoctor.map((item) => ({
                  ...item,
                  doctor_id: null,
                  visit_date: visitDate,
                  visit_time: null,
                })),
                getDepartmentByService,
                getResourceQueueTagByService,
              );
              visits = newVisitsOnly;
              logger.log('📋 Созданы визиты только из новых услуг:', visits.length);
              logger.log('ℹ️ Существующие визиты не изменяются (остаются в БД)');
            }
            // Все новые услуги без специалиста - обрабатываем через cart endpoint
          }
        } else {
          logger.log('ℹ️ Новых услуг не найдено, используем обычный cart endpoint для обновления данных');
          // Нет новых услуг, но возможно нужно обновить данные пациента
          // Продолжаем с обычным cart endpoint
        }
      }

      // === ШАГ 2: СОЗДАЁМ КОРЗИНУ ВИЗИТОВ ИЛИ ОБНОВЛЯЕМ ДАННЫЕ ПАЦИЕНТА ===

      // ✅ ИСПРАВЛЕНО Bug 2: Если visits пустой (все услуги обработаны через batch),
      // используем отдельный endpoint для обновления данных пациента, чтобы не создавать invoice с нулевой суммой
      if (visits.length === 0 && editMode) {
        logger.log('📝 Режим редактирования: visits пустой, обновляем только данные пациента через patients API');

        // Обновляем данные пациента через отдельный endpoint
        const patientUpdateData: Record<string, unknown> = {
          full_name: wizardData.patient.fio || wizardData.patient.name,
          phone: normalizedPhone,
          birth_date: birthDateEditedRef.current ? wizardData.patient.birth_date || undefined : undefined,
          sex: selectedPatientSex,
          address: wizardData.patient.address || (initialData?.address ? '' : undefined)
        };

        // Удаляем undefined значения
        Object.keys(patientUpdateData).forEach((key) =>
        patientUpdateData[key] === undefined && delete patientUpdateData[key]
        );

        try {
          // UX Audit Stage 3 (Wizard issue 5.1): Заменён raw fetch() PUT на updatePatient() из api/patients.
          // updatePatient() бросает Error с .message и .status при неудаче.
          await updatePatient(patientId, patientUpdateData);
          logger.log('✅ Данные пациента успешно обновлены');

          // ✅ НОВОЕ: Обработка удаленных записей очереди (для patient update path)
          // REG-FE-085: нормализованная идентичность записи (см. getRemovedQueueEntryIds)
          // вместо сырого Set<string|number> сравнения.
          const removedQueueIds = getRemovedQueueEntryIds(
            Array.from(originalQueueIds),
            wizardData.cart.items
          );

          // Codex R14 PR 3121 (P1): отмены выполняются ДО success-тоста и
          // onComplete — неудача (QueueEntryCancelError) уходит в общий
          // catch ниже: без ложного успеха, без закрытия мастера, с явным
          // сообщением о частичном сохранении.
          if (removedQueueIds.length > 0) {
            logger.log(`🗑️ Найдены удаленные записи очереди (Update Path): ${removedQueueIds.join(', ')}`);
            await cancelRemovedQueueEntries(Array.from(originalQueueIds), wizardData.cart.items, 'patient-update');
          }

          toast.success(t('misc.aw_patient_data_updated'));
          onComplete?.({ success: true, message: t('misc.aw_patient_data_updated') });
          onClose?.();
          return;
        } catch (patientError: unknown) {
          const patientErr = patientError as Error & { message?: string };
          logger.error('❌ Ошибка обновления данных пациента:', patientError);
          toast.error(t('misc.aw_patient_data_update_error', { message: patientErr.message || t('misc.aw_unknown_error') }));
          // Продолжаем с обычным flow (хотя visits пустой, это не должно произойти)
        }
      }

      // ✅ ИСПРАВЛЕНО Bug 2: Предотвращаем отправку пустой корзины, если визитов нет
      // Это может произойти в режиме редактирования, если мы пытались обновить пациента и произошла ошибка,
      // или если все новые услуги были обработаны через batch endpoint.
      if (visits.length === 0) {
        logger.warn('⚠️ Нет визитов для создания в корзине (visits is empty). Пропускаем вызов /registrar/cart.');
        if (editMode) {
          // Ошибка (если была) уже обработана в блоках выше, просто выходим
          return;
        }
        // В режиме создания, если визитов нет, показываем предупреждение
        toast.warning(t('misc.aw_cart_empty_create_record'));
        return;
      }

      const cartData = {
        patient_id: patientId,
        ...(addServiceToday ? { today_only: true } : {}),
        visits: visits,
        discount_mode: wizardData.cart.discount_mode,
        payment_method: wizardData.payment.method,
        all_free: wizardData.cart.all_free,
        notes: wizardData.cart.notes,
        // Codex R3 PR 3095 (P1): привязка подтверждённой квоты. Backend
        // перепроверяет цены/настройки; расхождение → 409 «подтвердите новую
        // сумму» вместо тихого invoice на другую сумму.
        quote_token: cartQuote?.quote_token
      };

      // Создаём корзину визитов (createRegistrarCart бросает Error с .status).
      let result;
      try {
        // Fix C + Codex R2 PR 3092 (P1): один сабмит = один ключ + снимок
        // payload; изменённые данные со старым ключом запрещены (409).
        const idemGuard = cartIdempotencyGuard({
          existingKey: cartIdempotencyKeyRef.current,
          existingPayload: cartIdempotencyPayloadRef.current,
          payload: JSON.stringify(cartData),
          newKey: createIdempotencyKey(),
        });
        if (idemGuard.action === 'block') {
          logger.warn('Fix C (Codex R2): payload changed after the failed attempt');
          toast.error(t('misc.aw_cart_retry_payload_changed'), { style: TOAST_WARNING_STYLE });
          return; // НЕ отправляем: запись могла быть уже создана
        }
        cartIdempotencyKeyRef.current = idemGuard.key;
        cartIdempotencyPayloadRef.current = idemGuard.payload;
        result = await createRegistrarCart(cartData, { idempotencyKey: idemGuard.key as string });
        cartIdempotencyKeyRef.current = null; // успех — ключ отработал
        cartIdempotencyPayloadRef.current = null;
      } catch (cartError: unknown) {
        // Обработка ошибок создания корзины
        const cartErr = cartError as Error & {
          status?: number;
          message?: string;
          response?: { data?: { code?: string; detail?: string } };
        };
        let errorMessage = cartErr.message || t('misc.aw_record_creation_error_status', { status: cartErr.status || 'network' });
        const isPermissionError = cartErr.status === 403;

        logger.error('❌ Ошибка создания корзины:', cartErr.status, errorMessage);

        // Codex R11 PR 3092 (P2): IN-FLIGHT 409 — повтор вернёт закоммиченный
        // ответ; UNCERTAIN-OUTCOME — сверка с рабочим списком + ротация ключа.
        const backendCode = cartErr.response?.data?.code;
        if (cartErr.status === 409 && backendCode === 'idempotency_uncertain_outcome') {
          const reconciled = await confirm({
            title: t('misc.aw_idem_uncertain_title'),
            message: t('misc.aw_idem_uncertain_message'),
            confirmLabel: t('misc.aw_idem_uncertain_confirm'),
            cancelLabel: t('misc.aw_idem_uncertain_cancel'),
            intent: 'danger',
          });
          if (reconciled) {
            logger.warn('Fix C (Codex R11): reconciled — rotating the idempotency key');
            cartIdempotencyKeyRef.current = null;
            cartIdempotencyPayloadRef.current = null;
            toast.info(t('misc.aw_idem_key_released'), { style: TOAST_WARNING_STYLE });
          }
          return; // НЕ закрываем мастер: ключ разведён, корзина сохранена
        }

        // Codex R3/R8 PR 3092 (P2): definitive 4xx (кроме 409/403) доказывает
        // не-коммит — ключ освобождается; неоднозначные исходы удерживают
        // привязку (403 несёт ЗАКОММИЧЕННЫЙ снапшот — очистка дала бы дубликат).
        const definitiveNonCommit =
          typeof cartErr.status === 'number' &&
          cartErr.status >= 400 &&
          cartErr.status < 500 &&
          cartErr.status !== 409 &&
          cartErr.status !== 403;
        if (definitiveNonCommit) {
          logger.log('Fix C (Codex R3): definitive non-commit response — releasing the bound idempotency key for a corrected retry');
          cartIdempotencyKeyRef.current = null;
          cartIdempotencyPayloadRef.current = null;
        }

        // Codex R4 PR 3095 (P2): stale-quote 409 — invalidate the quote and
        // immediately request the current itemized pricing, so pressing
        // Complete reconfirms the NEW amount instead of resubmitting the
        // stale one indefinitely.
        // Codex R16 PR 3095 (P2): stale-price 409 — pre-commit validation
        // failure, so rotate BOTH idempotency refs together with the quote
        // refresh. The refreshed quote has a NEW quote_token: the next
        // submission serializes a different payload, and the key still bound
        // to the old payload would be blocked locally by cartIdempotencyGuard
        // before any request reaches the backend — the registrar could never
        // confirm the new amount. Idempotency 409s (uncertain-outcome /
        // in-flight / payload-mismatch) carry an `idempotency_*` code and
        // must NOT release the binding: the uncertain case already returned
        // above; in-flight keeps the binding so the retry replays the
        // committed outcome with the SAME key.
        if (cartErr.status === 409 && !backendCode?.startsWith('idempotency')) {
          setCartQuote(null);
          setCartQuoteStatus('idle');
          setQuoteRefreshNonce((n) => n + 1);
          cartIdempotencyKeyRef.current = null;
          cartIdempotencyPayloadRef.current = null;
        }

        if (isPermissionError) {
          if (errorMessage.includes('Not enough permissions')) {
            errorMessage = t('misc.aw_no_permissions');
          }
          toast.error(errorMessage, { style: TOAST_ERROR_STYLE });
          // Codex R12 PR 3092 (P2): НЕ закрываем мастер на 403 — close-эффект очистил бы
          // recovery-refs; реплей после восстановления роли, новый ключ дублировал бы корзину.
        } else {
          toast.error(t('misc.aw_record_creation_error', { message: errorMessage }));
        }
        return; // ❌ НЕ закрываем мастер при других ошибках
      }

      logger.log('✅ Запись создана успешно на backend:', result);

      // Обработка удалённых записей очереди (cart path)
      // REG-FE-085: нормализованная идентичность записи (см. getRemovedQueueEntryIds)
      // вместо сырого Set<string|number> сравнения.
      const removedQueueIds = getRemovedQueueEntryIds(
        Array.from(originalQueueIds),
        wizardData.cart.items
      );

      // Codex R14 PR 3121 (P1): отмены выполняются ДО success-тоста и
      // onComplete — неудача (QueueEntryCancelError) уходит в общий catch
      // ниже: без ложного успеха, без закрытия мастера, с явным
      // сообщением о частичном сохранении.
      if (removedQueueIds.length > 0) {
        logger.log(`🗑️ Найдены удаленные записи очереди (Cart Path): ${removedQueueIds.join(', ')}`);
        await cancelRemovedQueueEntries(Array.from(originalQueueIds), wizardData.cart.items, 'cart-update');
      }

      if (reviewBenefit) {
        const currency = 'currency' in cartQuote ? cartQuote.currency : null;
        const savedCart = getSavedRegistrarBenefitCart(result, currency);
        if (savedCart && Number(patientId) === selectedPatientId) {
          const saved = { cart: savedCart, patientId: selectedPatientId, result };
          pendingBenefitReviewRef.current = saved;
          setBenefitReview(saved);
          return;
        }
        toast.warning(t('misc.aw_benefit_saved_receipt_error'));
        onComplete?.({ ...result, payment_dialog_deferred: true });
        onClose?.();
        return;
      }

      toast.success(editMode ? t('misc.aw_record_updated_bang') : t('misc.aw_record_created_success'));

      onComplete?.(result);
      onClose?.();
    } catch (error: unknown) {
      logger.error('Ошибка завершения мастера:', error);
      toast.error(getErrorMessage(error) || t('misc.aw_error_occurred'));
    } finally {
      setIsProcessing(false);
      submitInFlightRef.current = false; // R11 PR 3097: закрыто на всех путях
    }
  };
  handleCompleteRef.current = handleComplete;

  // Fix-refactor: маппинг отделения вынесен в wizardUtils (чистая функция);
  // обёртка сохраняет существующие вызовы.
  const getDepartmentByService = (serviceId: string | number) => {
    return getWizardDepartmentForService(serviceId, servicesData);
  };

  const getResourceQueueTagByService = (serviceId: string | number): string | null => {
    const service = servicesData.find((candidate) => candidate.id === serviceId);
    if (!service) return null;
    // PR 3438 review P1-1: серверное решение владеет классификацией —
    // ресурсная услуга (doctor_selection_required=false, напр. K10/ecg)
    // группируется по её resource-тегу; fallback для легаси-ответов без
    // поля — прежняя семантика по сырому requires_doctor.
    const doctorPerformed = typeof service.doctor_selection_required === 'boolean'
      ? service.doctor_selection_required
      : Boolean(service.requires_doctor);
    if (doctorPerformed) return null;
    const queueTag = String(service.queue_tag || '').trim();
    return queueTag || null;
  };

  // ===================== ДЕЙСТВИЯ ДИАЛОГА =====================

  const actions: WizardAction[] = awaitingTodayCard ? [{
    label: t('misc.cancel'),
    onClick: () => onClose?.(),
    variant: 'secondary',
  }] : ([
  addServiceToday ? null : {
    label: t('misc.aw_clear_form'),
    onClick: clearDraft,
    variant: 'secondary',
    icon: <Trash2 size={16} />,
    disabled: isProcessing
  },
  !addServiceToday && currentStep > STEP_PATIENT ? {
    label: t('misc.aw_back'),
    onClick: prevStep,
    variant: 'secondary',
    icon: <ArrowLeft size={16} />,
    disabled: isProcessing
  } : null,
  canStartBenefitReview ? {
    label: t('misc.aw_benefit_create_action'),
    onClick: () => { void handleComplete(true); },
    variant: 'secondary',
    disabled: isProcessing,
  } : null,
  {
    label: currentStep === totalSteps ? t('misc.aw_finish') : t('misc.aw_next'),
    onClick: currentStep === totalSteps ? () => { void handleComplete(); } : nextStep,
    variant: 'primary',
    icon: currentStep === totalSteps ? <Check size={16} /> : <ArrowRight size={16} />,
    disabled: isProcessing,
    loading: isProcessing
  }] as Array<WizardAction | null>).
  filter((a): a is WizardAction => Boolean(a));

  // ===================== ОБРАБОТЧИКИ ОНЛАЙН ОПЛАТЫ УБРАНЫ =====================

  // Обработчик обновления услуг (для хедера). REG-FE-070: успех = результат загрузки.
  const handleReloadServices = async () => {
    setIsReloadingServices(true);
    try {
      const ok = await loadServices();
      toast[ok ? 'success' : 'error'](t(ok ? 'misc.aw_services_list_updated' : 'misc.aw_services_list_update_failed'));
    } finally {
      setIsReloadingServices(false);
    }
  };

  const wizardHeaderShellStyle = {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    width: '100%',
    gap: 'var(--mac-spacing-4)',
    padding: '10px 20px 12px',
    borderBottom: '1px solid var(--mac-border)',
    background: 'var(--mac-bg-primary)'
  };

  const wizardHeaderTitleStyle = {
    fontSize: 'var(--mac-font-size-xl)',
    fontWeight: 'var(--mac-font-weight-semibold)',
    color: 'var(--mac-text-primary)',
    margin: 0,
    letterSpacing: '-0.02em',
    lineHeight: 1.2
  };

  const wizardHeaderSubtitleStyle = {
    margin: '4px 0 0',
    fontSize: 'var(--mac-font-size-sm)',
    color: 'var(--mac-text-secondary)',
    lineHeight: 1.4
  };

  const wizardHeaderIconStyle = {
    width: '36px',
    height: '36px',
    borderRadius: 'var(--mac-radius-lg)',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
    background: 'var(--mac-bg-secondary)',
    color: 'var(--mac-accent)',
    border: '1px solid var(--mac-border)',
    boxShadow: 'var(--mac-shadow-sm)'
  };

  const wizardHeaderCloseStyle = {
    width: '32px',
    height: '32px',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    border: '1px solid var(--mac-border)',
    background: 'var(--mac-bg-secondary)',
    color: 'var(--mac-text-secondary)',
    borderRadius: '999px',
    cursor: 'pointer',
    transition: 'all 0.2s ease',
    boxShadow: 'var(--mac-shadow-sm)',
    flexShrink: 0
  };

  const wizardSegmentButtonBase = {
    minHeight: '34px',
    padding: '7px 14px',
    borderRadius: '999px',
    border: '1px solid var(--mac-border)',
    background: 'var(--mac-bg-secondary)',
    color: 'var(--mac-text-primary)',
    cursor: 'pointer',
    fontSize: 'var(--mac-font-size-sm)',
    fontWeight: 'var(--mac-font-weight-medium)',
    whiteSpace: 'nowrap',
    transition: 'all 0.2s ease',
    display: 'flex',
    alignItems: 'center',
    gap: 'var(--mac-spacing-2)',
    boxShadow: 'var(--mac-shadow-sm)'
  };

  // PR-45 / High-15: editModeBanner extracted to EditModeBanner.jsx component
  const editModeBanner = <EditModeBanner editMode={editMode} initialData={initialData} />;

  const Step1Header =
  <div style={wizardHeaderShellStyle}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--mac-spacing-3)', minWidth: 0 }}>
        <div style={wizardHeaderIconStyle}>
          <Check size={18} />
        </div>
        <div style={{ minWidth: 0 }}>
          {editModeBanner}
          <h3 style={wizardHeaderTitleStyle}>
            {editMode ? t('misc.aw_edit_record_title') : t('misc.aw_register_patient_title')}
          </h3>
          <p style={wizardHeaderSubtitleStyle}>
            {t('misc.aw_step1_subtitle')}
          </p>
        </div>
      </div>

      <button
      type="button"
      onClick={requestClose}
      title={t('misc.aw_close')}
      aria-label={t('misc.aw_close')}
      style={wizardHeaderCloseStyle}
      onMouseEnter={(e: React.MouseEvent<HTMLElement>) => {
        e.currentTarget.style.backgroundColor = 'var(--mac-bg-tertiary)';
        e.currentTarget.style.borderColor = 'var(--mac-border-secondary)';
      }}
      onMouseLeave={(e: React.MouseEvent<HTMLElement>) => {
        e.currentTarget.style.backgroundColor = 'var(--mac-bg-secondary)';
        e.currentTarget.style.borderColor = 'var(--mac-border)';
      }}>
        <X size={18} />
      </button>
    </div>;

  // Улучшенный заголовок для Шага 2
  const Step2Header =
  <div className="wizard-service-header" style={wizardHeaderShellStyle}>
      {/* 1. Поиск (Слева) */}
      <div className="wizard-service-search">
        <Input
        placeholder={t('misc.aw_search_service_placeholder')}
        value={serviceSearchQuery}
        onChange={(e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) => setServiceSearchQuery(e.target.value)}
        icon={Search}
        clearable
        onClear={() => setServiceSearchQuery('')}
        autoFocus
        size="small"
        style={{ height: '38px', fontSize: 'var(--mac-font-size-sm)' }} />

      </div>

      {/* 2. Категории (Центр) */}
      <div className="wizard-service-categories">
        {categories.map((cat) =>
      <button
        key={cat.id}
        type="button"
        aria-pressed={activeServiceCategory === cat.id}
        onClick={() => setActiveServiceCategory(cat.id)}
        style={{
          ...wizardSegmentButtonBase,
          borderColor: activeServiceCategory === cat.id ? 'var(--mac-accent)' : 'var(--mac-border)',
          background: activeServiceCategory === cat.id ?
          'color-mix(in srgb, var(--mac-accent), transparent 90%)' :
          'var(--mac-bg-secondary)',
          color: activeServiceCategory === cat.id ? 'var(--mac-accent)' : 'var(--mac-text-primary)',
          fontWeight: activeServiceCategory === cat.id ? '600' : '500',
          transform: activeServiceCategory === cat.id ? 'translateY(-1px)' : 'translateY(0)',
          boxShadow: activeServiceCategory === cat.id ? '0 6px 14px rgba(59, 130, 246, 0.08)' : 'var(--mac-shadow-sm)'
        }}
        onMouseEnter={(e: React.MouseEvent<HTMLElement>) => {
          if (activeServiceCategory !== cat.id) {
            e.currentTarget.style.background = 'var(--mac-bg-tertiary)';
            e.currentTarget.style.transform = 'translateY(-1px)';
            e.currentTarget.style.boxShadow = 'var(--mac-shadow-sm)';
          }
        }}
        onMouseLeave={(e: React.MouseEvent<HTMLElement>) => {
          if (activeServiceCategory !== cat.id) {
            e.currentTarget.style.background = 'var(--mac-bg-secondary)';
            e.currentTarget.style.transform = 'translateY(0)';
            e.currentTarget.style.boxShadow = 'var(--mac-shadow-sm)';
          }
        }}>

            <span style={{ fontSize: 'var(--mac-font-size-lg)', display: 'inline-flex', alignItems: 'center' }}>
            {cat.icon && <cat.icon size={16} aria-hidden="true" />}
          </span>
            {t(cat.labelKey)}
          </button>
      )}
      </div>

      {/* 3. Действия (Справа) */}
      <div className="wizard-service-actions">
        {/* Кнопка обновления */}
        <button
        type="button"
        onClick={handleReloadServices}
        disabled={isReloadingServices}
        title={t('misc.aw_refresh_services_title')}
        aria-label={t('misc.aw_refresh_services_title')}
        style={{
          width: '34px',
          height: '34px',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          border: '1px solid var(--mac-border)',
          background: 'var(--mac-bg-secondary)',
          color: 'var(--mac-text-secondary)',
          borderRadius: '999px',
          cursor: isReloadingServices ? 'wait' : 'pointer',
          transition: 'all 0.2s',
          boxShadow: 'var(--mac-shadow-sm)'
        }}
        onMouseEnter={(e: React.MouseEvent<HTMLElement>) => {
          if (!isReloadingServices) {
            e.currentTarget.style.backgroundColor = 'var(--mac-bg-secondary)';
            e.currentTarget.style.borderColor = 'var(--mac-accent)';
            e.currentTarget.style.color = 'var(--mac-accent)';
          }
        }}
        onMouseLeave={(e: React.MouseEvent<HTMLElement>) => {
          e.currentTarget.style.backgroundColor = 'var(--mac-bg-secondary)';
          e.currentTarget.style.borderColor = 'var(--mac-border)';
          e.currentTarget.style.color = 'var(--mac-text-secondary)';
        }}>

          <RefreshCw size={16} className={isReloadingServices ? 'spin' : ''} />
        </button>

        {/* Кнопка закрытия */}
        <button
        type="button"
        onClick={requestClose}
        title={t('misc.aw_close')}
        aria-label="Close appointment wizard"
        style={{
          width: '34px',
          height: '34px',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          border: '1px solid var(--mac-border)',
          background: 'var(--mac-bg-secondary)',
          color: 'var(--mac-text-secondary)',
          borderRadius: '999px',
          cursor: 'pointer',
          transition: 'all 0.2s',
          boxShadow: 'var(--mac-shadow-sm)'
        }}
        onMouseEnter={(e: React.MouseEvent<HTMLElement>) => {
          e.currentTarget.style.backgroundColor = 'var(--mac-bg-tertiary)';
          e.currentTarget.style.borderColor = 'var(--mac-border-secondary)';
          e.currentTarget.style.color = 'var(--mac-text-primary)';
        }}
        onMouseLeave={(e: React.MouseEvent<HTMLElement>) => {
          e.currentTarget.style.backgroundColor = 'var(--mac-bg-secondary)';
          e.currentTarget.style.borderColor = 'var(--mac-border)';
          e.currentTarget.style.color = 'var(--mac-text-secondary)';
        }}>

          <X size={18} />
        </button>
      </div>
    </div>;

  // Проверка прав доступа перед рендерингом
  if (!hasRegistrarAccess) {
    return (
      <ModernDialog
        isOpen={isOpen}
        onClose={onClose}
        title={t('misc.aw_access_denied_title')}
        maxWidth="40rem">

        <div style={{
          padding: 'var(--mac-spacing-6)',
          textAlign: 'center'
        }}>
          <AlertCircle
            size={48}
            style={{
              color: 'var(--mac-danger)',
              marginBottom: 'var(--mac-spacing-4)'
            }} />

          <h3 style={{
            fontSize: 'var(--mac-font-size-lg)',
            fontWeight: 'var(--mac-font-weight-semibold)',
            marginBottom: 'var(--mac-spacing-3)',
            color: 'var(--mac-text-primary)'
          }}>
            {t('misc.aw_insufficient_rights')}
          </h3>
          <p style={{
            fontSize: 'var(--mac-font-size-md)',
            color: 'var(--mac-text-secondary)',
            marginBottom: 'var(--mac-spacing-4)',
            lineHeight: 1.6
          }}>
            {t('misc.aw_insufficient_rights_description')}
          </p>
          <Button
            onClick={onClose}
            variant="primary"
            style={{ marginTop: 'var(--mac-spacing-4)' }}>

            {t('misc.aw_close')}
          </Button>
        </div>
      </ModernDialog>);

  }

  if (isOpen && benefitReview) {
    return (
      <RegistrarBenefitReview
        key={benefitReview.cart.invoiceId}
        cart={benefitReview.cart}
        patientId={benefitReview.patientId}
        onFinish={finishBenefitReview}
      />
    );
  }

  return (
    <>
      <ModernDialog
        isOpen={isOpen}
        onClose={onClose}
        title={awaitingTodayCard ? t('registrarPanel.rp_welcome_find_patient') : undefined}
        customHeader={awaitingTodayCard ? undefined : currentStep === STEP_PATIENT ? Step1Header : Step2Header}
        // REG-FE-075: имя диалога при композитном customHeader задаём явно.
        ariaLabel={addServiceToday
          ? t('misc.acm_add_service_today')
          : editMode ? t('misc.aw_edit_record_title') : t('misc.aw_register_patient_title')}
        actions={actions}
        maxWidth="70rem"
        closeOnBackdrop={false}
        closeOnEscape={awaitingTodayCard}
        showCloseButton={!awaitingTodayCard}
        className="appointment-wizard-v2"
        dialogStyle={{
          backgroundColor: 'var(--mac-bg-primary)'
        }}>

        <div className="wizard-container-v2">
          {/* PR-45 / High-15: StepProgressIndicator extracted to its own component */}
          {!addServiceToday && <StepProgressIndicator currentStep={currentStep} totalSteps={totalSteps} />}

          {/* Контент шагов */}
          <div className="wizard-content-v2">
            {addServiceToday && (
              <p>
                <strong>{t('misc.acm_add_service_today')}</strong>
                {' · '}{awaitingTodayCard
                  ? String(initialData?.patient_fio ?? '')
                  : wizardData.patient.fio || (addServicePatientId ? '#' + addServicePatientId : '')}
              </p>
            )}
            {!addServiceToday && currentStep === STEP_CART && wizardData.patient.id != null && (
              <div
                role="group"
                aria-label={t('misc.aw_selected_patient')}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  flexWrap: 'wrap',
                  gap: 'var(--mac-spacing-2)',
                  padding: 'var(--mac-spacing-2) var(--mac-spacing-3)',
                  marginBottom: 'var(--mac-spacing-3)',
                  borderRadius: 'var(--mac-radius-md)',
                  background: 'var(--mac-bg-secondary)',
                }}
              >
                <span style={{ minWidth: 0, overflowWrap: 'anywhere' }}>
                  {t('misc.aw_selected_patient')}: <strong>{wizardData.patient.fio || '—'}</strong>
                  <span className="wizard-selected-patient-id"> · №{wizardData.patient.id}</span>
                </span>
                <Button
                  variant="outline"
                  size="small"
                  disabled={isProcessing}
                  onClick={() => {
                    setWizardData((prev) => ({
                      ...prev,
                      patient: { id: null, fio: '', phone: '', address: '', birth_date: '', gender: '' },
                    }));
                    setFormattedBirthDate('');
                    setErrors({});
                    setCurrentStep(STEP_PATIENT);
                  }}
                >
                  {t('misc.aw_change_patient')}
                </Button>
              </div>
            )}

            {awaitingTodayCard && (
              <section aria-label={t('registrarPanel.rp_welcome_find_patient')}>
                <Input
                  type="search"
                  aria-label={t('cardio.patient_search_placeholder')}
                  placeholder={t('cardio.patient_search_placeholder')}
                  value={todayCardQuery}
                  onChange={(event) => searchForTodayCard(event.currentTarget.value)}
                />
                {isCurrentTodayCardSearch && patientSearchError && (
                  <div role="alert">
                    <p>{patientSearchError}</p>
                    <Button onClick={() => searchForTodayCard(todayCardQuery)}>{t('misc.aw_search_retry')}</Button>
                  </div>
                )}
                <div aria-busy={isCurrentTodayCardSearch && isSearchingPatients}>
                  {isCurrentTodayCardSearch && showSuggestions && !patientSearchError && patientSuggestions.length === 0 && (
                    <p role="status">{t('cardio.patient_search_empty_title')}</p>
                  )}
                  {isCurrentTodayCardSearch && showSuggestions && patientSuggestions.length > 0 && (
                    <ul>
                      {patientSuggestions.map((record) => (
                        <li key={record.id}>
                          <Button onClick={() => chooseTodayCard(record)}>
                            {record.fio} · {record.birth_date ? convertDateFromISO(record.birth_date) : '—'}
                            {' · '}{record.phone ? formatUzbekPhoneDisplay(record.phone) : '—'} · #{record.id}
                          </Button>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              </section>
            )}
            {!addServiceToday && currentStep === STEP_PATIENT &&
            <PatientStepV2
              data={wizardData.patient}
              errors={errors}
              suggestions={patientSuggestions}
              showSuggestions={showSuggestions}
              isSearching={isSearchingPatients}
              searchError={patientSearchError}
              onRetrySearch={() => {
                const query = wizardData.patient.fio;
                if (query && query.trim().length >= 2) {
                  void searchPatients(query);
                }
              }}
              onSearch={handlePatientSearch}
              onSelectPatient={selectPatient}
              onUpdate={(field: string, value: unknown) =>
              setWizardData((prev) => ({
                ...prev,
                patient: { ...prev.patient, [field]: value }
              }))
              }
              onPhoneChange={handlePhoneChange}
              onBirthDateChange={handleBirthDateChange}
              formattedBirthDate={formattedBirthDate}
              fioRef={fioRef}
              phoneRef={phoneRef}
              cart={wizardData.cart}
              onUpdateCart={(field: string, value: unknown) =>
              setWizardData((prev) => ({
                ...prev,
                cart: { ...prev.cart, [field]: value }
              }))
              }
              phoneError={phoneError} />
            }

            {!awaitingTodayCard && currentStep === STEP_CART &&
            <CartStepV2
              cart={wizardData.cart}
              services={filteredServices}
              doctorsData={doctorsData}
              doctorsRequestStatus={doctorsRequestStatus}
              showAllServices={showAllServices}
              onToggleAllServices={() => setShowAllServices(!showAllServices)}
              onAddToCart={addToCart}
              onRemoveFromCart={removeFromCart}
              onUpdateItem={updateCartItem}
              onUpdateCart={(field: string, value: unknown) =>
              setWizardData((prev) => ({
                ...prev,
                cart: { ...prev.cart, [field]: value }
              }))
              }
              calculateTotal={calculateTotal}
              servicesData={servicesData}
              errors={errors}
              onReloadServices={loadServices}
              getServiceName={getServiceName} // ✅ SSOT: Передаем функцию для получения названий услуг
              editMode={editMode}
              lockedDoctorId={qrLockedDoctorId}
              activeCategory={activeServiceCategory}
              setActiveCategory={setActiveServiceCategory}
              searchQuery={serviceSearchQuery}
              setSearchQuery={setServiceSearchQuery}
              isReloading={isReloadingServices}
              repeatEligibilityByItemId={repeatEligibilityByItemId}
              isRepeatEligibilityLoading={isRepeatEligibilityLoading}
              onApplyRepeatSuggestion={applyRepeatSuggestion}
              repeatSuggestionSummary={repeatSuggestionSummary}
              cartQuoteStatus={cartQuoteStatus}
              cartQuoteTotal={cartQuote ? Number(cartQuote.total_amount) : null}
              cartQuoteMessage={cartQuoteError} />

            }

          </div>
        </div>
      </ModernDialog>

      {/* UX Audit Registrar #2: ConfirmDialog (useConfirm hook). */}
      {confirmDialog}

      {/* Диалоги онлайн оплаты удалены из UI */}
    </>);

};

export default AppointmentWizardV2;

// UX Audit Stage 3 (Wizard issue 5.2):
// PatientStepV2 и CartStepV2 вынесены в отдельные файлы.
export { PatientStepV2, CartStepV2 };
