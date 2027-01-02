import { useState } from 'react';
import './cashier.css';
import { CreditCard, DollarSign, RefreshCw } from 'lucide-react';
import { Card } from '../components/ui/macos';
import { useConfirm } from '../components/common/ConfirmDialog';
import MacOSTab from '../components/ui/macos/MacOSTab';
// PR-UI-14-5 (plan item 4): локальный ErrorBoundary вокруг контента панели.
import ErrorBoundary from '../components/common/ErrorBoundary';

// ✅ УЛУЧШЕНИЕ: Универсальные хуки для устранения дублирования
import useModal from '../hooks/useModal';
import { usePayments } from '../hooks/usePayments';
// STRAT#31: useTranslation adapter for confirm/notify i18n.
import { useTranslation } from '../i18n/useTranslation';
import {
  DATE_PRESETS,
} from './cashier/cashierPaymentContracts';
import { useCashierWorklistData } from './cashier/useCashierWorklistData';
import {
  buildCashierPaymentRows,
  sortCashierPayments,
} from './cashier/cashierPaymentRows';
import { useCashierDialogs } from './cashier/useCashierDialogs';
import { useCashierSessionWarning } from './cashier/useCashierSessionWarning';
import { useCashierActions } from './cashier/useCashierActions';
// PR-UI-14-5: presentation moved verbatim to ./cashier/views/*.
import CashierFiltersCard from './cashier/views/CashierFiltersCard';
import CashierStatsCard from './cashier/views/CashierStatsCard';
import CashierPendingTable from './cashier/views/CashierPendingTable';
import CashierHistoryTable from './cashier/views/CashierHistoryTable';
import CashierDialogsLayer from './cashier/views/CashierDialogsLayer';
import { useCashierSearch } from './cashier/useCashierSearch';
import { useCashierFilters } from './cashier/useCashierFilters';
import { useCashierSort } from './cashier/useCashierSort';

// ✅ Компоненты для возвратов
import RefundRequestsTable from '../components/cashier/RefundRequestsTable';


