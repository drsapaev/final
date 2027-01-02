import { useState, useCallback, useRef, useMemo, useEffect } from 'react';
import Tabs from '../components/navigation/Tabs';
import { useBreakpoint } from '../hooks/useEnhancedMediaQuery';
import { useTheme } from '../contexts/ThemeContext';
import '../components/ui/animations.css';
import '../styles/responsive.css';
import '../styles/animations.css';
import '../styles/dark-theme-visibility-fix.css';
import './registrar/registrar.css';
import { useConfirm } from '../components/common/ConfirmDialog';
import { useTranslation } from '../i18n/useTranslation';
import { useRegistrarHotkeys } from './registrar/useRegistrarHotkeys';
import { useRegistrarReschedule } from './registrar/useRegistrarReschedule';
import { useRegistrarData } from './registrar/useRegistrarData';
import { useRegistrarWorklistData, type RegistrarWorklistLoadOutcome } from './registrar/useRegistrarWorklistData';
import {
  computeDepartmentStats,
  computeRegistrarWorklistRows, resolveRegistrarWorklistEmptyScopeKind,
  resolveRegistrarWorklistPresentationFacts,
  type QueueProfileItem,
} from './registrar/registrarWorklistRows';
import { useRegistrarDialogs } from './registrar/useRegistrarDialogs';
import { useRegistrarWizard } from './registrar/useRegistrarWizard';
import { useRegistrarToolbar } from './registrar/views/RegistrarToolbar';
import WorklistView from './registrar/views/WorklistView';
import { useRegistrarNavigation } from './registrar/useRegistrarNavigation';
import { useRegistrarDoctorWorklistFacts } from './registrar/useRegistrarDoctorWorklistFacts';
import { useRegistrarCalendar } from './registrar/useRegistrarCalendar';
import { useRegistrarRowActions } from './registrar/useRegistrarRowActions';
import RegistrarBreadcrumb from './registrar/views/RegistrarBreadcrumb';
import RegistrarDialogsLayer from './registrar/views/RegistrarDialogsLayer';
import { useRegistrarActions } from './registrar/useRegistrarActions';
import QueueView from './registrar/views/QueueView';
import WelcomeView from './registrar/views/WelcomeView';
import { resolveRegistrarTabLabel } from './registrar/registrarHelpers';
import { useClinicDay } from '../hooks/useClinicDay';
import DataSourceIndicator from './registrar/DataSourceIndicator';
import { generateCSV, downloadCSV } from './registrar/registrarCsv';

