/**
 * PR-UI-14-1: cashier worklist data lifecycle.
 *
 * Verbatim move of the data-fetch/pagination/statistics slice from
 * src/pages/CashierPanel.tsx (main `d5b339309`) — behavior-preserving
 * decomposition per the PR-UI-13 registrar pattern (13-1 precedent:
 * useRegistrarWorklistData). No logic changes.
 *
 * Owns:
 *  - server data: stats / pending appointments / payment history
 *  - per-section loading flags (v2.1: pendingLoading + historyLoading)
 *  - server-side pagination for both tabs + page-reset-on-filter-change
 *  - refreshKey force-reload lifecycle + triggerDataReload / bumpRefreshKey
 *
 * Inputs (owned by the panel filter layer):
 *  - search (debounced query), status filter, date mode/range values
 *  - the three read-only getters of usePayments (single SSOT call site
 *    stays in the panel; this hook never mutates payments state)
 */

import { useCallback, useEffect, useState } from 'react';

import logger from '../../utils/logger';
import { getErrorMessage } from '../../utils/type-guards';
import type { Appointment } from '../../types/domain/clinic';
import type { UsePaymentsReturn } from '../../hooks/usePayments';

// ✅ УЛУЧШЕНИЕ: Статистика из API (shape moved verbatim from CashierPanel).
// CSH-FE-036 (#3813 follow-up): BOTH financial semantics are exposed —
// total/cash/card stay gross; refunded_amount + net_* carry the same
// period net of refunds. pending_amount has been net since CSH-FE-028.
//
// P2 (PR 3830 review, comment 4439005298): the CSH-FE-036 fields are
// OPTIONAL — during a rolling frontend/backend deploy the frontend may
// talk to an older /cashier/stats that does not return them. The payload
// is stored verbatim and zeros are never invented: an absent key stays
// `undefined` so CashierStatsCard renders «—» instead of a fake 0.
export interface CashierStatsSnapshot {
  total_amount: number | string;
  cash_amount: number | string;
  card_amount: number | string;
  /** Refunds inside the gross set; present only on the post-CSH-FE-036 API. */
  refunded_amount?: number | string;
  /** Net receipts (total − refunds); present only on the post-CSH-FE-036 API. */
  net_total_amount?: number | string;
  /** Net cash; present only on the post-CSH-FE-036 API. */
  net_cash_amount?: number | string;
  /** Net card; present only on the post-CSH-FE-036 API. */
  net_card_amount?: number | string;
  pending_count: number;
  pending_amount: number | string;
  paid_count: number;
  cancelled_count: number;
  [k: string]: unknown;
}

interface CashierStatsLoad {
  from: string;
  to: string;
  snapshot: CashierStatsSnapshot | null;
  error: string | null;
}

export interface UseCashierWorklistDataParams {
  /** Debounced search query from the filter layer. */
  search: string;
  /** History-tab status filter ('all' means no filter). */
  status: string;
  /** Date filter inputs (panel-owned; used to compute request date params). */
  dateMode: string;
  selectedDate: string;
  dateFrom: string;
  dateTo: string;
  /** Read-only usePayments getters (single usePayments() call site = panel). */
  paymentsApi: Pick<UsePaymentsReturn, 'getStats' | 'getPendingPayments' | 'getPayments'>;
}