const CashierPanel = () => {
  // P-013 fix: shared ConfirmDialog hook replacing window.confirm() calls.
  // The hook returns [confirm, dialogNode]; dialogNode must be rendered once
  // in the component tree (we render it at the end of the JSX below).
  const [confirmRaw, confirmDialog] = useConfirm();
  const confirm = confirmRaw;
  // STRAT#31: useTranslation adapter for confirm/notify i18n.
  const { t: tI18n } = useTranslation();
  const { getStats, getPendingPayments, getPayments, ...paymentsHook } = usePayments();
  // ✅ v2.1: isLoading теперь вычисляется из отдельных loading состояний (см. ниже)

  const datePresets = DATE_PRESETS.map((p) => ({
    ...p,
    label: tI18n(`cashier.range_${p.id}`),
  }));


  // PR-UI-14-3: dialog state machines moved verbatim to
  // ./cashier/useCashierDialogs (12 useState -> 1 useReducer) and
  // ./cashier/useCashierSessionWarning (warning + countdown + redirect).
  const {
    state: dialogs,
    setPaymentSuccess, setPaymentError, clearPaymentFeedback,
    openCancelDialog: openCancelDialogAction,
    closeCancelDialog, resetCancelDialog, setCancelReason,
    openRefundDialog: openRefundDialogAction,
    closeRefundDialog, resetRefundDialog, setRefundAmount, setRefundReason,
    showHourlyStats, closeHourlyChart,
  } = useCashierDialogs();
  const {
    sessionWarning, sessionSecondsLeft, dismissSessionWarning,
  } = useCashierSessionWarning();

  // PR-UI-14-6: search / filter / sort state slices moved verbatim to
  // ./cashier/useCashierSearch, useCashierFilters, useCashierSort —
  // the panel now owns a single view useState (activeTab).
  const {
    query, setQuery, searchFocused, setSearchFocused, debouncedQuery,
  } = useCashierSearch();
  const {
    clinic, selectPreset, status, setStatus,
    dateMode, setDateMode,
    selectedDate, setSelectedDate,
    dateFrom, setDateFrom,
    dateTo, setDateTo,
  } = useCashierFilters();
  const { sortField, sortDir, toggleSort } = useCashierSort();

  // PR-UI-14-3: flattened dialog state bindings (verbatim names, so every
  // handler/JSX reference below keeps reading exactly like before).
  const {
    paymentSuccess, paymentError,
    cancelPaymentContext, cancelDialogOpen, cancelReason,
    refundDialogOpen, refundPaymentId, refundPaymentAmount, refundLimit, refundRequiresSelection, refundAmount, refundReason,
    hourlyStats, showHourlyChart,
  } = dialogs;


  // PR-UI-14-1: data lifecycle (stats/pending/history fetch + pagination +
  // refresh lifecycle) moved verbatim to ./cashier/useCashierWorklistData.
  const {
    payments, appointments, stats,
    statsError, pendingError, historyError,
    pendingLoading, historyLoading,
    currentPage, setCurrentPage, totalPages, totalItems,
    pendingPage, setPendingPage, pendingTotalPages, pendingTotalItems,
    getDateParams, triggerDataReload, bumpRefreshKey,
  } = useCashierWorklistData({
    search: debouncedQuery,
    status,
    dateMode, selectedDate, dateFrom, dateTo,
    paymentsApi: { getStats, getPendingPayments, getPayments },
  });

  const [activeTab, setActiveTab] = useState('pending');
  const showPaymentControls = activeTab !== 'refunds';

  // ✅ УЛУЧШЕНИЕ: Универсальные хуки вместо дублированных состояний
  const paymentModal = useModal();
  const paymentWidget = useModal(false, 'first');

  // PR-UI-14-4: business-action handlers + hotkeys + anti-double-click guard
  // moved verbatim to ./cashier/useCashierActions (13-5 deps-object precedent).
  const {
    processingAction,
    handlePaymentSuccess, handlePaymentError, handlePaymentCancel,
    openPaymentWidget, processPayment, recovery, receiptConfirmed,
    confirmPayment, openCancelDialog, handleCancelPayment,
    exportToCSV, handleRefresh,
    openRefundDialog, handleRefund,
    handlePrintReceipt, loadHourlyStats,
  } = useCashierActions({
    confirm,
    tI18n,
    paymentsApi: paymentsHook,
    worklist: { getDateParams, setPendingPage, bumpRefreshKey, triggerDataReload },
    dialogs: {
      setPaymentSuccess, setPaymentError, clearPaymentFeedback,
      openCancelDialog: openCancelDialogAction,
      resetCancelDialog,
      openRefundDialog: openRefundDialogAction,
      resetRefundDialog,
      showHourlyStats,
    },
    dialogValues: {
      cancelPaymentContext, cancelReason,
      refundPaymentId, refundAmount, refundReason,
    },
    paymentModal,
    paymentWidget,
    selectedDate,
    enableWorklistHotkeys: showPaymentControls,
    exportSearch: debouncedQuery,
    exportStatus: activeTab === 'history' ? status : 'all',
  });


  const historyRows = buildCashierPaymentRows(payments, clinic.timezone);
  const sortedPayments = sortCashierPayments(historyRows, sortField, sortDir);

  const filteredPayments = sortedPayments;


  return (
    <div className="cashier-root">

      <div className="cashier-root-inner">
        <div className="max-w-7xl mx-auto space-y-6">

          <header className="cashier-page-header">
            <h1 className="cashier-page-title">{tI18n('cashier.title')}</h1>
          </header>

          <ErrorBoundary>
            <Card variant="default" padding="small">
              <MacOSTab
                className="cashier-tabs"
                fit
                style={{ marginBottom: 12 }}
                tabs={[
                {
                  id: 'pending',
                  label: tI18n('cashier.tab_pending'),
                  icon: DollarSign,
                  badge: pendingTotalItems > 0 ? pendingTotalItems : undefined
                },
                {
                  id: 'history',
                  label: tI18n('cashier.tab_history'),
                  icon: CreditCard,
                  // UX Audit #3.3: badge с totalItems для консистентности.
                  badge: totalItems > 0 ? totalItems : undefined
                },
                {
                  id: 'refunds',
                  label: tI18n('cashier.tab_refunds'),
                  icon: RefreshCw
                  // UX Audit #3.3: badge для refunds будет добавлен в отдельном PR,
                  // когда RefundRequestsTable будет экспортировать свой count через callback.
                  // Сейчас показ badge без данных вводил бы в заблуждение.
                }]
                }
                activeTab={activeTab}
                onTabChange={(newTab) => {
                  // UX Audit #3.6: сброс пагинации при смене таба.
                  // Раньше: пользователь на табе «История», стр. 5 → переключился
                  // на «Ожидающие» → вернулся → оказался на стр. 5 истории,
                  // хотя ожидал стр. 1 (Nielsen #1 — visibility of system status).
                  setActiveTab(String(newTab));
                  setCurrentPage(1);
                  setPendingPage(1);
                }}
                size="md"
                variant="default" />

              {showPaymentControls && (
                <>
                  {clinic.error && <div role="alert">
                    {tI18n('cashier.load_error_title')} · {clinic.timezone}
                    <button type="button" onClick={clinic.retry}>{tI18n('cashier.retry_load_btn')}</button>
                  </div>}
                  <CashierFiltersCard
                    onPreset={selectPreset}
                    query={query}
                    onQueryChange={setQuery}
                    searchFocused={searchFocused}
                    onSearchFocusedChange={setSearchFocused}
                    showStatusFilter={activeTab === 'history'}
                    status={status}
                    onStatusChange={setStatus}
                    dateMode={dateMode}
                    onDateModeChange={setDateMode}
                    selectedDate={selectedDate}
                    onSelectedDateChange={setSelectedDate}
                    dateFrom={dateFrom}
                    onDateFromChange={setDateFrom}
                    dateTo={dateTo}
                    onDateToChange={setDateTo}
                    datePresets={datePresets}
                    tI18n={tI18n} />

                  <CashierStatsCard
                    isHistoryTab={activeTab === 'history'}
                    stats={stats}
                    statsError={statsError}
                    onRefresh={handleRefresh}
                    onExport={exportToCSV}
                    onHourlyStats={dateMode === 'single' ? loadHourlyStats : undefined}
                    tI18n={tI18n} />
                </>
              )}

              {/* PR-UI-14-5: pending table — verbatim JSX moved to views/CashierPendingTable */}
              {activeTab === 'pending' &&
                <CashierPendingTable
                  timezone={clinic.timezone}
                  filtered={Boolean(debouncedQuery)}
                  appointments={appointments}
                  pendingLoading={pendingLoading}
                  pendingError={pendingError}
                  onRetryLoad={triggerDataReload}
                  pendingPage={pendingPage}
                  onPendingPageChange={setPendingPage}
                  pendingTotalPages={pendingTotalPages}
                  pendingTotalItems={pendingTotalItems}
                  openPaymentWidget={openPaymentWidget}
                  onOpenCashPaymentModal={(appointment) => {
                    paymentModal.openModal(appointment as unknown as null);
                  }}
                  onOpenHistory={() => setActiveTab('history')}
                  tI18n={tI18n} />
              }

              {/* PR-UI-14-5: history table — verbatim JSX moved to views/CashierHistoryTable */}
              {activeTab === 'history' &&
                <CashierHistoryTable
                  filtered={Boolean(debouncedQuery) || status !== 'all'}
                  historyLoading={historyLoading}
                  historyError={historyError}
                  onRetryLoad={triggerDataReload}
                  filteredPayments={filteredPayments}
                  sortField={sortField}
                  sortDir={sortDir}
                  onToggleSort={toggleSort}
                  confirmPayment={confirmPayment}
                  openCancelDialog={openCancelDialog}
                  openRefundDialog={openRefundDialog}
                  handlePrintReceipt={handlePrintReceipt}
                  processingAction={processingAction}
                  currentPage={currentPage}
                  onCurrentPageChange={setCurrentPage}
                  totalPages={totalPages}
                  totalItems={totalItems}
                  tI18n={tI18n} />
              }

              {/* Вкладка Возвраты */}
              {activeTab === 'refunds' &&
                <div className="cashier-section-gap">
                  <RefundRequestsTable onRefresh={handleRefresh} />
                </div>
              }
            </Card>
          </ErrorBoundary>

          {/* PR-UI-14-5: all modal surfaces — verbatim JSX moved to
              views/CashierDialogsLayer (cancel/payment/success/refund/hourly
              dialogs + session warning overlay + confirm dialog node). */}
          <CashierDialogsLayer
            cancelDialogOpen={cancelDialogOpen}
            closeCancelDialog={closeCancelDialog}
            cancelPaymentContext={cancelPaymentContext}
            cancelReason={cancelReason}
            setCancelReason={setCancelReason}
            handleCancelPayment={handleCancelPayment}
            processingAction={processingAction}
            paymentModal={paymentModal}
            processPayment={processPayment}
            recovery={recovery}
            receiptConfirmed={receiptConfirmed}
            paymentWidget={paymentWidget}
            handlePaymentSuccess={handlePaymentSuccess}
            handlePaymentError={handlePaymentError}
            handlePaymentCancel={handlePaymentCancel}
            paymentError={paymentError}
            paymentSuccess={paymentSuccess}
            setPaymentSuccess={setPaymentSuccess}
            refundDialogOpen={refundDialogOpen}
            closeRefundDialog={closeRefundDialog}
            refundPaymentId={refundPaymentId}
            refundLimit={refundLimit}
            refundRequiresSelection={refundRequiresSelection}
            refundPaymentAmount={refundPaymentAmount}
            refundAmount={refundAmount}
            setRefundAmount={setRefundAmount}
            refundReason={refundReason}
            setRefundReason={setRefundReason}
            handleRefund={handleRefund}
            showHourlyChart={showHourlyChart}
            closeHourlyChart={closeHourlyChart}
            hourlyStats={hourlyStats}
            selectedDate={selectedDate}
            sessionWarning={sessionWarning}
            sessionSecondsLeft={sessionSecondsLeft}
            dismissSessionWarning={dismissSessionWarning}
            confirmDialog={confirmDialog}
            tI18n={tI18n} />
        </div>
      </div>
    </div>);

};

export default CashierPanel;
