/**
 * LABH-FE-001 (audit 3886, ledger group «report history and Telegram
 * result notification contract») — fail-first regression for the report
 * history selected-item highlight:
 *
 * `ReportSidebar` passed `activeInstanceId={(typeof activeInstance?.id ===
 * 'number' ? null : undefined)}` — ALWAYS null/undefined — so the history
 * panel's active-report highlight could never appear. The fix passes the
 * real active ID, and the history panel compares IDs through a stable
 * string normalization (numeric vs string) and exposes the current row
 * accessibly via aria-current, not by background color alone.
 *
 * Red-first: on the pre-fix source no row is highlighted even with an open
 * report.
 */
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ThemeProvider } from '@/contexts/ThemeContext';
import i18n from '@/i18n';

import LabReportHistoryPanel from '../LabReportHistoryPanel';

const HISTORY_ITEMS = [
  {
    id: 77,
    patient_id: 444,
    status: 'FINALIZED',
    created_at: '2026-11-05T10:00:00Z',
    patient_snapshot: { full_name: 'SYNTHETIC Пациент А' },
    template: { name: 'ОАК' },
  },
  {
    id: 78,
    patient_id: 445,
    status: 'FINALIZED',
    created_at: '2026-11-05T11:00:00Z',
    patient_snapshot: { full_name: 'SYNTHETIC Пациент Б' },
    template: { name: 'БХ' },
  },
];

function renderPanel(activeInstanceId: string | number | null | undefined) {
  return render(
    <ThemeProvider>
      <LabReportHistoryPanel
        reportHistory={HISTORY_ITEMS as never[]}
        historySeverityFilter="all"
        onSeverityFilterChange={vi.fn()}
        activeInstanceId={activeInstanceId}
        onOpenInstance={vi.fn()}
      />
    </ThemeProvider>
  );
}

function historyRow(patientName: string): HTMLElement {
  const row = screen.getByRole('button', {
    name: new RegExp(`,\\s*${patientName},`),
  });
  return row;
}

describe('LABH-FE-001 — the open report is highlighted in the history', () => {
  it('highlights ONLY the row matching the active report ID (pre-fix: never highlighted)', () => {
    renderPanel(77);

    const row77 = historyRow('SYNTHETIC Пациент А');
    const row78 = historyRow('SYNTHETIC Пациент Б');

    expect(row77.getAttribute('aria-current')).toBe('true');
    expect(row78.getAttribute('aria-current')).toBeNull();

    const activeBg = row77.style.background;
    const inactiveBg = row78.style.background;
    expect(activeBg).not.toBe(inactiveBg);
  });

  it('a string-typed active ID highlights the numeric history row (stable normalization)', () => {
    renderPanel('77');
    expect(historyRow('SYNTHETIC Пациент А').getAttribute('aria-current')).toBe('true');
    expect(historyRow('SYNTHETIC Пациент Б').getAttribute('aria-current')).toBeNull();
  });

  it('no selection highlights nothing', () => {
    renderPanel(null);
    expect(historyRow('SYNTHETIC Пациент А').getAttribute('aria-current')).toBeNull();
    expect(historyRow('SYNTHETIC Пациент Б').getAttribute('aria-current')).toBeNull();
  });
});

describe('Recent report filters and accessible report identity', () => {
  afterEach(async () => {
    await act(async () => { await i18n.changeLanguage('ru'); });
  });

  it('distinguishes a filtered-out result from no saved reports', () => {
    const onSeverityFilterChange = vi.fn();
    const recent = (reports: typeof HISTORY_ITEMS, filter: string) => (
      <ThemeProvider>
        <LabReportHistoryPanel showRecentReportsBrowser recentReports={reports} historySeverityFilter={filter}
          onSeverityFilterChange={onSeverityFilterChange} onOpenInstance={vi.fn()} />
      </ThemeProvider>
    );
    const { rerender } = render(recent(HISTORY_ITEMS, 'all'));
    fireEvent.click(screen.getByRole('button', { name: 'Критические' }));
    expect(onSeverityFilterChange).toHaveBeenCalledWith('critical');
    rerender(recent(HISTORY_ITEMS, 'critical'));
    expect(screen.getByText(i18n.t('queue.history_no_matches'))).toBeVisible();
    expect(screen.getByRole('button', { name: 'Критические', pressed: true })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Все', pressed: false })).toBeVisible();
    rerender(recent([], 'all'));
    expect(screen.getByText(i18n.t('queue.history_no_saved'))).toBeVisible();
  });

  it.each([
    ['ru', 'Без отклонений', 'Критично'], ['en', 'No abnormalities', 'Critical'],
    ['kk', 'Ауытқулар жоқ', 'Критикалық'], ['uz-Latn', 'Og‘ishlar yo‘q', 'Kritik'],
    ['uz-Cyrl', 'Оғишлар йўқ', 'Критик'],
  ])('distinguishes otherwise identical reports in %s and preserves keyboard navigation', async (language, clean, critical) => {
    await act(async () => { await i18n.changeLanguage(language); });
    const onOpenInstance = vi.fn();
    const reports = [
      { ...HISTORY_ITEMS[0], visit_id: 801 },
      { ...HISTORY_ITEMS[0], id: 78, visit_id: 802, critical_findings_count: 1 },
    ];
    render(<ThemeProvider>
      <LabReportHistoryPanel showRecentReportsBrowser recentReports={reports}
        onSeverityFilterChange={vi.fn()} onOpenInstance={onOpenInstance} />
    </ThemeProvider>);
    const first = screen.getByRole('button', { name: /#78/ });
    const second = screen.getByRole('button', { name: /#77/ });
    expect(first).toHaveAccessibleName(new RegExp(critical));
    expect(second).toHaveAccessibleName(new RegExp(clean));
    expect(first).toHaveAccessibleName(/802/);
    expect(second).toHaveAccessibleName(/801/);
    expect(first).toHaveTextContent(new Date(HISTORY_ITEMS[0].created_at).toLocaleString(language));
    first.focus();
    fireEvent.keyDown(first, { key: 'ArrowDown' });
    expect(second).toHaveFocus();
    fireEvent.click(second);
    expect(onOpenInstance).toHaveBeenCalledWith(77);
  });
});