export const useCashierWorklistData = ({
  search,
  status,
  dateMode,
  selectedDate,
  dateFrom,
  dateTo,
  paymentsApi,
}: UseCashierWorklistDataParams) => {
  const { getStats, getPendingPayments, getPayments } = paymentsApi;

  const [payments, setPayments] = useState<Record<string, unknown>[]>([]);
  const [appointments, setAppointments] = useState<Appointment[]>([]);
  const [loadedPendingScope, setLoadedPendingScope] = useState('');
  const [loadedHistoryScope, setLoadedHistoryScope] = useState('');

  // ✅ УЛУЧШЕНИЕ: Пагинация для истории платежей (Server-side)
  const [currentPage, setCurrentPage] = useState(1);
  const [totalPages, setTotalPages] = useState(1);
  const [totalItems, setTotalItems] = useState(0);
  const itemsPerPage = 20;

  // ✅ v2.0: Пагинация для ожидающих оплаты
  const [pendingPage, setPendingPage] = useState(1);
  const [pendingTotalPages, setPendingTotalPages] = useState(1);
  const [pendingTotalItems, setPendingTotalItems] = useState(0);

  // ✅ УЛУЧШЕНИЕ: Ключ для принудительного обновления данных
  const [refreshKey, setRefreshKey] = useState(0);

  const [statsLoad, setStatsLoad] = useState<CashierStatsLoad | null>(null);

  // Вычисляем параметры даты для запроса
  const getDateParams = useCallback(() => {
    if (dateMode === 'single') {
      return {
        date_from: selectedDate,
        date_to: selectedDate
      };
    } else {
      return {
        date_from: dateFrom,
        date_to: dateTo
      };
    }
  }, [dateMode, selectedDate, dateFrom, dateTo]);
  const { date_from: statsFrom, date_to: statsTo } = getDateParams();
  const pendingScope = JSON.stringify([statsFrom, statsTo, search, pendingPage]);
  const historyScope = JSON.stringify([statsFrom, statsTo, search, status, currentPage]);
  const activeStats = statsLoad?.from === statsFrom && statsLoad.to === statsTo ? statsLoad : null;

  // Load Data Effect
  // ✅ v2.1: Отдельные loading состояния для каждой секции
  const [pendingLoading, setPendingLoading] = useState(false);
  const [historyLoading, setHistoryLoading] = useState(false);

  // CSH-FE-001/002: per-section failure truthfulness + stale-response
  // guards. Each effect owns a local `active` flag (the React-docs
  // "ignore stale results" pattern): the cleanup flips it on every dep
  // change and on unmount, so any response landing after its request was
  // superseded (date/search/page/refresh change or unmount) is dropped
  // BEFORE touching state.
  //
  // CSH-FE-001: a failed read is NOT a confirmed empty. The last error per
  // section is exposed (null = the last load succeeded, possibly empty);
  // rows/snapshots from the last successful load are KEPT so the views can
  // render a stale-data banner instead of a fake «no pending payments» /
  // «empty history» state. Backend stays the SSOT; nothing is invented.
  const [pendingError, setPendingError] = useState<string | null>(null);
  const [historyError, setHistoryError] = useState<string | null>(null);

  // ✅ v2.1: ОПТИМИЗАЦИЯ - Загрузка статистики (только при изменении дат)
  useEffect(() => {
    let active = true; // CSH-FE-002: drop responses of superseded/unmounted loads
    const saveFailure = (error: string) => {
      setStatsLoad((previous) => ({
        from: statsFrom,
        to: statsTo,
        // Keep a stale snapshot only for a retry of the same period.
        snapshot: previous?.from === statsFrom && previous.to === statsTo ? previous.snapshot : null,
        error,
      }));
    };
    const loadStats = async () => {
      logger.log('Loading stats with params:', { date_from: statsFrom, date_to: statsTo });

      try {
        const statsResult = await getStats({
          date_from: statsFrom || undefined,
          date_to: statsTo || undefined
        });
        if (!active) return; // superseded/unmounted
        if (statsResult.success && statsResult.data) {
          setStatsLoad({
            from: statsFrom, to: statsTo,
            snapshot: statsResult.data as CashierStatsSnapshot, error: null,
          });
        } else {
          saveFailure(statsResult.error ?? '');
        }
      } catch (error: unknown) {
        if (!active) return;
        logger.error('Error loading stats:', error);
        saveFailure(getErrorMessage(error));
      }
    };

    loadStats();
    return () => { active = false; };
  }, [statsFrom, statsTo, refreshKey, getStats]);

  // ✅ v2.1: ОПТИМИЗАЦИЯ - Загрузка pending payments (только при изменении pendingPage)
  useEffect(() => {
    let active = true; // CSH-FE-002: drop responses of superseded/unmounted loads
    const loadPending = async () => {
      const { date_from, date_to } = getDateParams();
      logger.info('Loading pending payments:', { date_from, date_to, page: pendingPage });

      setPendingLoading(true);
      try {
        const pendingResult = await getPendingPayments({
          date_from: date_from || undefined,
          date_to: date_to || undefined,
          search: search || undefined,
          page: pendingPage,
          size: itemsPerPage
        });

        if (!active) return; // superseded/unmounted

        if (pendingResult.success && !matchesPatientScope(search, pendingResult.data)) {
          setPendingError(''); // The table supplies the localized load error.
        } else if (pendingResult.success) {
          const appointmentsData = Array.isArray(pendingResult.data) ? pendingResult.data : [];
          setLoadedPendingScope(pendingScope);
          setAppointments(appointmentsData as Appointment[]);
          setPendingError(null);

          if (pendingResult.pagination) {
            setPendingTotalPages(pendingResult.pagination.pages);
            setPendingTotalItems(pendingResult.pagination.total);
          }
        } else {
          logger.warn('Error loading pending payments:', pendingResult.error);
          // CSH-FE-001: keep the previously loaded rows — clearing them
          // would present a server outage as «no pending payments».
          setPendingError(typeof pendingResult.error === 'string' ? pendingResult.error : '');
        }
      } catch (error: unknown) {
        if (!active) return;
        logger.error('Error loading pending payments:', error);
        setPendingError(getErrorMessage(error));
      }
      setPendingLoading(false);
    };

    loadPending();
    return () => { active = false; };
  }, [pendingScope, pendingPage, search, getDateParams, refreshKey, getPendingPayments]);

  // ✅ v2.1: ОПТИМИЗАЦИЯ - Загрузка истории платежей (только при изменении currentPage)
  useEffect(() => {
    let active = true; // CSH-FE-002: drop responses of superseded/unmounted loads
    const loadHistory = async () => {
      const { date_from, date_to } = getDateParams();
      logger.info('Loading payment history:', { date_from, date_to, page: currentPage, status });

      setHistoryLoading(true);
      try {
        const paymentsResult = await getPayments({
          date_from: date_from || undefined,
          date_to: date_to || undefined,
          search: search || undefined,
          status: status !== 'all' ? status : undefined,
          page: currentPage,
          size: itemsPerPage
        });

        if (!active) return; // superseded/unmounted

        if (paymentsResult.success && !matchesPatientScope(search, paymentsResult.data)) {
          setHistoryError('');
        } else if (paymentsResult.success) {
          const paymentsData = Array.isArray(paymentsResult.data) ? paymentsResult.data : [];
          setLoadedHistoryScope(historyScope);
          setPayments(paymentsData as Record<string, unknown>[]);
          setHistoryError(null);

          if (paymentsResult.pagination) {
            setTotalPages(paymentsResult.pagination.pages);
            setTotalItems(paymentsResult.pagination.total);
          } else {
            setTotalPages(1);
            setTotalItems(paymentsData.length);
          }
        } else {
          logger.warn('Error loading payment history:', paymentsResult.error);
          // CSH-FE-001: keep the previously loaded rows and pagination —
          // clearing them would present a server outage as «empty history».
          setHistoryError(typeof paymentsResult.error === 'string' ? paymentsResult.error : '');
        }
      } catch (error: unknown) {
        if (!active) return;
        logger.error('Error loading payment history:', error);
        setHistoryError(getErrorMessage(error));
      }
      setHistoryLoading(false);
    };

    loadHistory();
    return () => { active = false; };
  }, [historyScope, currentPage, search, status, getDateParams, refreshKey, getPayments]);

  // Reset page when date or search changes
  useEffect(() => {
    setCurrentPage(1);
    setPendingPage(1);
  }, [dateMode, selectedDate, dateFrom, dateTo, search]);

  useEffect(() => setCurrentPage(1), [status]);

  const triggerDataReload = useCallback(() => {
    setCurrentPage(1);
    setPendingPage(1);
    setRefreshKey((prev) => prev + 1);
  }, []);

  // PR-UI-14-1: narrow refresh primitives previously inlined in the panel —
  // processPayment() does setPendingPage(1) + setRefreshKey(+1) WITHOUT the
  // history page reset that triggerDataReload performs; confirmPayment()
  // bumps refreshKey only. Exposed separately to keep call sites verbatim.
  const bumpRefreshKey = useCallback(() => {
    setRefreshKey((prev) => prev + 1);
  }, []);

  return {
    // server data
    // A failed refresh may keep data only within the same search, period, status and page.
    payments: loadedHistoryScope === historyScope ? payments : [],
    appointments: loadedPendingScope === pendingScope ? appointments : [],
    stats: activeStats?.snapshot ?? null,
    // CSH-FE-001: per-section read failures (null = last load succeeded;
    // a string — possibly empty — means the last load FAILED and the rows/
    // snapshot above are the kept previous sample, not fresh data)
    statsError: activeStats?.error ?? null,
    pendingError,
    historyError,
    // loading flags
    pendingLoading,
    historyLoading,
    // history pagination
    currentPage,
    setCurrentPage,
    totalPages: loadedHistoryScope === historyScope ? totalPages : 1,
    totalItems: loadedHistoryScope === historyScope ? totalItems : 0,
    // pending pagination
    pendingPage,
    setPendingPage,
    pendingTotalPages: loadedPendingScope === pendingScope ? pendingTotalPages : 1,
    pendingTotalItems: loadedPendingScope === pendingScope ? pendingTotalItems : 0,
    // refresh lifecycle
    getDateParams,
    triggerDataReload,
    bumpRefreshKey,
  };
};

function matchesPatientScope(search: string, rows: unknown): boolean {
  if (!search.startsWith('patient:')) return true;
  const id = search.slice('patient:'.length);
  return /^[1-9]\d*$/.test(id) && Array.isArray(rows) &&
    rows.every(row => String(row?.patient_id) === id);
}
