/**
 * Registrar Panel — navigation / URL-state hook.
 *
 * PR-UI-13-5: extracted verbatim from RegistrarPanel.tsx — the URL-driven
 * state and entry-point effects:
 * - activeTab synced with ?dept= (R-02 fix: F5 keeps the department)
 * - currentView derived from the canonical path (Phase 3)
 * - legacy ?view=welcome|queue redirect to canonical paths (Phase 2,
 *   replace-only, preserves all other query params)
 * - searchQuery (?q) / statusFilter (?status) / patientIdFromUrl (?patientId)
 * - patient-from-URL auto-search effect (UX Audit Registrar #1: getPatient
 *   via the centralized api client)
 * - wizard launch triggers: `openAppointmentWizard` header event (P-008),
 *   ?action=new deep link, Ctrl+N keyboard shortcut (UX Audit Registrar #17)
 *
 * @param deps.showWizard          wizard open flag (action=new guard)
 * @param deps.setShowWizard       wizard flag setter (launch triggers)
 * @param deps.setWizardEditMode   wizard edit-mode setter (Ctrl+N reset)
 * @param deps.setWizardInitialData wizard data setter (Ctrl+N reset)
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { getViewFromPath } from './registrarNavigation';
import { getPatient } from '../../api/patients';
import logger from '../../utils/logger';

const doctorIdFromParams = (params: URLSearchParams, queue = false): number | null => {
  // Older queue links can have a stale worklist id alongside the current queue choice.
  const raw = queue && params.has('doctor') ? params.get('doctor') : params.get('doctor_id');
  if (!raw || !/^[1-9]\d*$/.test(raw)) return null;
  const id = Number(raw);
  return Number.isSafeInteger(id) ? id : null;
};

export const useRegistrarNavigation = ({
  showWizard,
  setShowWizard,
  setWizardEditMode,
  setWizardInitialData,
}: {
  showWizard: boolean;
  setShowWizard: (open: boolean) => void;
  setWizardEditMode: (editMode: boolean) => void;
  setWizardInitialData: (data: Record<string, unknown> | null) => void;
}) => {
  const [searchParams, setSearchParams] = useSearchParams();
  const location = useLocation();
  const navigate = useNavigate();
  const isQueue = getViewFromPath(location.pathname) === 'queue';

  // R-02 fix: activeTab синхронизирован с URL (?dept=...).
  // Раньше был useState(null) — F5 сбрасывал выбранное отделение.
  const [activeTab, setActiveTabRaw] = useState(() => doctorIdFromParams(searchParams, isQueue) ? null : searchParams.get('dept') || null);
  const [activeDoctorId, setActiveDoctorIdRaw] = useState(() => doctorIdFromParams(searchParams, isQueue));
  const [patientPrefillError, setPatientPrefillError] = useState(false);
  const [patientPrefillAttempt, setPatientPrefillAttempt] = useState(0);
  // RQ-20 (срез RQ-20.a): браузерные back/forward (и любой внешний переход,
  // меняющий ?dept=, пока панель смонтирована) обязаны возвращать UI к вкладке
  // из URL. useState-инициализатор выполняется только при маунте, поэтому без
  // этой синхронизации Back менял ?dept= в адресной строке, а панель
  // продолжала показывать новую вкладку.
  useEffect(() => {
    const doctorId = doctorIdFromParams(searchParams, isQueue);
    setActiveDoctorIdRaw(doctorId);
    setActiveTabRaw(doctorId ? null : searchParams.get('dept') || null);
  }, [searchParams, isQueue]);
  // A shared link can carry both historical ?dept= and the new doctor_id.
  // Doctor selection wins; discard malformed ids without adding history.
  useEffect(() => {
    if (location.pathname !== '/registrar') return;
    if (!searchParams.has('doctor_id')) return;
    const doctorId = doctorIdFromParams(searchParams);
    if (doctorId && !searchParams.has('dept')) return;
    const params = new URLSearchParams(searchParams);
    params.delete(doctorId ? 'dept' : 'doctor_id');
    setSearchParams(params, { replace: true });
  }, [location.pathname, searchParams, setSearchParams]);
  const setActiveTab = useCallback((tab: string | null) => {
    setActiveTabRaw(tab);
    setActiveDoctorIdRaw(null);
    // R-02: пишем в URL для shareable links + back button.
    // RQ-20 (срез RQ-20.a): (1) источник параметров — router searchParams,
    // а не window.location.search: под MemoryRouter/basename location.search
    // расходится с состоянием роутера, и смена вкладки молча стирала
    // ?q=/?status=; (2) push вместо replace — история браузера обходит
    // выбранные вкладки (back/forward соответствуют выбранной вкладке).
    const params = new URLSearchParams(searchParams);
    params.delete('doctor_id');
    params.delete('doctor');
    if (tab) {
      params.set('dept', tab);
    } else {
      params.delete('dept');
    }
    setSearchParams(params);
  }, [searchParams, setSearchParams]);
  const setActiveDoctorId = useCallback((doctorId: number | null) => {
    setActiveDoctorIdRaw(doctorId);
    setActiveTabRaw(null);
    const params = new URLSearchParams(searchParams);
    params.delete('dept');
    params.delete('doctor');
    if (doctorId != null) params.set('doctor_id', String(doctorId));
    else params.delete('doctor_id');
    setSearchParams(params);
  }, [searchParams, setSearchParams]);

  // RQ-20.b (дочерний срез): явный сброс активного статус-фильтра (?status=).
  // Бейдж фильтра был видим на worklist, но сбрасывался только через
  // Welcome-карточку или правку URL (план §RQ-20 «действующие фильтры видны
  // и сбрасываются явно»). Push — Back восстанавливает фильтр (контракт
  // RQ-20.a); остальные параметры и выбранная вкладка сохраняются.
  const clearStatusFilter = useCallback(() => {
    const params = new URLSearchParams(searchParams);
    params.delete('status');
    setSearchParams(params);
  }, [searchParams, setSearchParams]);

  const currentView = useMemo(() => {
    // Phase 3: rely solely on canonical path-derived view.
    // Legacy ?view= and ?tab= params are auto-redirected to canonical paths
    // by the Phase 2 redirect useEffect below, so they never need to be
    // parsed here. The redirect preserves all other query params.
    return getViewFromPath(location.pathname);
  }, [location.pathname]);

  // ✅ Phase 2: redirect legacy ?view=welcome|queue to canonical paths
  // /registrar?view=welcome → /registrar/welcome
  // /registrar?view=queue   → /registrar/queue
  // Preserves all other query params (q, status, date, patientId, dept).
  // The redirect is replace-only (no history pollution) and runs once per
  // legacy-view occurrence.
  useEffect(() => {
    const legacyView = searchParams.get('view');
    if (legacyView !== 'welcome' && legacyView !== 'queue') return;
    // Only redirect when on the bare /registrar path (not already on a sub-path)
    if (location.pathname !== '/registrar') return;

    const params = new URLSearchParams(searchParams);
    params.delete('view');
    params.delete('tab');
    const qs = params.toString();
    const target = qs ? `/registrar/${legacyView}?${qs}` : `/registrar/${legacyView}`;
    navigate(target, { replace: true });
  }, [searchParams, location.pathname, navigate]);

  const searchQuery = useMemo(() => (searchParams.get('q') || '').toLowerCase(), [searchParams]);
  const statusFilter = useMemo(() => searchParams.get('status'), [searchParams]);

  // ✅ Получаем patientId из URL без частичного parseInt вроде "12x" → 12.
  const patientIdFromUrl = useMemo(() => {
    const ids = searchParams.getAll('patientId');
    if (ids.length !== 1) return null;
    const raw = ids[0];
    if (!raw || !/^[1-9]\d*$/.test(raw)) return null;
    const id = Number(raw);
    return Number.isSafeInteger(id) ? id : null;
  }, [searchParams]);
  const isNewAppointmentPatientHandoff = searchParams.get('action') === 'new' && searchParams.has('patientId');
  // undefined is free text. A present but invalid patient link must return no rows.
  const patientFilter = searchParams.has('patientId') && !isNewAppointmentPatientHandoff
    ? patientIdFromUrl : undefined;
  const patientQueryApplied = patientFilter != null && searchQuery === String(patientFilter);

  const retryPatientPrefill = useCallback(() => {
    setPatientPrefillError(false);
    setPatientPrefillAttempt((attempt) => attempt + 1);
  }, []);

  // Remove legacy patientName query parameters at once; patient FIO must not
  // stay in the browser URL or history when upgrading old links.
  useEffect(() => {
    if (!searchParams.has('patientName')) return;
    const next = new URLSearchParams(searchParams);
    next.delete('patientName');
    setSearchParams(next, { replace: true });
  }, [searchParams, setSearchParams]);

  // Existing-patient handoff carries the record ID into the wizard. Ordinary
  // visit links keep their patient-ID filter, without putting FIO in the URL.
  useEffect(() => {
    let cancelled = false;
    const loadPatientFromUrl = async () => {
      if (!patientIdFromUrl) {
        setPatientPrefillError(isNewAppointmentPatientHandoff || patientFilter === null);
        return;
      }
      const isNewAppointment = isNewAppointmentPatientHandoff;
      setPatientPrefillError(false);
      if (patientQueryApplied) return;

      try {
        const patientData = await getPatient(patientIdFromUrl);
        if (cancelled) return;
        if (String(patientData.id) !== String(patientIdFromUrl)) throw new Error('Unexpected patient record');
        if (isNewAppointment) {
          const patientName = [patientData.last_name, patientData.first_name, patientData.middle_name]
            .filter((part) => typeof part === 'string' && part.trim())
            .join(' ');
          const phone = patientData.phone || '';
          const address = patientData.address || '';
          setWizardEditMode(false);
          setWizardInitialData({
            patient_id: patientData.id,
            patient_fio: patientName || patientData.full_name || patientData.name || '',
            patient_phone: phone,
            patient_birth_date: patientData.birth_date || patientData.birthDate || '',
            patient_sex: patientData.sex || patientData.gender || '',
            patient_address: address,
            patient: {
              id: patientData.id,
              fio: patientName || patientData.full_name || patientData.name || '',
              phone,
              address,
              sex: patientData.sex || patientData.gender || '',
            },
          });
          setShowWizard(true);
          setSearchParams((prev) => {
            const next = new URLSearchParams(prev);
            next.delete('patientId');
            next.delete('patientName');
            next.delete('action');
            return next;
          }, { replace: true });
        } else {
          setSearchParams((prev) => {
            const next = new URLSearchParams(prev);
            next.set('q', String(patientData.id));
            next.delete('patientName');
            return next;
          }, { replace: true });
        }
        logger.info('[Registrar] Patient link resolved by record ID');
      } catch {
        if (cancelled) return;
        setPatientPrefillError(true);
      }
    };

    void loadPatientFromUrl();
    return () => {
      cancelled = true;
    };
  }, [patientIdFromUrl, patientFilter, patientQueryApplied, isNewAppointmentPatientHandoff, patientPrefillAttempt,
    setSearchParams, setShowWizard, setWizardEditMode, setWizardInitialData]);

  // ── Wizard launch triggers (entry points) ─────────────────────────────────
  // Обработчик события из хедера для открытия мастера записи
  useEffect(() => {
    const handleOpenWizard = () => {
      if (showWizard || isNewAppointmentPatientHandoff) return;
      setWizardEditMode(false);
      setWizardInitialData(null);
      setShowWizard(true);
    };

    window.addEventListener('openAppointmentWizard', handleOpenWizard);
    return () => {
      window.removeEventListener('openAppointmentWizard', handleOpenWizard);
    };
  }, [isNewAppointmentPatientHandoff, showWizard, setShowWizard, setWizardEditMode, setWizardInitialData]);

  // P-008 companion: when the user clicks "Новая запись" from another page,
  // HeaderNew navigates to /registrar?action=new. Detect that query param on
  // mount / route change and auto-open the wizard, then clear the param so
  // a refresh does not re-trigger it.
  useEffect(() => {
    const action = searchParams.get('action');
    if (action === 'new' && !showWizard) {
      // Wait for a selected patient to load; opening the blank form first
      // creates the duplicate-search flow this handoff is meant to remove.
      if (isNewAppointmentPatientHandoff) return;
      setWizardEditMode(false);
      setWizardInitialData(null);
      setShowWizard(true);
      // Clean the URL so a refresh or back-navigation does not re-open the wizard
      const next = new URLSearchParams(searchParams);
      next.delete('action');
      setSearchParams(next, { replace: true });
    }
  }, [searchParams, setSearchParams, showWizard, setShowWizard, isNewAppointmentPatientHandoff, setWizardEditMode, setWizardInitialData]);

  // UX Audit Registrar #17: Keyboard shortcuts для продуктивности регистратора.
  // Ctrl+N — новая запись (открыть wizard)
  // Esc — закрыть wizard/dialogs (если открыт)
  // Не срабатывает когда фокус в input/textarea (чтобы не мешать вводу).
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      // Ctrl+N — новая запись
      if ((event.ctrlKey || event.metaKey) && event.key === 'n') {
        // Не срабатываем в input/textarea/select
        const tag = (event.target as HTMLElement | null)?.tagName?.toLowerCase();
        if (tag === 'input' || tag === 'textarea' || tag === 'select') return;
        event.preventDefault();
        if (!showWizard) {
          setWizardEditMode(false);
          setWizardInitialData(null);
          setShowWizard(true);
        }
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [showWizard, setShowWizard, setWizardEditMode, setWizardInitialData]);

  return {
    searchParams,
    setSearchParams,
    navigate,
    activeTab,
    setActiveTab,
    activeDoctorId,
    setActiveDoctorId,
    clearStatusFilter,
    currentView,
    searchQuery,
    statusFilter,
    patientIdFromUrl,
    patientFilter: patientPrefillError && patientFilter !== undefined ? null : patientFilter,
    patientPrefillError,
    retryPatientPrefill,
  };
};

export default useRegistrarNavigation;