const RegistrarPanel = () => {
  // P-013 fix: shared ConfirmDialog hook (replaces 1 window.confirm() call).
  const [confirmRaw, confirmDialog] = useConfirm();
  const confirm = confirmRaw;
  const { isMobile, isTablet } = useBreakpoint();

  const { day: todayStr, ready: clinicDayReady, retry: retryClinicDay } = useClinicDay();
  const {
    showCalendar,
    historyDate,
  } = useRegistrarCalendar();
  const [welcomeCalendarOpen, setWelcomeCalendarOpen] = useState(false);

  const [queueProfiles, setQueueProfiles] = useState<QueueProfileItem[]>([]);

  // PR-UI-09c-4: onProfilesLoaded MUST be referentially stable — an unstable
  // identity caused an infinite profiles-fetch refetch loop (CI flake root cause).
  const handleProfilesLoaded = useCallback((profiles: unknown[]) => {
    setQueueProfiles(profiles as QueueProfileItem[]);
  }, []);

  // Unified i18n: registrarPanel.* (flat UI keys) + registrar.* (confirm/notify).
  const { t: tI18n, language } = useTranslation();
  const legacyLanguage = language?.startsWith('uz') ? 'uz' : language?.split('-')[0] || 'ru';
  // Compat wrapper: WelcomeView/QueueView call t('key') for registrarPanel.* flat keys.
  const t = (key: string) => {
    if (key.includes('.')) return tI18n(key);
    return tI18n('registrarPanel.' + key);
  };
  const { theme, getSpacing, getFontSize, getColor } = useTheme();

  const {
    doctors,
    services,
    dynamicDepartments,
    loadIntegratedData,
    enrichAppointmentsWithPatientData,
  } = useRegistrarData();

  // Dialog + wizard state machines (PR-UI-13-3). loadAppointmentsRef breaks
  // the wizard↔worklist wiring cycle with identical call-time semantics.
  const loadAppointmentsRef = useRef<(options?: unknown) => Promise<RegistrarWorklistLoadOutcome | void> | void>(() => {});

  const {
    printDialog, setPrintDialog,
    cancelDialog, setCancelDialog,
    paymentDialog, setPaymentDialog,
    recordPreviewDialog, setRecordPreviewDialog,
    forceMajeureModal, setForceMajeureModal,
    contextMenu, setContextMenu, closeContextMenu,
    rescheduleDialog,
    openRescheduleDialog, closeRescheduleDialog,
    showPaymentManager, setShowPaymentManager,
  } = useRegistrarDialogs();

  const {
    showWizard, wizardEditMode, wizardInitialData,
    isProcessing, setIsProcessing,
    setShowWizard, setWizardEditMode, setWizardInitialData,
    // NOTE: openWizardForCreate/openWizardForEdit/closeWizard helpers exist on
    // the hook; the panel keeps the original three-setter sequences at call
    // sites (contract-pinned shapes, identical semantics).
    handleWizardComplete,
  } = useRegistrarWizard({
    setPaymentDialog,
    setPrintDialog,
    // Ref indirection breaks the loadAppointments↔showWizard wiring cycle.
    loadAppointmentsRef,
    loadIntegratedData,
    tI18n,
  });
  const {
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
    patientFilter,
    patientPrefillError,
    retryPatientPrefill,
  } = useRegistrarNavigation({
    showWizard,
    setShowWizard,
    setWizardEditMode,
    setWizardInitialData,
  });

  // Legacy aliases over the consolidated reschedule slice { open, data }.
  const showSlotsModal = rescheduleDialog.open;
  const rescheduleData = rescheduleDialog.data;
  // Hotkeys adapter: hotkeys only close the slots dialog (Esc); opening
  // goes through openRescheduleDialog with row data.
  const setShowSlotsModal = useCallback((show: boolean) => {
    if (!show) closeRescheduleDialog();
  }, [closeRescheduleDialog]);

  const anyDialogOpenRef = useRef(false);
  anyDialogOpenRef.current = Boolean(
    paymentDialog.open ||
    cancelDialog.open ||
    printDialog.open ||
    recordPreviewDialog.open ||
    contextMenu.open ||
    forceMajeureModal.open ||
    rescheduleDialog.open ||
    showPaymentManager
  );

  const {
    appointments,
    setAppointments,
    dataSource,
    appointmentsLoading,
    paginationInfo, stale: worklistStale, loadedDate, selectedDate,
    loadAppointments,
    loadMoreAppointments,
  } = useRegistrarWorklistData({
    clinicDay: todayStr,
    searchParams,
    activeTab,
    showCalendar,
    historyDate,
    showWizard,
    anyDialogOpenRef,
    enrichAppointmentsWithPatientData,
    loadIntegratedData,
    tI18n,
  });
  loadAppointmentsRef.current = loadAppointments;

  const {
    getRescheduleVisitIds,
    resolveRescheduleVisitId,
    removeRescheduledAppointmentFromView,
  } = useRegistrarReschedule({ setAppointments: setAppointments as unknown as (updater: (prev: Record<string, unknown>[]) => Record<string, unknown>[]) => void });

  const {
    runRegistrarRecordAction,
    handleStartVisit,
    handlePayment,
    updateAppointmentStatus,
  } = useRegistrarActions({ appointments, loadAppointments });


  useRegistrarHotkeys({
    setShowWizard,
    setShowSlotsModal,
    setActiveTab,
    navigate,
    showWizard: showWizard || searchParams.has('invitation'),
    showSlotsModal,
    appointments,
  });

  const [ticket, setTicket] = useState<{entryId: number; queueId: number; number: number} | null>(null);
  const openNew = () => { setWizardEditMode(false); setWizardInitialData(null); setShowWizard(true); };
  const { navigation, toolbar, statusFilterLabel, appliedSearch, classic, offline } = useRegistrarToolbar({
    currentView, activeDoctorId, activeTab, searchParams, setSearchParams, searchQuery, statusFilter, selectedDate, navigate, onNew: openNew,
    patientPrefillError, retryPatientPrefill, isMobile,
  });

  const departmentStats = useMemo(
    () => computeDepartmentStats(appointments, loadedDate || selectedDate, queueProfiles),
    [appointments, loadedDate, selectedDate, queueProfiles],
  );
  const { selectedDoctorLabel, doctorStats, doctorCountLabel } = useRegistrarDoctorWorklistFacts({
    appointments, doctors, activeDoctorId, showCalendar, historyDate,
    urlDate: searchParams.get('date'), todayStr, loadedDate, tI18n,
  });
  const currentWorklistLabel = selectedDoctorLabel || resolveRegistrarTabLabel(activeTab, queueProfiles, (key) => tI18n('registrarPanel.' + key));
  const fallbackPatientLabel = tI18n('registrarPanel.rp_unknown_patient');
  const filteredAppointments = useMemo(() => computeRegistrarWorklistRows({
    appointments, activeTab, activeDoctorId, statusFilter, searchQuery: appliedSearch, patientFilter,
    queueProfiles, services,
    fallbackPatientLabel,
  }), [appointments, activeTab, activeDoctorId, statusFilter, appliedSearch, patientFilter, queueProfiles, services, fallbackPatientLabel]);

  const {
    openRecordPreview,
    openRecordEditor,
    handleTableAction: routeAction,
    handleContextMenuAction,
  } = useRegistrarRowActions({
    setRecordPreviewDialog,
    setPaymentDialog,
    setPrintDialog,
    setCancelDialog,
    setContextMenu,
    setForceMajeureModal,
    openRescheduleDialog,
    setWizardEditMode,
    setWizardInitialData,
    setShowWizard,
    confirm,
    updateAppointmentStatus,
    handleStartVisit,
    tI18n,
  });
  const blocked = offline || worklistStale || appointmentsLoading || loadedDate !== selectedDate;
  useEffect(() => {
    closeContextMenu();
  }, [closeContextMenu, blocked, selectedDate, activeTab, activeDoctorId, statusFilter, appliedSearch, classic]);
  const handleTableAction: typeof routeAction = async (action, row, event) => {
    if (blocked && action !== 'view') return;
    if (action === 'phone' || action === 'force_majeure') {
      return handleContextMenuAction(action === 'phone' ? 'call_patient' : action, row as Parameters<typeof handleContextMenuAction>[1]);
    }
    if (action === 'add_service_today') {
      return handleContextMenuAction(action, row as Parameters<typeof handleContextMenuAction>[1]);
    }
    if (action === 'add_today') {
      const params = new URLSearchParams(searchParams);
      params.set('patientId', String(row.patient_id));
      params.set('action', 'new');
      setSearchParams(params);
      return;
    }
    return routeAction(action, row, event);
  };
  const onTransferred = async (entryId: number, queueId: number, number: number) => {
    setTicket({ entryId, queueId, number });
    await loadAppointments({ silent: false, source: 'queue_transfer' });
  };
  const ticketRow = ticket && !blocked && appointments.find(row => Number(row.queue_entry_id) === ticket.entryId
    && Number(row.daily_queue_id) === ticket.queueId && Number(row.queue_number) === ticket.number);
  return (
    <div
      className="registrar-page-root"
      data-breakpoint={isMobile ? 'mobile' : isTablet ? 'tablet' : 'desktop'}
      role="main"
      aria-label={tI18n('registrarPanel.rp_aria_panel')}>
      {/* Skip to content link for screen readers */}
      <a
        href="#main-content"
        className="registrar-hidden-visually"
        onFocus={(e: React.FocusEvent<HTMLElement>) => {
          e.currentTarget.style.left = '0';
        }}
        onBlur={(e: React.FocusEvent<HTMLElement>) => {
          e.currentTarget.style.left = '-9999px';
        }}>

        {tI18n('registrarPanel.rp_skip_to_content')}
      </a>

      {/* R-03 fix: breadcrumb навигация для wayfinding — extracted to
          RegistrarBreadcrumb (PR-UI-13-5). */}
      <RegistrarBreadcrumb
        navigation={navigation}
        activeTab={activeTab} activeDoctorLabel={selectedDoctorLabel}
        queueProfiles={queueProfiles} searchQuery={searchQuery}
        wizardEditMode={wizardEditMode} showWizard={showWizard}
        onNavigateToWelcome={() => {
          // Phase 2: navigate to canonical path (replaces legacy ?view=welcome)
          const p = new URLSearchParams(searchParams);
          p.delete('q');
          p.delete('patientId');
          p.delete('status');
          p.delete('view');
          p.delete('tab');
          const qs = p.toString();
          navigate(qs ? `/registrar/welcome?${qs}` : '/registrar/welcome', { replace: true });
        }}
        // REG-NS-1 follow-up (Codex P2): the sidebar no longer renders on
        // registrar routes, so the shared-clinical destinations from
        // SIDEBAR_PRESETS.registrar keep visible in-panel entry points.
        onNavigateToAppointments={() => navigate('/clinical/appointments')}
        onNavigateToQueue={() => navigate('/registrar/queue')}
        onNavigateToPatients={() => navigate('/clinical/search')}
        tI18n={tI18n}
      />

      {toolbar}
      {/* Современные вкладки */}
      {(!currentView || currentView !== 'welcome' && currentView !== 'queue') &&
      <div className="registrar-tabs-wrapper">
          <Tabs quickSelect activeTab={activeTab} activeDoctorId={activeDoctorId}
            onTabChange={setActiveTab} onDoctorChange={setActiveDoctorId}
            doctors={doctors} onProfilesLoaded={handleProfilesLoaded}
            departmentStats={departmentStats} doctorStats={doctorStats}
            doctorCountLabel={doctorCountLabel} theme={theme}
            language={legacyLanguage} dynamicDepartments={dynamicDepartments} />

        </div>
      }

      {ticketRow && <div role="status" className="reg-toolbar">
        <button type="button" onClick={() => { void handleTableAction('print', { ...ticketRow }); setTicket(null); }}>
          {tI18n('misc.eat_print')} №{ticket?.number}
        </button>
        <button type="button" onClick={() => setTicket(null)}>{tI18n('common.cancel')}</button>
      </div>}
      {/* Основной контент без отступа сверху */}
      <div className="registrar-overflow-hidden">
        {/* Экран приветствия — extracted to WelcomeView component (Decomp 6b) */}
        {currentView === 'welcome' && (
          <WelcomeView
            t={t}
            language={language || 'ru'}
            theme={theme}
            appointments={appointments as Record<string, unknown>[]}
            dataSource={dataSource}
            appointmentsLoading={appointmentsLoading}
            filteredAppointments={filteredAppointments}
            services={services}
            today={todayStr}
            selectedDate={selectedDate}
            loadedDate={loadedDate}
            stale={offline || worklistStale}
            hasUrlFilters={Boolean(searchQuery || statusFilter)}
            showCalendar={welcomeCalendarOpen}
            loadAppointments={loadAppointments}
            setShowWizard={setShowWizard}
            setWizardEditMode={setWizardEditMode}
            setWizardInitialData={setWizardInitialData}
            setShowPaymentManager={setShowPaymentManager}
            setShowCalendar={setWelcomeCalendarOpen}
            setSearchParams={setSearchParams}
            navigate={navigate}
            setPaymentDialog={setPaymentDialog as unknown as React.Dispatch<React.SetStateAction<{ open: boolean; row: unknown; paid: boolean; source: unknown }>>}
            setPrintDialog={setPrintDialog as unknown as React.Dispatch<React.SetStateAction<{ open: boolean; type: string; data: unknown }>>}
            setContextMenu={setContextMenu as unknown as React.Dispatch<React.SetStateAction<{ open: boolean; row: unknown; position: { x: number; y: number } }>>}
            openRecordPreview={openRecordPreview}
            openRecordEditor={openRecordEditor}
            handleTableAction={handleTableAction}
            handleStartVisit={handleStartVisit as unknown as (row: unknown) => void | Promise<void>}
            generateCSV={generateCSV}
            downloadCSV={downloadCSV}
            DataSourceIndicator={() => (
              <DataSourceIndicator
                dataSource={dataSource}
                count={appointments.length}
                paginationInfo={paginationInfo}
                onRetry={loadAppointments} stale={worklistStale}
              />
            )} emptyScopeKind={resolveRegistrarWorklistEmptyScopeKind({ appointments, activeTab, activeDoctorId, queueProfiles })}
          />
        )}

        {/* Онлайн-очередь — extracted to QueueView component (Decomp 6a) */}
        {currentView === 'queue' &&
          <QueueView
            clinicDay={todayStr}
            searchParams={searchParams}
            setSearchParams={setSearchParams}
            loadAppointments={loadAppointments}
            getSpacing={getSpacing}
            getFontSize={getFontSize}
            getColor={getColor}
            language={legacyLanguage}
            theme={theme}
            doctors={doctors}
          />
        }

        {/* Основная панель с записями — extracted to WorklistView (PR-UI-13-4) */}
        {(!currentView || currentView !== 'welcome' && currentView !== 'queue') &&
          <WorklistView
            key={JSON.stringify([selectedDate, activeTab, activeDoctorId, statusFilter, appliedSearch, classic])}
            activeTab={activeTab} activeDoctorId={activeDoctorId} currentWorklistLabel={currentWorklistLabel}
            statusFilterLabel={statusFilterLabel}
            showCalendar={showCalendar} historyDate={historyDate}
            selectedDate={selectedDate} loadedDate={loadedDate} today={todayStr}
            language={language}
            legacyLanguage={legacyLanguage}
            isMobile={isMobile}
            theme={theme}
            services={services}
            filteredAppointments={filteredAppointments}
            appointmentsLoading={appointmentsLoading}
            dataSource={dataSource}
            paginationInfo={paginationInfo}
            classic={classic}
            onActionClick={handleTableAction}
            onTransferComplete={onTransferred}
            loadMoreAppointments={loadMoreAppointments}
            onNewAppointment={openNew}
            onEmptyStateCta={openNew}
            // RQ-20.b: явный сброс активного статус-фильтра (владелец URL — useRegistrarNavigation).
            onClearStatusFilter={clearStatusFilter}
            stale={blocked && !appointmentsLoading} onRetry={() => { void loadAppointments({ silent: false, source: 'worklist_retry' }); }}
             {...resolveRegistrarWorklistPresentationFacts({ appointments, activeTab, activeDoctorId, queueProfiles, rows: filteredAppointments as Record<string, unknown>[], hasMore: paginationInfo.hasMore })}
            tI18n={tI18n}
          />
        }
      </div> {/* Закрытие скроллируемого контента */}

      {/* PR-UI-13-5 (Decomp 14): all overlay surfaces extracted to
          RegistrarDialogsLayer (preview / cancel / payment / print /
          ErrorBoundary-guarded wizard / reschedule slots / context menu /
          payment manager / force majeure). */}
      <RegistrarDialogsLayer
        clinicDay={clinicDayReady ? todayStr : null}
        retryClinicDay={retryClinicDay}
        recordPreviewDialog={recordPreviewDialog}
        cancelDialog={cancelDialog}
        paymentDialog={paymentDialog}
        printDialog={printDialog}
        forceMajeureModal={forceMajeureModal}
        contextMenu={contextMenu}
        showSlotsModal={showSlotsModal}
        rescheduleData={rescheduleData}
        showPaymentManager={showPaymentManager}
        showWizard={showWizard}
        wizardEditMode={wizardEditMode}
        wizardInitialData={wizardInitialData}
        isProcessing={isProcessing}
        activeTab={activeTab}
        theme={theme}
        getColor={getColor}
        getSpacing={getSpacing}
        getFontSize={getFontSize}
        setRecordPreviewDialog={setRecordPreviewDialog}
        setPaymentDialog={setPaymentDialog}
        setPrintDialog={setPrintDialog}
        setCancelDialog={setCancelDialog}
        setContextMenu={setContextMenu}
        setForceMajeureModal={setForceMajeureModal}
        setShowPaymentManager={setShowPaymentManager}
        closeRescheduleDialog={closeRescheduleDialog}
        setShowWizard={setShowWizard}
        setWizardEditMode={setWizardEditMode}
        setWizardInitialData={setWizardInitialData}
        setIsProcessing={setIsProcessing}
        loadAppointments={loadAppointments}
        loadIntegratedData={loadIntegratedData}
        openRecordEditor={openRecordEditor}
        handleContextMenuAction={(action, row) => {
          if (!blocked || action === 'view') return handleContextMenuAction(action, row);
        }}
        handleWizardComplete={handleWizardComplete}
        runRegistrarRecordAction={runRegistrarRecordAction}
        handlePayment={handlePayment}
        resolveRescheduleVisitId={resolveRescheduleVisitId}
        getRescheduleVisitIds={getRescheduleVisitIds}
        removeRescheduledAppointmentFromView={removeRescheduledAppointmentFromView}
        confirm={confirm}
        tI18n={tI18n}
      />

      {/* P-013 fix: portal-mounted ConfirmDialog rendered once per panel */}
      {confirmDialog}

    </div>);

};

export default RegistrarPanel;
