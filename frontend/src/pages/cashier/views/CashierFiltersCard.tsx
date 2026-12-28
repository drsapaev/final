import { Search } from 'lucide-react';
import type { CashierTranslationFn } from '../cashierPaymentContracts';

export interface CashierDatePreset {
  id: string;
  label: string;
  getRange: () => { from: string; to: string };
}

interface CashierFiltersCardProps {
  query: string;
  onQueryChange: (value: string) => void;
  searchFocused: boolean;
  onSearchFocusedChange: (focused: boolean) => void;
  /** Status filter renders only on the history tab (redundant on pending). */
  showStatusFilter: boolean;
  status: string;
  onStatusChange: (value: string) => void;
  dateMode: string;
  onDateModeChange: (value: string) => void;
  selectedDate: string;
  onSelectedDateChange: (value: string) => void;
  dateFrom: string;
  onDateFromChange: (value: string) => void;
  dateTo: string;
  onDateToChange: (value: string) => void;
  datePresets: CashierDatePreset[];
  tI18n: CashierTranslationFn;
}

const CashierFiltersCard = ({
  query, onQueryChange,
  searchFocused, onSearchFocusedChange,
  showStatusFilter, status, onStatusChange,
  dateMode, onDateModeChange,
  selectedDate, onSelectedDateChange,
  dateFrom, onDateFromChange,
  dateTo, onDateToChange,
  datePresets,
  tI18n,
}: CashierFiltersCardProps) => (
  <div className="cashier-filter-row">
      <div className="cashier-search-wrap">
        <Search className="cashier-search-icon" aria-hidden="true" />
        <input
          type="search"
          id="cashier-search-input"
          aria-label={tI18n('cashier.search_aria')}
          value={query}
          onChange={(e) => onQueryChange(e.target.value)}
          onFocus={() => onSearchFocusedChange(true)}
          onBlur={() => onSearchFocusedChange(false)}
          className="cashier-text-sm cashier-text-primary"
          placeholder={tI18n('cashier.search_placeholder')}
          title={tI18n('cashier.search_title')} />
        {searchFocused && !query && (
          <div className="cashier-search-hint" role="status" aria-live="polite">
            <span className="cashier-search-hint-label">{tI18n('cashier.search_hint_label')}</span>
            <code className="cashier-search-hint-code">{tI18n('cashier.search_example_name')}</code>
            <code className="cashier-search-hint-code">patient:123</code>
            <code className="cashier-search-hint-code">+99890...</code>
          </div>
        )}
      </div>

      {/* Статус — показывается только на табе истории платежей.
          На табе «Ожидающие оплаты» статус заведомо = pending,
          поэтому фильтр избыточен (закон Хика — убираем лишний выбор). */}
      {showStatusFilter && (
        <select
          value={status}
          onChange={(e) => onStatusChange(e.target.value)}
          aria-label={tI18n('cashier.filter_status')}
          className="cashier-text-sm cashier-text-primary">
          <option value="all">{tI18n('cashier.all_statuses')}</option>
          <option value="paid">{tI18n('cashier.status_paid')}</option>
          <option value="partial">{tI18n('cashier.status_partial')}</option>
          <option value="pending">{tI18n('cashier.status_pending')}</option>
          <option value="cancelled">{tI18n('cashier.status_cancelled')}</option>
          <option value="refunded">{tI18n('cashier.status_refunded')}</option>
        </select>
      )}

      <div className="cashier-date-mode">
        <button type="button" aria-pressed={dateMode === 'single'} onClick={() => onDateModeChange('single')}>
          {tI18n('cashier.single_date')}
        </button>
        <button type="button" aria-pressed={dateMode === 'range'} onClick={() => onDateModeChange('range')}>
          {tI18n('cashier.date_mode_range')}
        </button>
      </div>

      {dateMode === 'single' ? (
        <input type="date" value={selectedDate} onChange={e => onSelectedDateChange(e.target.value)}
          aria-label={tI18n('cashier.filter_date_single_aria')} />
      ) : (
        <div className="cashier-date-range">
          <input type="date" value={dateFrom} onChange={e => onDateFromChange(e.target.value)}
            aria-label={tI18n('cashier.filter_date_from_aria')} />
          <span aria-hidden="true">—</span>
          <input type="date" value={dateTo} onChange={e => onDateToChange(e.target.value)}
            aria-label={tI18n('cashier.filter_date_to_aria')} />
        </div>
      )}

      <div className="cashier-presets" role="group"
        aria-label={tI18n(dateMode === 'single' ? 'cashier.date_preset_aria' : 'cashier.date_range_preset_aria')}>
        {datePresets.map(preset => (
          <button type="button" key={preset.id} onClick={() => {
            const { from, to } = preset.getRange();
            if (from === to) {
              onDateModeChange('single');
              onSelectedDateChange(to);
            } else {
              onDateModeChange('range');
              onDateFromChange(from);
              onDateToChange(to);
            }
          }}>
            {preset.label}
          </button>
        ))}
      </div>
  </div>
);

export default CashierFiltersCard;
