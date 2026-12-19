import { useEffect, useId, useRef, useState } from 'react';
import { ScanBarcode, Search, SlidersHorizontal } from 'lucide-react';
import { Button, Input } from '../ui/macos';
import { useTranslation } from '../../i18n/useTranslation';
import {
  INITIAL_LAB_WORKLIST_QUERY,
  LAB_WORKLIST_VIEWS,
  type LabWorklistQuery,
  type LabWorklistSort,
  type LabWorklistView,
} from '../../types/features/labWorkspace';

interface Props {
  counts: Record<LabWorklistView, number> | null;
  onChange: (query: LabWorklistQuery) => void;
}

const SEARCH_DELAY_MS = 250;

export default function LabWorklistFilters({ counts, onChange }: Props) {
  const { t } = useTranslation();
  const id = useId();
  const [query, setQuery] = useState<LabWorklistQuery>(INITIAL_LAB_WORKLIST_QUERY);
  const [barcode, setBarcode] = useState('');
  const [scanOpen, setScanOpen] = useState(false);
  const scanInput = useRef<HTMLInputElement | null>(null);
  const queryBeforeScan = useRef<LabWorklistQuery>(INITIAL_LAB_WORKLIST_QUERY);
  const applied = useRef<LabWorklistQuery>(INITIAL_LAB_WORKLIST_QUERY);
  const dateRangeInvalid = Boolean(query.fromDate && query.toDate && query.fromDate > query.toDate);
  const hasFilters = Boolean(
    query.q || query.barcode || query.view !== INITIAL_LAB_WORKLIST_QUERY.view
    || query.sort !== INITIAL_LAB_WORKLIST_QUERY.sort || query.fromDate || query.toDate,
  );

  useEffect(() => {
    if ((dateRangeInvalid && !query.barcode) || query === applied.current) return;
    const searchChanged = query.q !== applied.current.q;
    const timer = window.setTimeout(() => {
      applied.current = query;
      onChange(query.barcode ? {
        view: query.view,
        sort: query.sort,
        q: '',
        barcode: query.barcode,
      } : query);
    }, searchChanged ? SEARCH_DELAY_MS : 0);
    return () => window.clearTimeout(timer);
  }, [dateRangeInvalid, onChange, query]);

  useEffect(() => {
    if (scanOpen) scanInput.current?.focus();
  }, [scanOpen]);

  function openScanner() {
    if (scanOpen) {
      setScanOpen(false);
      setBarcode('');
      if (!query.barcode) setQuery(queryBeforeScan.current);
      return;
    }
    queryBeforeScan.current = query;
    setBarcode('');
    setQuery({ ...query, q: '', barcode: undefined });
    setScanOpen(true);
  }

  function clearBarcodeSearch() {
    setQuery({ ...queryBeforeScan.current, barcode: undefined });
    setBarcode('');
  }

  function clearFilters() {
    setQuery({ ...INITIAL_LAB_WORKLIST_QUERY });
    setBarcode('');
    setScanOpen(false);
  }

  function selectView(view: LabWorklistView) {
    setQuery({ ...query, view, barcode: undefined });
  }

  return (
    <div className="lab-worklist-filters">
      <div className="lab-worklist-search-row">
        {!scanOpen ? (
          <>
            <label className="sr-only" htmlFor={`${id}-search`}>{t('labWorkspace.search')}</label>
            <Input
              id={`${id}-search`}
              className="lab-worklist-search"
              icon={Search}
              type="search"
              autoComplete="off"
              maxLength={120}
              placeholder={t('labWorkspace.search')}
              value={query.q}
              onChange={(event) => setQuery({ ...query, q: event.target.value, barcode: undefined })}
            />
          </>
        ) : (
          <form
            id={`${id}-scan`}
            className="lab-worklist-scan"
            onSubmit={(event) => {
              event.preventDefault();
              const value = barcode.trim();
              if (!value) return;
              setQuery({ ...query, q: '', barcode: value });
              setBarcode('');
              setScanOpen(false);
            }}
          >
            <label className="sr-only" htmlFor={`${id}-barcode`}>{t('labWorkspace.barcode')}</label>
            <Input
              id={`${id}-barcode`}
              ref={scanInput}
              value={barcode}
              maxLength={64}
              autoComplete="off"
              placeholder={t('labWorkspace.barcode')}
              onChange={(event) => setBarcode(event.target.value)}
            />
            <Button type="submit" variant="outline" disabled={!barcode.trim()}>
              {t('labWorkspace.findSpecimen')}
            </Button>
          </form>
        )}
        <Button
          type="button"
          variant={scanOpen ? 'primary' : 'outline'}
          aria-expanded={scanOpen}
          aria-controls={scanOpen ? `${id}-scan` : undefined}
          onClick={openScanner}
        >
          <ScanBarcode size={16} aria-hidden="true" />
          {scanOpen ? t('common.back') : t('labWorkspace.scan')}
        </Button>
      </div>

      {query.barcode && (
        <div className="lab-worklist-scan-status" role="status">
          <span>{t('labWorkspace.barcodeSearch')}</span>
          <code>{query.barcode}</code>
          <Button type="button" variant="ghost" onClick={clearBarcodeSearch}>
            {t('labWorkspace.clearSearch')}
          </Button>
        </div>
      )}

      <div className="lab-worklist-views" role="group" aria-label={t('labWorkspace.scope')}>
        {LAB_WORKLIST_VIEWS.map((view) => (
          <button
            key={view}
            type="button"
            className="lab-worklist-view"
            aria-pressed={query.view === view}
            onClick={() => selectView(view)}
          >
            <span>{t(`labWorkspace.view_${view}`)}</span>
            {counts && <span className="lab-worklist-view-count">{counts[view]}</span>}
          </button>
        ))}
      </div>

      <div className="lab-worklist-secondary-toolbar">
        <label className="lab-worklist-field" htmlFor={`${id}-sort`}>
          <span>{t('queue.sort_label')}</span>
          <select
            id={`${id}-sort`}
            className="macos-input"
            value={query.sort}
            onChange={(event) => setQuery({ ...query, sort: event.target.value as LabWorklistSort, barcode: undefined })}
          >
            <option value="oldest">{t('labWorkspace.sort_oldest')}</option>
            <option value="newest">{t('labWorkspace.sort_newest')}</option>
            <option value="name">{t('queue.sort_name')}</option>
          </select>
        </label>
        <details className="lab-worklist-date-filter">
          <summary><SlidersHorizontal size={15} aria-hidden="true" />{t('labWorkspace.dateRange')}</summary>
          <div className="lab-worklist-date-fields">
            <label className="lab-worklist-field" htmlFor={`${id}-from`}>
              <span>{t('labWorkspace.fromDate')}</span>
              <Input
                id={`${id}-from`}
                type="date"
                value={query.fromDate ?? ''}
                aria-invalid={dateRangeInvalid}
                onChange={(event) => setQuery({ ...query, fromDate: event.target.value || undefined, barcode: undefined })}
              />
            </label>
            <label className="lab-worklist-field" htmlFor={`${id}-to`}>
              <span>{t('labWorkspace.toDate')}</span>
              <Input
                id={`${id}-to`}
                type="date"
                value={query.toDate ?? ''}
                aria-invalid={dateRangeInvalid}
                onChange={(event) => setQuery({ ...query, toDate: event.target.value || undefined, barcode: undefined })}
              />
            </label>
          </div>
          {dateRangeInvalid && <p role="alert">{t('labWorkspace.dateRangeInvalid')}</p>}
        </details>
        {hasFilters && (
          <Button type="button" variant="ghost" onClick={clearFilters}>
            {t('labWorkspace.clearFilters')}
          </Button>
        )}
      </div>
    </div>
  );
}
