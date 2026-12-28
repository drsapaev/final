import { AppError, Button } from '../../../components/ui/macos';
import { formatUZS } from '../../../utils/formatCurrency';
import type { CashierStatsSnapshot } from '../useCashierWorklistData';
import type { CashierTranslationFn } from '../cashierPaymentContracts';

interface CashierStatsCardProps {
  /** Metrics switch shape by tab (history shows the full grid). */
  isHistoryTab: boolean;
  stats: CashierStatsSnapshot | null;
  /** CSH-FE-001: last stats-read failure (null = last load succeeded).
   * The previous snapshot stays visible under a warning banner — its
   * values are stale/unknown, not server-confirmed zeros. */
  statsError?: string | null;
  onRefresh: () => void;
  onExport: () => void;
  onHourlyStats?: () => void;
  tI18n: CashierTranslationFn;
}

/**
 * CSH-FE-036 P2 (PR 3830 review, comment 4439005298): a MISSING stats
 * field is not a zero. On a rolling frontend/backend deploy this frontend
 * may be served by an older /cashier/stats without refunded_amount /
 * net_* — formatUZS(undefined) would render a fake «0 сум» that
 * misreports real receipts. An absent value renders as «—» (no data);
 * a real zero reported by the current API still renders as «0 сум».
 */
const formatMoneyOrDash = (value: number | string | undefined | null): string => {
  // FastAPI serializes Decimal as a string. Older responses used numbers.
  if (typeof value === 'number') return Number.isFinite(value) ? formatUZS(value) : '—';
  if (typeof value !== 'string' || !/^-?\d+(?:\.\d+)?$/.test(value)) return '—';
  return Number.isFinite(Number(value)) ? formatUZS(value) : '—';
};

const CashierStatsCard = ({ isHistoryTab, stats, statsError, onRefresh, onExport, onHourlyStats, tI18n }: CashierStatsCardProps) => {
  return (
    <div className="cashier-summary">
        {statsError !== null && statsError !== undefined &&
        (
        <AppError
          severity="warning"
          title={tI18n('cashier.stats_load_error_title')}
          description={[statsError, stats && tI18n('cashier.stats_stale_note')].filter(Boolean).join(' ')}
          action={
            <Button size="small" variant="outline" onClick={onRefresh}>
              {tI18n('cashier.retry_load_btn')}
            </Button>
          }
          className="cashier-mb-4"
        />
        )}
      <div className={isHistoryTab ? "cashier-stats-grid" : "cashier-pending-summary"}>
          {isHistoryTab ?
          <>
              <div className="cashier-text-center">
                <div className="cashier-stat-num cashier-stat-accent">
                  {formatMoneyOrDash(stats?.total_amount)}
                </div>
                <div className="cashier-stat-cap">
                  {tI18n('cashier.total_period')}
                </div>
              </div>
              <div className="cashier-text-center">
                <div className="cashier-stat-num cashier-stat-green">
                  {formatMoneyOrDash(stats?.cash_amount)}
                </div>
                <div className="cashier-stat-cap">
                  {tI18n('cashier.method_cash')}
                </div>
              </div>
              <div className="cashier-text-center">
                <div className="cashier-stat-num cashier-stat-blue">
                  {formatMoneyOrDash(stats?.card_amount)}
                </div>
                <div className="cashier-stat-cap">
                  {tI18n('cashier.method_card')}
                </div>
              </div>
              {/* CSH-FE-036 (PR 3813 follow-up): обе финансовые величины —
                  возвраты и поступления за вычетом возвратов — рядом с
                  валовыми; смысл существующих плиток не меняется молча.
                  P2 (4439005298): отсутствующее поле ≠ ноль — старый API
                  без net-полей получает «—», а не ложный «0 сум». */}
              <div className="cashier-text-center">
                <div className="cashier-stat-num cashier-stat-danger">
                  {formatMoneyOrDash(stats?.refunded_amount)}
                </div>
                <div className="cashier-stat-cap">
                  {tI18n('cashier.refunded_total')}
                </div>
              </div>
              <div className="cashier-text-center">
                <div className="cashier-stat-num cashier-stat-green">
                  {formatMoneyOrDash(stats?.net_total_amount)}
                </div>
                <div className="cashier-stat-cap">
                  {tI18n('cashier.net_total')}
                </div>
              </div>
              <div className="cashier-text-center">
                <div className="cashier-stat-num cashier-stat-purple">
                  {stats?.paid_count ?? '—'}
                </div>
                <div className="cashier-stat-cap">
                  {tI18n('cashier.status_paid')}
                </div>
              </div>
              {stats && stats.cancelled_count > 0 &&
            <div className="cashier-text-center">
                  <div className="cashier-stat-num cashier-stat-danger">
                    {stats.cancelled_count}
                  </div>
                  <div className="cashier-stat-cap">
                    {tI18n('cashier.cancelled_count')}
                  </div>
                </div>
            }
            </> :

          <div className="cashier-pending-metric">
              <div className="cashier-stat-num-lg cashier-stat-orange">
                {formatMoneyOrDash(stats?.pending_amount)}
              </div>
              <div className="cashier-stat-cap-base">
                {stats
                  ? tI18n('cashier.pending_count_caption', { count: stats.pending_count })
                  : tI18n('cashier.pending_payment_badge')}
              </div>
            </div>
          }
        </div>

        <div className="cashier-toolbar-actions">
          <Button
            size="small"
            variant="outline"
            onClick={onRefresh}
            title={tI18n('cashier.refresh_title')}>

            {tI18n('cashier.refresh_btn')}
          </Button>
          <Button
            size="small"
            variant="outline"
            onClick={onExport}
            title={tI18n('cashier.export_title')}>

            {tI18n('cashier.export_btn')}
          </Button>
          {onHourlyStats && (
            <Button size="small" variant="outline" onClick={onHourlyStats} title={tI18n('cashier.hourly_stats_title')}>
              {tI18n('cashier.analytics_btn')}
            </Button>
          )}
        </div>
    </div>
  );
};

export default CashierStatsCard;
