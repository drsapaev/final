import { useState, useEffect, useCallback, useRef } from 'react';
import './dentistry.css';
import { useLocation } from 'react-router-dom';
// P-009 fix: shared doctor panel state hook
import { useDoctorPanelState } from '../hooks/useDoctorPanelState';
import auth from '../stores/auth';
// apiClient/tokenManager/queueService/printPanelTicket consumers moved to
// ./dentist/useDentistActions in PR-UI-15-5.
import DentalDashboardTab, { type DentalDashboardAppointment } from '../components/dental/DentalDashboardTab';
import DentalPatientsTab from '../components/dental/DentalPatientsTab';
import QueueIntegration from '../components/QueueIntegration';

import '../styles/animations.css';
// printPanelTicket consumer moved to ./dentist/useDentistActions (PR-UI-15-5).
import notify from '../services/notify';
// STRAT#34: useTranslation adapter for confirm/notify i18n.
import { useTranslation } from '../i18n/useTranslation';
import { useConfirm } from '../components/common/ConfirmDialog';
import { useSessionTimeoutWarning } from '../hooks/useSessionTimeoutWarning';
import { useDentalHotkeys } from '../hooks/useDentalHotkeys';
import logger from '../utils/logger';
// tokenManager consumer moved to ./dentist/useDentistActions (PR-UI-15-5).
import { useVisitLifecycle } from '../hooks/useVisitLifecycle';
// getErrorMessage consumers moved to ./dentist/useDentistActions (PR-UI-15-5).

// PR-UI-15-3: module-level contracts infra (types, status constants, caches +
// BS-42 invalidation, queue-id resolution, patient derivation, localStorage
// bootstrap) extracted verbatim to ./dentist/dentistContracts.
import {
  invalidateDentistPanelCaches,
  type DoctorPanelState,
} from './dentist/dentistContracts';
// PR-UI-15-3: worklist data lifecycle (queues/today fetch + DTO mapping +
// services + patients + queueUpdated listener) extracted verbatim to
// ./dentist/useDentistWorklistData.
import { useDentistWorklistData } from './dentist/useDentistWorklistData';
// PR-UI-15-4: dialog view-state + EMR v2 visit-protocol lifecycle extracted
// verbatim to ./dentist/useDentistDialogs + ./dentist/useDentistVisitProtocols.
import { useDentistDialogs } from './dentist/useDentistDialogs';
import { useDentistUrlPatient } from './dentist/useDentistUrlPatient';
import { useDentistVisitProtocols } from './dentist/useDentistVisitProtocols';
// PR-UI-15-5: business-action handlers (appointment table actions, patient
// routing, C-3 critical ICD-10 gate + handleCompleteVisit, dialog-opening
// handlers, protocol-template drafting) extracted verbatim to
// ./dentist/useDentistActions.
import { useDentistActions } from './dentist/useDentistActions';
// PR-UI-15-6: views + dialogs layer (verbatim JSX extraction) and the local
// ErrorBoundary around tab content (PR-UI-15 plan item 5; registrar 13-4 /
// cashier 14-5 / doctor 15-2 precedent).
import ErrorBoundary from '../components/common/ErrorBoundary';
import DentistVisitsView from './dentist/views/DentistVisitsView';
import DentistDialogsLayer from './dentist/views/DentistDialogsLayer';
import PhotoArchive from '../components/dental/PhotoArchive';
import { DENTIST_VALID_TABS, DENTIST_TAB_ALIASES } from './dentist/dentistTabs';

/**
 * Объединенная стоматологическая панель с полным функционалом
 * Включает:
 * - Схемы зубов и планирование лечения
 * - AI помощник
 * - Управление пациентами
 * - Интеграция с очередями
 * - Современный UI
 */
