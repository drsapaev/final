/**
 * Registrar Panel — worklist view (appointments table page region).
 *
 * PR-UI-13-4: extracted verbatim from RegistrarPanel.tsx JSX — the worklist
 * section: workflow header (current worklist label + calendar date + counts +
 * status-filter badge + loading badge + new-appointment CTA), the three-state
 * content region (loading skeleton → QW-04 empty state / filtered-empty
 * state / EnhancedAppointmentsTable) and the load-more bar.
 *
 * Pure composition view: all state stays in the panel's hooks; row-action
 * routing is delegated to the panel via onActionClick.
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import EnhancedAppointmentsTable from '../../../components/tables/EnhancedAppointmentsTable';
import { Button, Badge, Modal } from '../../../components/ui/macos';
import { AnimatedLoader } from '../../../components/ui';
import { generateCSV, downloadCSV } from '../registrarCsv';
import { getLocalDateString } from '../../../utils/dateUtils';
import type { WorklistPaginationInfo } from '../useRegistrarWorklistData';
// RQ-21.a: scope fact ('queue-empty' vs 'filtered-empty') resolved by the
// presentation-only SSOT module; the view only picks the empty state.
import type { RegistrarWorklistEmptyScopeKind } from '../registrarWorklistRows';
// RQ-21.b (D-07): signed counters — one descriptor from the panel (same data
// as the list) rendered through one formatter on BOTH counter surfaces.
import {
  formatRegistrarWorklistCounter,
  type RegistrarWorklistCounterDescriptor,
} from '../registrarWorklistRows';
// RQ-19: the tabpanel labelledby must reference the REAL id of the tab
// button selected in navigation/Tabs — both sides share tabButtonIdFor.
import { doctorTabButtonIdFor, tabButtonIdFor } from '../../../components/navigation/Tabs';
import { ArrowUpDown, AlertTriangle, FileText, Plus, Search, X } from 'lucide-react';
import QueueTransferForm from './QueueTransferForm';
import DiagnosticReferrals from './DiagnosticReferrals';

function worklistDateLocale(language?: string): string {
  const [code, script] = (language ?? '').toLowerCase().split('-');
  switch (code) {
    case 'en': return 'en-US';
    case 'kk': return 'kk-KZ';
    case 'uz': return script === 'cyrl' ? 'uz-Cyrl-UZ' : 'uz-Latn-UZ';
    default: return 'ru-RU';
  }
}

interface WorklistViewProps {
  // presentation inputs
  activeTab: string | null;
  activeDoctorId?: number | null;
  currentWorklistLabel: string;
  statusFilterLabel: string | null;
  showCalendar: boolean;
  historyDate: string;
  /** Date of the rows currently displayed; when a refresh fails this may be older than the selection. */
  loadedDate?: string | null;
  /** Date requested by the current URL/calendar selection. */
  selectedDate?: string | null;
  today?: string;
  /** Full i18n language code (e.g. 'ru-RU' vs 'uz-Latn' decides date format). */
  language: string | undefined;
  legacyLanguage: string;
  isMobile: boolean;
  theme?: string;
  services: Record<string, unknown>;
  filteredAppointments: Record<string, unknown>[];
  appointmentsLoading: boolean;
  dataSource: string;
  paginationInfo: WorklistPaginationInfo;
  // callbacks
  onActionClick: (action: string, row: Record<string, unknown>, event?: unknown) => void | Promise<void>;
  onTransferComplete?: (entryId: number, queueId: number, number: number) => void | Promise<void>;
  classic?: boolean;
  loadMoreAppointments: () => void | Promise<void>;
  /** New-appointment CTA (panel replays the original three-setter sequence). */
  onNewAppointment: () => void;
  /** Empty-state CTA (original: setShowWizard(true)). */
  onEmptyStateCta: () => void;
  /** RQ-20.b: explicit reset of the active status filter (?status=) —
   *  optional for compat; when absent the badge stays display-only. */
  onClearStatusFilter?: () => void;
  /** RQ-22 (F-18): true when the displayed rows are previously loaded data
   *  kept after a failed refresh — shown with an explicit staleness banner
   *  instead of silently pretending the sample is fresh. */
  stale?: boolean;
  /** RQ-22: explicit retry — refreshes the worklist (failed refresh and
   *  the primary error state both reuse it). Optional for compat. */
  onRetry?: () => void;
  /** RQ-21.a (F-17): scope fact for the zero-rows API state. 'filtered-empty'
   *  (scope holds entries; the active search/status filter excluded them all)
   *  renders the "no matches" state instead of the misleading empty-queue
   *  state. Default 'queue-empty' keeps the genuine QW-04 state. */
  emptyScopeKind?: RegistrarWorklistEmptyScopeKind;
  /** RQ-21.b (D-07): signed-counter descriptor computed by the panel from
   *  the same data as the list (unit records vs patients, honest scope,
   *  narrowed «N из M», loadedPage≠total). Optional for compat: without it
   *  the view degrades to a rows-count descriptor with the unit still
   *  derived from the active view kind (never the old unsigned label). */
  counter?: RegistrarWorklistCounterDescriptor;
  tI18n: (key: string, options?: Record<string, unknown>) => string;
}