const DentistPanelUnified = () => {
  const location = useLocation();
  // P-009: navigate removed — useDoctorPanelState handles tab URL sync
  const [authState, setAuthState] = useState(auth.getState());

  useEffect(() => {
    const unsubscribe = auth.subscribe(setAuthState);
    return unsubscribe;
  }, []);

  const user = authState.profile;

  // P-009 fix: use shared useDoctorPanelState hook for tab/URL/patient state.
  const {
    activeTab,
    handleTabChange,
    patientIdFromUrl,
    visitIdFromUrl,
    selectedPatient,
    setSelectedPatient,
  } = useDoctorPanelState({
    // Keep only workflows backed by safe, working persistence.
    defaultTab: 'queue',
    visitDeepLinkTab: 'visit',
    patientDeepLinkTab: 'patients',
    validTabs: DENTIST_VALID_TABS,
    tabAliases: DENTIST_TAB_ALIASES,
  }) as DoctorPanelState;

  // STRAT#34: useTranslation adapter for confirm/notify i18n.
  // PR-UI-15-3: moved above the worklist hook — the hook needs tI18n for the
  // DTO labels (hook order stays consistent across renders).
  const { t: rawTI18n } = useTranslation();
  // The worklist loader is an effect dependency, so keep its translation
  // callback stable while reading the latest locale after a language change.
  const translationRef = useRef(rawTI18n);
  translationRef.current = rawTI18n;
  const tI18n = useCallback(
    (key: string, params?: Record<string, unknown>) => translationRef.current(key, params),
    [],
  );

  const [loading, setLoading] = useState(true);
  // P-009: selectedPatient / setSelectedPatient now come from useDoctorPanelState
  // PR-UI-15-4: savedVisitProtocols + protocol loaders/persist/reopen moved
  // verbatim to ./dentist/useDentistVisitProtocols (EMR v2 lifecycle).

  // PR-UI-15-3: worklist state (patients + appointments table + services +
  // refs) + the queues/today data lifecycle moved verbatim to
  // ./dentist/useDentistWorklistData.
  const {
    patients,
    appointmentsTableData,
    appointmentsTableDataRef,
    loadDentistryAppointments,
    ensureCanonicalVisitId,
    loadData,
  } = useDentistWorklistData({ tI18n, activeTab });
  // PR-UI-15-6: appointmentsLoading / services no longer destructured —
  // their only consumer was the unreachable appointments render (see below).
  // PR-UI-15-6: searchQuery/filterStatus state removed — dead since the
  // Phase 4 sidebar reduction (the only consumer, filteredPatients, fed
  // no reachable render; see dead-render cleanup below).
  // PR-UI-15-4: dialog/tooth/price/schedule view-state slice moved verbatim
  // to ./dentist/useDentistDialogs (plain useState — no cross-field reset
  // shapes, unlike the registrar/cashier dialog state machines).
  const {
    showDentalChart, setShowDentalChart,
    showTreatmentPlanner, setShowTreatmentPlanner,
    showPatientCard, setShowPatientCard,
    showDiagnosisForm, setShowDiagnosisForm,
    setShowVisitProtocol,
    showPhotoArchive, setShowPhotoArchive,
    showProtocolTemplates, setShowProtocolTemplates,
    showReports, setShowReports,
    dentalChartData, setDentalChartData,
    showPriceManager, setShowPriceManager,
    selectedServiceForPrice, setSelectedServiceForPrice,
    selectedTooth, setSelectedTooth,
    toothModalOpen, setToothModalOpen,
    setProtocolTemplateDraft,
    scheduleNextModal, setScheduleNextModal,
  } = useDentistDialogs();

  // P-022 (workflow audit): wire useVisitLifecycle so the in-memory cache
  // is invalidated when the doctor switches between visits or patients.
  // Mirrors the CardiologistPanelUnified wiring (commit 5ee3de3).
  //
  // When currentVisitId / currentPatientId change, the hook:
  //   1. aborts all in-flight requests via AbortController
  //   2. calls cacheService.invalidateByVisit(prevVisitId)
  //   3. calls cacheService.invalidateByPatient(prevPatientId)
  //   4. invokes our onCleanup callback (resets local visit-protocol state)
  //
  // This prevents PHI leaks between patients on rapid visit switches.
  // Non-breaking: existing persistVisitProtocol, handleCompleteVisit, and
  // queue handlers are untouched.
  const lifecycleVisitId = selectedPatient?.visit_id || visitIdFromUrl || null;
  const lifecyclePatientId =
    selectedPatient?.patient?.id ||
    selectedPatient?.patient_id ||
    selectedPatient?.id ||
    patientIdFromUrl ||
    null;
  useVisitLifecycle(
    lifecycleVisitId as unknown as string | number,
    lifecyclePatientId as unknown as string | number,
    {
    invalidateCacheOnChange: true,
    onCleanup: () => {
      // Reset local protocol state so stale data does not bleed into the
      // next visit's view. persistVisitProtocol will be re-invoked by the
      // existing useEffect when selectedPatient changes.
      setShowVisitProtocol(false);
      setProtocolTemplateDraft(null);
      // audit/phase-1, BS-42: also clear the 7 module-level mutable caches
      // so the next patient's appointments / services / visit-protocols are
      // refetched from the backend instead of being served stale from the
      // previous patient's session. Without this, on a shared workstation
      // the previous patient's PHI could be displayed to the next clinician.
      invalidateDentistPanelCaches();
    },
  },
  );

  // DENTCACHE-FE-001 (audit 3892): useVisitLifecycle's unmount effect clears
  // only the cacheService layer — the dentist module-level caches would keep
  // the previous session's data (and an in-flight worklist response could
  // still repopulate them after logout/navigation without a reload).
  // Revoking their ownership on unmount closes that hole for the next mount
  // (e.g. another principal logging in without a full page reload).
  useEffect(() => () => {
    invalidateDentistPanelCaches();
  }, []);

  // PR-UI-15-4: EMR v2 visit-protocol lifecycle (saved protocols + loaders +
  // persist + reopen + hydrate) — verbatim port; deps-object wiring keeps the
  // original setSelectedPatient / setShowVisitProtocol semantics.
  // Codex P2, PR 2930: вызов размещён ПОСЛЕ useVisitLifecycle — как в
  // исходной панели (effect-ordering: сначала инвалидация кэшей BS-42,
  // затем hydrate-эффект; иначе протоколы могли бы читаться из устаревшего
  // кэша при быстром переключении пациентов).
  // Saved-protocol browsing and the old protocol modal were removed from the
  // visit flow. Keep the loader for legacy protocol hydration and cache
  // invalidation until that compatibility path is retired separately.
  const {
    loadDentistVisitProtocolByVisitId,
    savedVisitProtocols,
  } = useDentistVisitProtocols({
    tI18n,
    selectedPatient,
    setSelectedPatient,
    setShowVisitProtocol,
  });

  // RETRO-3986-01 (post-merge review 4000): the dialogs-layer ToothModal
  // performs a REAL /v2/emr POST (ToothModal.handleSave), so both signed
  // and amended records must open it inspection-only. The panel's visit-protocol
  // lifecycle already carries the EMR status per visit (`emr_status`), so
  // the lock is derived from that record instead of offering a permanently
  // writable modal. Server-side EMRSignedError remains the backstop.
  const selectedVisitRecordLocked = ['signed', 'amended'].includes(
    String(
      (savedVisitProtocols as Record<string, unknown>[]).find(
        (record) =>
          String(record?.visit_id ?? '') ===
          String((selectedPatient as { visit_id?: unknown } | null)?.visit_id ?? ''),
      )?.emr_status ?? '',
    )
      .trim()
      .toLowerCase(),
  );
  useEffect(() => {
    appointmentsTableDataRef.current = appointmentsTableData;
  }, [appointmentsTableData, appointmentsTableDataRef]);

  // PR-UI-15-4: loadDentistVisitProtocolsForPatient +
  // loadDentistVisitProtocolByVisitId moved verbatim to
  // ./dentist/useDentistVisitProtocols.

  // Формы данных


  // Refs

  // PR-UI-15-6: useTheme moved into views/DentistDialogsLayer (its only
  // consumer — the ScheduleNextModal theme prop — lives there now).

  // C-1 (UX audit): confirm hook for visit completion
  const [confirmRaw, confirmDialog] = useConfirm();
  const confirm = confirmRaw;

  // PR-UI-15-5: business-action handler slice (verbatim extraction).
  // Deps-object composition follows the useRegistrarRowActions /
  // useCashierActions precedent — the panel stays the composition point.
  // PR-UI-15-6: handleDiagnosis / handleProtocolTemplates / handleReports /
  // handleTreatmentPlanner / handleAppointmentRowClick /
  // handleAppointmentActionClick are no longer destructured here — their only
  // panel callers were the unreachable Phase-4-reduced renders removed below
  // (the handlers stay available on the hook API).
  const {
    patientSelectionEpoch,
    clearPatientSelection,
    handlePatientSelect,
    handleStartQueueVisit,
    handleCompleteVisit,
    handleProtocolTemplateSelect,
  } = useDentistActions({
    navigationKey: JSON.stringify([location.key, user?.id, user?.doctor_id]),
    locationSearch: location.search,
    tI18n,
    confirm,
    setLoading,
    selectedPatient,
    setSelectedPatient,
    // These actions select a new patient or complete the current visit.
    // Never carry a previous link over to that manual selection.
    handleTabChange: (tab, onAccepted) => handleTabChange(tab, onAccepted, { clearPatientLink: true }),
    ensureCanonicalVisitId,
    loadDentistryAppointments,
    loadDentistVisitProtocolByVisitId,
    setShowDiagnosisForm,
    setShowVisitProtocol,
    setShowPhotoArchive,
    setShowProtocolTemplates,
    setShowReports,
    setShowDentalChart,
    setShowTreatmentPlanner,
    setDentalChartData,
    setProtocolTemplateDraft,
  });
  // C-2 (UX audit): session timeout warning
  const [sessionWarning, setSessionWarning] = useState<{ active: boolean } | null>(null);

  useSessionTimeoutWarning({
    onWarning: () => setSessionWarning({ active: true }),
    onExpired: () => {
      setSessionWarning(null);
      notify.error(tI18n('dental.session_expired'));
      if (typeof window !== 'undefined') {
        window.location.href = '/login';
      }
    },
  });

  // Deferred #2: keyboard shortcuts for tab switching, refresh, clear selection.
  useDentalHotkeys({
    handleTabChange,
    refreshData: () => loadDentistryAppointments(true),
    clearSelection: () => handleTabChange(activeTab, clearPatientSelection, { clearPatientLink: true }),
  });

  // PR-UI-15-3: loadServices / loadDentistryAppointments / getAllPatientServicesCb
  // / queueUpdated-listener / ensureCanonicalVisitId moved verbatim to
  // ./dentist/useDentistWorklistData.

  // PR-UI-15-5: resolvePatientId / resolvePatientName + appointment-table
  // handlers (handleAppointmentRowClick / handleAppointmentActionClick)
  // moved verbatim to ./dentist/useDentistActions.

  // PR-UI-15-3: authHeader (dead, definition-only) + loadPatients +
  // loadTreatmentPlans / loadProsthetics no-op stubs (dead, PR-43/Medium-24
  // endpoints pending backend) dropped; loadData moved verbatim to
  // ./dentist/useDentistWorklistData. The panel keeps only the loading gate
  // around the hook's loadData (verbatim setLoading semantics).
  useEffect(() => {
    const runLoad = async () => {
      setLoading(true);
      try {
        await loadData();
      } catch (error: unknown) {
        logger.error('Ошибка загрузки данных:', error);
      } finally {
        setLoading(false);
      }
    };
    runLoad();
  }, [loadData]);

  // PR-UI-15-6: the ?patientId/?visitId URL deep-link hydration moved
  // verbatim to ./dentist/useDentistUrlPatient (deps array preserved).
  useDentistUrlPatient({
    patientSelectionEpoch,
    locationSearch: location.search,
    patientIdFromUrl,
    visitIdFromUrl,
    selectedPatient,
    appointmentsTableData,
    loadDentistryAppointments,
    setSelectedPatient,
    handleTabChange,
    tI18n,
  });

  // PR-UI-15-5: handlePatientSelect moved verbatim to ./dentist/useDentistActions.

  // Сохранение EMR






































  // PR-UI-15-5: C-3 critical ICD-10 gate (CRITICAL_ICD10_CODES +
  // getCriticalDiagnosisWarning) and handleCompleteVisit moved verbatim to
  // ./dentist/useDentistActions (tiered C-1 confirm preserved; see the
  // safety contract union note in the test).

  // PR-UI-15-5: dialog-opening patient handlers (handleDiagnosis /
  // handleVisitProtocol / handlePhotoArchive / handleProtocolTemplates)
  // moved verbatim to ./dentist/useDentistActions.

  // PR-UI-15-5: protocol-template drafting (buildVisitProtocolDraftFromTemplate
  // + handleProtocolTemplateSelect) and handleReports moved verbatim to
  // ./dentist/useDentistActions.

  // PR-UI-15-4: persistVisitProtocol + reopenVisitProtocol moved verbatim
  // to ./dentist/useDentistVisitProtocols (EMR v2 POST + reopen flow).

  // PR-UI-15-5: handleDentalChart + handleTreatmentPlanner moved verbatim
  // to ./dentist/useDentistActions.

  // PR-UI-15-6: filteredPatients / stats / appointmentSummaryItems
  // removed — dead since the Phase 4 sidebar reduction (no reachable
  // render consumed them; eslint unused-var warnings on main).

  // Вкладки
  // Рендер дашборда
  const renderDashboard = () =>
    <DentalDashboardTab
      appointments={appointmentsTableData as unknown as DentalDashboardAppointment[]}
      patients={patients}
      onGoToAppointments={() => handleTabChange('appointments')}
      onGoToPatients={() => handleTabChange('patients')}
    />;
  const renderPatients = () =>
    <DentalPatientsTab
      onSelectPatient={handlePatientSelect as unknown as (patient: Record<string, unknown>) => void}
      onGoToQueue={() => handleTabChange('queue')}
    />;
  // PR-UI-15-6: renderAppointments / renderDiagnoses / renderTemplates /
  // renderReports / renderDentalChart removed — unreachable after the
  // Phase 4 sidebar reduction (activeTab switch has no case for them;
  // eslint unused warnings on main; same rationale as renderExaminations
  // removal in PR-UI-15-3).

  // Рендер осмотров удалён (C-2, UI_AUDIT_PLAN.md): вкладка examinations не входит в
  // 5-tab sidebar (routeRegistry Phase 4: «examinations/diagnoses merged into EMR v2
  // visit screen»), renderExaminations не имел reachable caller.


  // PR-UI-15-6: renderDiagnoses removed — unreachable (no activeTab case;
  // eslint unused warning on main; Phase 4 sidebar reduction).

  const renderVisits = () =>
    <DentistVisitsView
      selectedPatient={selectedPatient}
      loading={loading}
      onCompleteVisit={handleCompleteVisit}
      onGoToPatients={() => handleTabChange('patients')}
      onBackToQueue={() => handleTabChange('queue', clearPatientSelection, { clearPatientLink: true })}
      tI18n={tI18n} />;

  const renderPhotos = () => (
    <PhotoArchive
      key={`${selectedPatient?.patient_id || selectedPatient?.patient?.id || 'none'}:${selectedPatient?.visit_id || 'none'}`}
      patientId={selectedPatient?.patient_id || selectedPatient?.patient?.id}
      visitId={selectedPatient?.visit_id}
      patientName={selectedPatient?.patient_name || selectedPatient?.patient_fio || selectedPatient?.name || ''}
      onGoToPatients={() => handleTabChange('patients')}
      onGoToQueue={() => handleTabChange('queue')}
    />
  );

  // Рендер контента
  const renderContent = () => {
    switch (activeTab) {
      case 'queue':
        return (
          <QueueIntegration
            specialistId={String(user?.doctor_id || '')}
            specialty="dentistry"
            onStartVisit={handleStartQueueVisit} />);


      case 'patients':
        return renderPatients();
      case 'photos':
        return renderPhotos();
      case 'visit':
      case 'visits':
        // Phase 4: 'visit' is the new sidebar tab; 'visits' kept as
        // alias for back-compat with deep links and old saved URLs.
        return renderVisits();
      default:
        return renderDashboard();
    }
  };

  // The visit owns its pending save and completion-only retry. A panel-wide
  // skeleton would unmount the editor before a delayed queue response arrives.
  const showingVisit = (activeTab === 'visit' || activeTab === 'visits') && selectedPatient;
  if (loading && !showingVisit) {
    return (
      <div className="dental-p-8">
        <div className="dental-flex-col dental-gap-24">
          <div className="dental-skeleton-bar"></div>
          <div className="dental-skeleton-grid">
            {[...Array(4)].map((_, i) =>
            <div key={i} className="dental-skeleton-card"></div>
            )}
          </div>
        </div>
      </div>);

  }

  // PR-UI-15-6: selectedPatientId / selectedPatientDisplayName moved into
  // views/DentistDialogsLayer (their only consumers were the modals).

  return (
    <div className="dentist-panel dental-text-primary">
      {/* PR-UI-15 (plan item 5): локальный ErrorBoundary вокруг контента
          вкладок (падение рендера любого таба не уронит всю страницу
          стоматолога; registrar 13-4 / cashier 14-5 / doctor 15-2
          precedent). key={activeTab} сбрасывает boundary при смене вкладки —
          упавший таб не «отравляет» здоровые (Codex P2, PR 2926 precedent). */}
      <ErrorBoundary key={activeTab}>
        {renderContent()}
      </ErrorBoundary>

      {/* Модальные окна + C-1/C-2 диалоги — PR-UI-15-6: verbatim JSX moved
          to views/DentistDialogsLayer (patient card, diagnosis form, EMR v2
          visit protocol, photo archive, protocol templates, lazy reports,
          dental chart + tooth modal, treatment planner, price manager,
          schedule-next, ConfirmDialog slot, SessionWarningModal). */}
      <DentistDialogsLayer
        tI18n={tI18n}
        user={user as Record<string, unknown> | null | undefined}
        selectedPatient={selectedPatient}
        dentalChartData={dentalChartData}
        selectedTooth={selectedTooth}
        selectedServiceForPrice={selectedServiceForPrice}
        scheduleNextModal={scheduleNextModal}
        sessionWarning={sessionWarning}
        confirmDialog={confirmDialog}
        showPatientCard={showPatientCard}
        showDiagnosisForm={showDiagnosisForm}
        showPhotoArchive={showPhotoArchive}
        showProtocolTemplates={showProtocolTemplates}
        showReports={showReports}
        showDentalChart={showDentalChart}
        showTreatmentPlanner={showTreatmentPlanner}
        showPriceManager={showPriceManager}
        toothModalOpen={toothModalOpen}
        setShowPatientCard={setShowPatientCard}
        setShowDiagnosisForm={setShowDiagnosisForm}
        setShowPhotoArchive={setShowPhotoArchive}
        setShowProtocolTemplates={setShowProtocolTemplates}
        setShowReports={setShowReports}
        setShowDentalChart={setShowDentalChart}
        setShowTreatmentPlanner={setShowTreatmentPlanner}
        setShowPriceManager={setShowPriceManager}
        setToothModalOpen={setToothModalOpen}
        setSelectedTooth={setSelectedTooth}
        setDentalChartData={setDentalChartData}
        setSelectedServiceForPrice={setSelectedServiceForPrice}
        setScheduleNextModal={setScheduleNextModal}
        setSessionWarning={setSessionWarning}
        handleProtocolTemplateSelect={handleProtocolTemplateSelect}
        toothModalReadOnly={selectedVisitRecordLocked}
      />
    </div>);



};

export default DentistPanelUnified;