const WorklistView = ({
  activeTab,
  activeDoctorId = null,
  currentWorklistLabel,
  statusFilterLabel,
  showCalendar,
  historyDate,
  loadedDate = null,
  selectedDate = null,
  today = getLocalDateString(),
  language,
  legacyLanguage,
  isMobile,
  theme,
  services,
  filteredAppointments,
  appointmentsLoading,
  dataSource,
  paginationInfo,
  onActionClick,
  onTransferComplete, classic,
  loadMoreAppointments,
  onNewAppointment,
  onEmptyStateCta,
  onClearStatusFilter,
  stale,
  onRetry,
  // RQ-21.a: default keeps the pre-slice behavior (genuine empty-queue state).
  emptyScopeKind = 'queue-empty',
  counter,
  tI18n,
}: WorklistViewProps) => {
  // A retained sample belongs to its last verified clinic day.
  const displayedDate = loadedDate || selectedDate || (showCalendar ? historyDate : today);
  const viewOnly = Boolean(stale || appointmentsLoading || displayedDate !== selectedDate);
  const [transferRow, setTransferRow] = useState<Record<string, unknown> | null>(null);
  const [transferring, setTransferring] = useState(false);
  useEffect(() => { setTransferRow(null); }, [activeDoctorId, activeTab, selectedDate, viewOnly]);
  const handleTableAction = useCallback((action: string, row: Record<string, unknown>, event?: unknown) => {
    if (viewOnly && action !== 'view') return;
    if (action === 'transfer_queue') {
      setTransferRow(row);
      return;
    }
    return onActionClick(action, row, event);
  }, [onActionClick, viewOnly]);
  // RQ-21.b degraded fallback (out-of-panel consumers / tests): without the
  // panel descriptor the unit STILL follows the row kind (patients on the
  // aggregated all-departments view, records on a specific tab) and the
  // pagination flag stays honest — only the scope denominator is unknown,
  // so no «N из M» claim is made (narrowed=false, scope=count).
  const effectiveCounter: RegistrarWorklistCounterDescriptor = counter ?? {
    unit: activeTab || activeDoctorId != null ? 'records' : 'patients',
    count: filteredAppointments.length,
    scopeCount: filteredAppointments.length,
    narrowed: false,
    loadedPage: paginationInfo.hasMore,
  };
  const isDisplayedToday = displayedDate === today;
  const dateLocale = worklistDateLocale(language);
  const worklistRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    // Do not carry the right-hand columns of a previous department/day into a new worklist.
    worklistRef.current?.querySelectorAll<HTMLElement>('.eat-table-scroll, .mac-table-scroll-wrapper')
      .forEach((viewport) => { viewport.scrollLeft = 0; });
  }, [activeTab, activeDoctorId, showCalendar, historyDate]);

  return (
  <div
    id="main-content"
    ref={worklistRef}
    role="tabpanel"
    // RQ-19: reference the department tab buttons' real ids (shared
    // tabButtonIdFor contract with navigation/Tabs, percent-encoded for
    // whitespace-bearing profile keys). Before RQ-19 this was
    // `${activeTab}-tab`, which no button carried — a dangling IDREF that
    // left the tabpanel unlabelled for screen readers.
    aria-labelledby={activeDoctorId != null ? doctorTabButtonIdFor(activeDoctorId) : activeTab ? tabButtonIdFor(activeTab) : undefined}
    className="registrar-table-container"
    data-breakpoint={isMobile ? 'mobile' : 'desktop'}>
    <div
      className="registrar-table-content"
      data-breakpoint={isMobile ? 'mobile' : 'desktop'}>

      <div
        className="registrar-workflow-header"
        aria-label={tI18n('registrarPanel.rp_aria_worklist_summary')}>
        <div className="registrar-worklist-container">
          <h2 className="registrar-workflow-title">
            {tI18n('registrarPanel.rp_worklist_title', { label: currentWorklistLabel })}
          </h2>
          <p className="registrar-workflow-meta">
            <strong>{tI18n(isDisplayedToday ? 'registrarPanel.today' :
              displayedDate < today ? 'registrarPanel.archiveDay' : 'registrarPanel.futureDay')}</strong>{' '}
            {new Date(displayedDate + 'T12:00:00Z').toLocaleDateString(dateLocale, { timeZone: 'UTC' })} · {formatRegistrarWorklistCounter(tI18n, effectiveCounter)}
          </p>
        </div>

        <div className="registrar-workflow-actions">
          {statusFilterLabel &&
          <Badge variant="warning" className="registrar-inline-flex-tight">
              <Search size={16} aria-hidden="true" />
              {tI18n('registrarPanel.rp_worklist_filter', { label: statusFilterLabel })}
              {/* RQ-20.b: explicit reset of the active filter on the worklist
                  itself (plan §RQ-20 «действующие фильтры видны и сбрасываются
                  явно»). aria-label composes the action with WHAT is reset —
                  the standalone "Сбросить" would be ambiguous among the
                  worklist controls. */}
              {onClearStatusFilter && (
                <button
                  type="button"
                  className="registrar-filter-clear"
                  onClick={onClearStatusFilter}
                  aria-label={`${tI18n('common.reset')}: ${statusFilterLabel}`}>
                  <X size={12} aria-hidden="true" />
                </button>
              )}
            </Badge>
          }
          {appointmentsLoading && <Badge variant="info">{tI18n('registrarPanel.loading')}</Badge>}
          {/* The receipt stays open while onRetry reloads the worklist. */}
          {selectedDate === today && (
            <DiagnosticReferrals disabled={viewOnly || dataSource !== 'api'} onRegistered={onRetry} t={tI18n} />
          )}
          <span className="registrar-local-create">
          <Button
          variant="primary"
          size="default"
          onClick={onNewAppointment}
          aria-label={tI18n('registrarPanel.rp_aria_new_appointment')}
          className="registrar-inline-flex registrar-inline-flex-shrink">
            <Plus size={16} style={{ color: 'white' }} aria-hidden="true" />
            {tI18n('registrarPanel.new_appointment')}
          </Button>
          </span>
        </div>
      </div>

      {/* QW-01 fix: bulk-action bar removed (was dead UI) */}

      {/* RQ-22 (F-18): a failed refresh must never silently become a
          "successfully empty" answer. When kept rows are stale they stay
          visible under an explicit staleness banner with a retry; when
          nothing was ever loaded the PRIMARY error is shown instead of the
          misleading "no matches" empty state. */}
      {stale && !appointmentsLoading && dataSource === 'api' && (
        <div className="registrar-stale-banner" role="status" aria-live="polite">
          <AlertTriangle size={16} aria-hidden="true" />
          <span>{tI18n('registrarPanel.rp_worklist_stale_warning')}</span>
          {onRetry && (
            <button type="button" className="registrar-ds-retry-btn" onClick={onRetry}>
              {tI18n('registrarPanel.ds_retry')}
            </button>
          )}
        </div>
      )}

      {/* Таблица записей */}
      {appointmentsLoading ?
    <AnimatedLoader.TableSkeleton rows={8} columns={10} /> :
    filteredAppointments.length === 0 && dataSource === 'error' ?
    <div className="registrar-empty-state">
          <div className="registrar-empty-icon-lg">
            <AlertTriangle size={24} aria-hidden="true" />
          </div>
          <h3 className="registrar-empty-heading registrar-empty-heading-text">
            {tI18n('registrarPanel.ds_error_message')}
          </h3>
          {onRetry && (
            <Button
              variant="primary"
              onClick={onRetry}
              className="registrar-btn-cta">

              {tI18n('registrarPanel.ds_retry')}
            </Button>
          )}
        </div> :
    filteredAppointments.length === 0 && dataSource === 'api' ?
    // RQ-21.a (F-17): a scope that HOLDS entries narrowed to zero rows by the
    // active search/status filter is "no matches", not an empty queue — the
    // old state invited a duplicate appointment creation.
    emptyScopeKind === 'filtered-empty' ?
    <div className="registrar-empty-state">
          <div className="registrar-empty-icon-lg">
            <Search size={24} aria-hidden="true" />
          </div>
          <h3 className="registrar-empty-heading registrar-empty-heading-text">
            {tI18n('registrarPanel.rp_worklist_no_matches')}
          </h3>
          <p className="registrar-empty-desc-text registrar-empty-desc-fixed">
            {tI18n('registrarPanel.rp_empty_filter_desc')}
          </p>
        </div> :
    <div className="registrar-empty-state">
          <div className="registrar-empty-icon-lg">
            {/* QW-04: empty state 2 of 3 (worklist empty). */}
            <FileText size={24} aria-hidden="true" />
          </div>
          <h3 className="registrar-empty-heading registrar-empty-heading-text">
            {tI18n('registrarPanel.rp_empty_queue_title')}
          </h3>
          <p className="registrar-empty-desc-text registrar-empty-desc-fixed">
            {activeDoctorId != null ?
        tI18n('registrarPanel.rp_empty_queue_dept', { dept: currentWorklistLabel }) : activeTab ?
        tI18n('registrarPanel.rp_empty_queue_dept', { dept: activeTab === 'cardio' ? tI18n('registrarPanel.rp_dept_cardio') : activeTab === 'derma' ? tI18n('registrarPanel.rp_dept_derma') : activeTab === 'dental' ? tI18n('registrarPanel.rp_dept_dental') : activeTab === 'lab' ? tI18n('registrarPanel.rp_dept_lab') : activeTab }) :
        tI18n('registrarPanel.rp_empty_queue_general')}
          </p>
          <Button
        variant="primary"
        onClick={onEmptyStateCta}
        className="registrar-btn-cta">

            <Plus size={16} style={{ marginRight: 'var(--mac-spacing-2)' }} aria-hidden="true" />{tI18n('registrarPanel.rp_empty_queue_cta')}
          </Button>
        </div> :
    filteredAppointments.length === 0 ?
    <div className="registrar-empty-state">
          {/* UX Audit R-4.2: unified empty state pattern — иконка + заголовок + описание + кнопка. */}
          <div className="registrar-empty-icon-lg">
            <Search size={24} aria-hidden="true" />
          </div>
          <h3 className="registrar-empty-heading registrar-empty-heading-text">
            {tI18n('registrarPanel.empty_table')}
          </h3>
          <p className="registrar-empty-desc-text registrar-empty-desc-fixed">
            {tI18n('registrarPanel.rp_empty_filter_desc')}
          </p>
        </div> :

    <EnhancedAppointmentsTable
      data={filteredAppointments as unknown as NonNullable<Parameters<typeof EnhancedAppointmentsTable>[0]['data']>}
      loading={appointmentsLoading}
      theme={theme}
      language={legacyLanguage}
      outerBorder={false}
      services={services}
      preferCanonicalQueueNumber
      registrarWorklist
      compactRegistrarWorklist={!classic}
      viewOnly={viewOnly}
      filteredExport={{
        label: tI18n('registrarPanel.rp_welcome_csv'),
        disabled: viewOnly,
        onExport: rows => downloadCSV(generateCSV(rows, { includeQueueNumber: true }), `appointments_${displayedDate}.csv`),
      }}
      showCheckboxes={false} // UX Audit R-4.7: bulk-action UI удалён (QW-01 fix),
                            // поэтому чекбоксы отключены — они были dead UI
                            // (видны, но ничего не делают). Nielsen #2 + #4.
      onRowClick={(row: unknown) => { void onActionClick('view', row as Record<string, unknown>); }}
      onActionClick={handleTableAction} />

    }

    {transferRow && !viewOnly && (
      <Modal
        isOpen
        onClose={transferring ? undefined : () => setTransferRow(null)}
        closeOnEscape={!transferring}
        closeOnBackdrop={!transferring}
        title={tI18n('registrarPanel.rp_transfer_title')}
      >
      <QueueTransferForm
        onSavingChange={setTransferring}
        row={transferRow}
        onClose={() => setTransferRow(null)}
        onTransferred={(entryId, queueId, number) => {
          setTransferRow(null);
          void onTransferComplete?.(entryId, queueId, number);
        }}
        tI18n={tI18n}
      />
      </Modal>
    )}

      {/* Кнопка загрузки дополнительных записей */}
      {paginationInfo.hasMore &&
    <div className="registrar-load-more-bar">
          <button
        onClick={loadMoreAppointments}
        disabled={paginationInfo.loadingMore}
        aria-label={paginationInfo.loadingMore ? 'Loading more appointments' : 'Load more appointments'}
        className={`registrar-btn-base ${paginationInfo.loadingMore ? 'registrar-btn-neutral' : 'registrar-btn-accent'} registrar-load-more-btn`} style={{ display: 'flex', alignItems: 'center', gap: 'var(--mac-spacing-2)' }}
        aria-disabled={paginationInfo.loadingMore}>

            {paginationInfo.loadingMore ?
        <>
                <div className="registrar-spinner" />
                {tI18n('registrarPanel.rp_loading_more')}
              </> :

        <>
                <ArrowUpDown size={16} style={{ marginRight: 'var(--mac-spacing-2)' }} aria-hidden="true" />{tI18n('registrarPanel.rp_load_more')}
              </>
        }
          </button>
        </div>
    }

      {/* Старая таблица и прежняя конфигурация удалены - используется EnhancedAppointmentsTable */}
    </div>
  </div>
  );
};

export default WorklistView;
