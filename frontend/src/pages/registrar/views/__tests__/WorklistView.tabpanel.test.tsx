/**
 * RQ-19 — registrar worklist tabpanel wiring.
 *
 * The registrar worklist region (WorklistView) is the ARIA tabpanel
 * controlled by the department Tabs strip. The tabs publish their button
 * ids via the shared tabButtonIdFor contract (percent-encoded keys —
 * backend queue-profile keys may contain whitespace); the panel's
 * aria-labelledby MUST reference the SAME id.
 *
 * Before RQ-19 the panel pointed at `${activeTab}-tab`, an id no button
 * carried — a dangling IDREF that left the tabpanel unlabelled for screen
 * readers (and, for whitespace-bearing profile keys, an INVALID IDREF).
 * These tests pin the resolved wiring (plan §RQ-19, S-16).
 */
import { fireEvent, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../../api/registrarTabs', () => ({ getRegistrarTabs: vi.fn() }));

vi.mock('../../../../i18n/useTranslation', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('../../../../components/tables/EnhancedAppointmentsTable', () => ({
  default: ({ preferCanonicalQueueNumber, onRowClick }: { preferCanonicalQueueNumber?: boolean; onRowClick?: (row: unknown) => void }) =>
    <div className="mac-table-scroll-wrapper" data-testid="appointments-stub" data-canonical-ticket={String(Boolean(preferCanonicalQueueNumber))}>
      <button onClick={() => onRowClick?.({ id: 9 })}>SYNTHETIC row</button>
    </div>,
}));

vi.mock('../../../../components/ui', () => ({
  AnimatedLoader: { TableSkeleton: () => <div /> },
}));

vi.mock('../../../../components/ui/macos', () => ({
  Button: (props: Record<string, unknown>) => <button {...props} />,
  Badge: (props: Record<string, unknown>) => <span {...props} />,
}));

import WorklistView from '../WorklistView';
import { formatRegistrarDate } from '../../../../utils/dateUtils';
import Tabs, { doctorTabButtonIdFor, tabButtonIdFor } from '../../../../components/navigation/Tabs';
import { getRegistrarTabs } from '../../../../api/registrarTabs';

afterEach(() => cleanup());

beforeEach(() => {
  vi.mocked(getRegistrarTabs).mockReset().mockResolvedValue({ mode: 'configured', version: 1, tabs: [], profile_filters: [] });
});

const baseProps = {
  activeTab: 'cardiology' as string | null,
  currentWorklistLabel: 'Синтетическая кардиология',
  statusFilterLabel: null,
  showCalendar: false,
  historyDate: '2026-09-11',
  today: '2026-09-11',
  selectedDate: '2026-09-11',
  loadedDate: '2026-09-11',
  language: 'ru-RU',
  legacyLanguage: 'ru',
  isMobile: false,
  services: {},
  filteredAppointments: [] as Record<string, unknown>[],
  appointmentsLoading: false,
  dataSource: 'api',
  paginationInfo: { total: 0, hasMore: false, loadingMore: false },
  onActionClick: vi.fn(),
  loadMoreAppointments: vi.fn(),
  onNewAppointment: vi.fn(),
  onEmptyStateCta: vi.fn(),
  tI18n: (key: string) => key,
};

describe('REG-FE-056 — registrar ticket scope', () => {
  it('opts into canonical tickets for visible registrar rows, without changing other table consumers', () => {
    render(<WorklistView {...baseProps} filteredAppointments={[{
      id: 'synthetic-17', patient_fio: 'SYNTHETIC PATIENT', queue_number: 17,
    }]} />);
    expect(screen.getByTestId('appointments-stub')).toHaveAttribute('data-canonical-ticket', 'true');
  });
});

describe('registrar worklist date label', () => {
  it.each([
    ['ru', 'ru-RU'], ['en', 'en-US'], ['kk', 'kk-KZ'],
    ['uz-Latn', 'uz-Latn-UZ'], ['uz-Cyrl', 'uz-Cyrl-UZ'],
    ['uz', 'uz-Latn-UZ'], ['uz-Cyrl-UZ', 'uz-Cyrl-UZ'], ['unknown', 'ru-RU'],
  ])('displays the loaded calendar day in %s', (language, expectedLocale) => {
    const { container, rerender } = render(<WorklistView {...baseProps} language={language} />);
    for (const day of ['2026-09-10', '2026-09-11', '2026-09-12']) {
      rerender(<WorklistView {...baseProps} language={language} loadedDate={day} />);
      const expected = new Intl.DateTimeFormat(expectedLocale, { timeZone: 'UTC' })
        .format(new Date(day + 'T12:00:00Z'));
      expect(container.querySelector('.registrar-workflow-meta')?.textContent).toContain(expected);
    }
  });

  it('labels the verified historical sample date when the URL selected an archive day', () => {
    const { container } = render(<WorklistView
      {...baseProps}
      today="2026-09-11"
      selectedDate="2026-09-11"
      loadedDate="2026-09-10"
      stale
    />);
    const meta = container.querySelector('.registrar-workflow-meta')?.textContent ?? '';
    expect(meta).toContain(formatRegistrarDate('2026-09-10T00:00:00+05:00', 'ru-RU'));
    expect(meta).not.toContain('registrarPanel.today');
  });

  it('uses the today label for a verified current-day sample', () => {
    const { container } = render(<WorklistView
      {...baseProps}
      today="2026-09-11"
      selectedDate="2026-09-11"
      loadedDate="2026-09-11"
    />);
    expect(container.querySelector('.registrar-workflow-meta')?.textContent)
      .toContain('registrarPanel.today');
  });
});

describe('RQ-19 — worklist tabpanel wiring', () => {
  it('panel is the main-content tabpanel; aria-labelledby matches the shared tab-id contract', () => {
    render(<WorklistView {...baseProps} activeTab="cardiology" />);

    const panel = screen.getByRole('tabpanel');
    expect(panel).toHaveAttribute('id', 'main-content');
    expect(panel.getAttribute('aria-labelledby')).toBe(tabButtonIdFor('cardiology'));
    // Clean keys keep the pre-existing `${key}-tab` format.
    expect(panel.getAttribute('aria-labelledby')).toBe('cardiology-tab');
  });

  it('whitespace-bearing tab keys: the labelledby reference stays a valid (whitespace-free) IDREF', () => {
    render(<WorklistView {...baseProps} activeTab="general medicine" />);

    const panel = screen.getByRole('tabpanel');
    const labelledby = panel.getAttribute('aria-labelledby');
    expect(labelledby).toBe(tabButtonIdFor('general medicine'));
    // Defect guard: before RQ-19 this was 'general medicine-tab' — an
    // INVALID IDREF (IDREF values must not contain whitespace).
    expect(labelledby).not.toMatch(/\s/);
  });

  it('Tabs + WorklistView agree: the panel labelledby resolves to the actual selected tab button', async () => {
    vi.mocked(getRegistrarTabs).mockResolvedValueOnce({
      mode: 'configured',
      version: 1,
      tabs: [{
        target_kind: 'profile',
        target_id: 1,
        custom_title: null,
        title: 'ECG',
        title_ru: 'ЭКГ',
        profile_key: 'ecg',
        queue_tags: ['ecg'],
        icon: 'Activity',
        color: 'var(--mac-accent-purple)',
        visible: true,
        available: true,
        reason_code: null,
      }],
      profile_filters: [{ key: 'ecg', title: 'ECG', title_ru: 'ЭКГ', queue_tags: ['ecg'] }],
    });

    render(
      <>
        <Tabs activeTab="ecg" />
        <WorklistView {...baseProps} activeTab="ecg" />
      </>,
    );

    // This contract needs only the backend-owned selected ECG tab.
    await waitFor(() => {
      expect(document.querySelectorAll('.tab-button.department').length).toBe(1);
    });

    const panel = screen.getByRole('tabpanel');
    const labelledby = panel.getAttribute('aria-labelledby') as string;
    const owner = document.getElementById(labelledby);

    // THE RQ-19 assertion: before the fix no element carried this id —
    // the dangling reference left the panel unlabelled.
    expect(owner).not.toBeNull();
    expect(owner).toHaveAttribute('role', 'tab');
    expect(owner).toHaveAttribute('data-tab', 'ecg');
    expect(owner).toHaveAttribute('aria-selected', 'true');
  });

  it('no selection (all-departments view): the panel renders no dangling aria-labelledby', () => {
    render(<WorklistView {...baseProps} activeTab={null} />);

    const panel = screen.getByRole('tabpanel');
    expect(panel.getAttribute('aria-labelledby')).toBeNull();
  });

  it('selected doctor controls the same worklist tabpanel and uses records as its counter unit', async () => {
    vi.mocked(getRegistrarTabs).mockResolvedValueOnce({
      mode: 'configured',
      version: 1,
      tabs: [{
        target_kind: 'doctor',
        target_id: 7,
        custom_title: null,
        title: 'SYNTHETIC Doctor',
        title_ru: null,
        profile_key: null,
        queue_tags: [],
        icon: null,
        color: null,
        visible: true,
        available: true,
        reason_code: null,
      }],
      profile_filters: [],
    });
    render(<>
      <Tabs activeDoctorId={7} />
      <WorklistView {...baseProps} activeTab={null} activeDoctorId={7} currentWorklistLabel="SYNTHETIC Doctor" />
    </>);
    const doctorTab = await screen.findByRole('tab', { name: 'SYNTHETIC Doctor' });
    const panel = screen.getByRole('tabpanel');
    expect(doctorTab.id).toBe(doctorTabButtonIdFor(7));
    expect(panel).toHaveAttribute('aria-labelledby', doctorTab.id);
    expect(doctorTab).toHaveAttribute('aria-selected', 'true');
  });
});

// RQ-20.b (child slice): the active status filter is visible as a badge but
// had NO explicit reset control on the worklist itself (only the Welcome
// quick cards or a manual URL edit cleared it — plan §RQ-20 "действующие
// фильтры видны и сбрасываются явно"). The badge tail hosts a keyboard-
// accessible clear button wired by the panel to the URL-state owner.
describe('RQ-20.b — worklist status filter explicit reset', () => {
  const withFilterProps = {
    ...baseProps,
    statusFilterLabel: 'Ожидает оплаты' as string | null,
  };

  it('active status filter badge exposes an explicit clear control that fires the callback', () => {
    const onClearStatusFilter = vi.fn();
    render(<WorklistView {...withFilterProps} onClearStatusFilter={onClearStatusFilter} />);

    const clearButton = screen.getByRole('button', { name: /common\.reset/ });
    expect(clearButton).toHaveAttribute('aria-label', 'common.reset: Ожидает оплаты');
    clearButton.click();
    expect(onClearStatusFilter).toHaveBeenCalledTimes(1);
  });

  it('no status filter → no clear control', () => {
    render(<WorklistView {...baseProps} statusFilterLabel={null} onClearStatusFilter={vi.fn()} />);

    expect(screen.queryByRole('button', { name: /common\.reset/ })).toBeNull();
  });

  it('no callback provided → no clear control (optional prop compat)', () => {
    render(<WorklistView {...withFilterProps} />);

    expect(screen.queryByRole('button', { name: /common\.reset/ })).toBeNull();
  });
});

// RQ-22 (child slice, F-18): a failed refresh must not silently become a
// "successfully empty" answer. Two display contracts:
// 1) kept rows + stale flag → explicit staleness banner with a retry;
// 2) primary failure (nothing loaded) → error state, NOT the "no matches"
//    empty state that masked the failure before.
describe('RQ-22 — worklist failed-refresh display (S-19)', () => {
  const staleProps = {
    ...baseProps,
    filteredAppointments: [
      { id: 'synthetic-1', patient_fio: 'SYNTHETIC-DEMO' },
    ] as Record<string, unknown>[],
    dataSource: 'api',
    stale: true,
    onRetry: vi.fn(),
  };

  it('stale rows stay visible under an explicit staleness banner with a retry control', () => {
    render(<WorklistView {...staleProps} />);

    // Rows are still rendered (table stub), NOT wiped into an empty state.
    expect(screen.getByTestId('appointments-stub')).toBeInTheDocument();
    // Banner is explicit and retry fires the callback.
    const retry = screen.getByRole('button', { name: /ds_retry/ });
    retry.click();
    expect(staleProps.onRetry).toHaveBeenCalledTimes(1);
  });

  it('no stale flag → no staleness banner (fresh data keeps the clean look)', () => {
    render(<WorklistView {...staleProps} stale={false} />);

    expect(screen.queryByRole('button', { name: /ds_retry/ })).toBeNull();
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('loading overrides the banner (a retry is already in flight)', () => {
    render(<WorklistView {...staleProps} appointmentsLoading />);

    expect(screen.queryByRole('status')).toBeNull();
  });

  it('primary failure: error state with retry instead of the misleading "no matches" empty state', () => {
    render(
      <WorklistView
        {...baseProps}
        filteredAppointments={[]}
        dataSource="error"
        onRetry={vi.fn()}
      />,
    );

    // Before RQ-22 this branch rendered the generic filtered-empty state.
    expect(screen.getByText(/ds_error_message/)).toBeInTheDocument();
    expect(screen.queryByText(/rp_empty_filter_desc/)).toBeNull();
    expect(screen.queryByText(/rp_empty_queue_title/)).toBeNull();
    const retry = screen.getByRole('button', { name: /ds_retry/ });
    retry.click();
  });

  it('empty API answer (dataSource=api, no rows) still shows the genuine empty-queue state', () => {
    render(
      <WorklistView
        {...baseProps}
        filteredAppointments={[]}
        dataSource="api"
        onRetry={vi.fn()}
      />,
    );

    // QW-04 empty state must remain for a REAL empty answer — not the error.
    expect(screen.getByText(/rp_empty_queue_title/)).toBeInTheDocument();
    expect(screen.queryByText(/ds_error_message/)).toBeNull();
  });
});

// RQ-21.a (child slice, F-17): a search / status filter that matches nothing
// used to render the "Очередь пуста" state — the registrar read it as "no
// records today" and could create a duplicate appointment. The panel now
// resolves the SCOPE fact (resolveRegistrarWorklistEmptyScopeKind) and the
// view picks the empty state accordingly:
// - 'filtered-empty' → "no matches" state (search icon family), NOT the
//   empty-queue title/CTA;
// - 'queue-empty' (and the absent-prop default) → the genuine QW-04 state.
describe('RQ-21.a — worklist "no matches" vs empty queue (S-18)', () => {
  it('zero rows with a narrowed scope show the no-matches state, not the empty-queue state', () => {
    render(
      <WorklistView
        {...baseProps}
        filteredAppointments={[]}
        dataSource="api"
        emptyScopeKind="filtered-empty"
      />,
    );

    expect(screen.getByText(/rp_worklist_no_matches/)).toBeInTheDocument();
    expect(screen.getByText(/rp_empty_filter_desc/)).toBeInTheDocument();
    // THE F-17 defect: the empty-queue title and its "create appointment" CTA
    // must NOT appear for a filtered-to-zero answer.
    expect(screen.queryByText(/rp_empty_queue_title/)).toBeNull();
    expect(screen.queryByText(/rp_empty_queue_dept/)).toBeNull();
  });

  it('zero rows with a genuinely empty scope keep the empty-queue state and its CTA', () => {
    render(
      <WorklistView
        {...baseProps}
        filteredAppointments={[]}
        dataSource="api"
        emptyScopeKind="queue-empty"
      />,
    );

    expect(screen.getByText(/rp_empty_queue_title/)).toBeInTheDocument();
    expect(screen.queryByText(/rp_worklist_no_matches/)).toBeNull();
  });

  it('absent emptyScopeKind prop → backward-compatible queue-empty default', () => {
    render(
      <WorklistView
        {...baseProps}
        filteredAppointments={[]}
        dataSource="api"
      />,
    );

    expect(screen.getByText(/rp_empty_queue_title/)).toBeInTheDocument();
    expect(screen.queryByText(/rp_worklist_no_matches/)).toBeNull();
  });
});

// RQ-21.b: show one signed count with units, narrowed scope and pagination.
describe('RQ-21.b — signed worklist counters', () => {
  const tStub = (key: string) => key;

  it('degraded fallback (no counter prop): specific tab rows render with the records unit key', () => {
    render(
      <WorklistView
        {...baseProps}
        activeTab="cardiology"
        filteredAppointments={[{ id: '1' }, { id: '2' }, { id: '3' }] as Record<string, unknown>[]}
        tI18n={tStub}
      />,
    );

    // The header owns the single signed count. The badge only indicates loading.
    expect(screen.getAllByText(/3 registrarPanel\.rp_counter_records/).length).toBe(1);
  });

  it('degraded fallback: all-departments rows render with the PATIENTS unit key (units never mixed)', () => {
    render(
      <WorklistView
        {...baseProps}
        activeTab={null}
        filteredAppointments={[{ id: '1' }, { id: '2' }] as Record<string, unknown>[]}
        tI18n={tStub}
      />,
    );

    expect(screen.getAllByText(/2 registrarPanel\.rp_counter_patients/).length).toBe(1);
    expect(screen.queryByText(/tabs_appointments/)).toBeNull();
  });

  it('panel-provided narrowed descriptor renders the honest «показано N из M» composition', () => {
    render(
      <WorklistView
        {...baseProps}
        activeTab="cardiology"
        filteredAppointments={[{ id: '1' }] as Record<string, unknown>[]}
        counter={{
          unit: 'records', count: 1, scopeCount: 3, narrowed: true, loadedPage: false,
        }}
        tI18n={tStub}
      />,
    );

    // tStub drops options, so the composition is key-level: the header
    // renders the shown_of head (the unit word rides inside its options).
    expect(screen.getAllByText(/rp_counter_shown_of/).length).toBe(1);
  });

  it('loaded page (hasMore) renders the loaded-prefix key — a page is never the total', () => {
    render(
      <WorklistView
        {...baseProps}
        activeTab="cardiology"
        filteredAppointments={[{ id: '1' }] as Record<string, unknown>[]}
        paginationInfo={{ total: 99, hasMore: true, loadingMore: false }}
        tI18n={tStub}
      />,
    );

    expect(screen.getAllByText(/rp_counter_loaded/).length).toBe(1);
  });

  it('loading badge keeps the loading label; the header meta keeps its (pre-slice) counter line', () => {
    render(
      <WorklistView
        {...baseProps}
        activeTab="cardiology"
        appointmentsLoading
        tI18n={tStub}
      />,
    );

    expect(screen.getByText(/registrarPanel\.loading/)).toBeInTheDocument();
    // Preserved pre-slice behavior: the header meta line still carries the
    // signed counter (now unit-correct) while the badge shows loading.
    expect(screen.getAllByText(/rp_counter_records/).length).toBe(1);
  });
});

it('opens Preview on row activation and resets horizontal position on a department switch', () => {
  const onActionClick = vi.fn();
  const props = { ...baseProps, onActionClick, isMobile: true, filteredAppointments: [{ id: 9 }] };
  const { rerender } = render(<WorklistView {...props} />);
  const scroller = screen.getByTestId('appointments-stub');
  scroller.scrollLeft = 450;
  fireEvent.click(screen.getByRole('button', { name: 'SYNTHETIC row' }));
  expect(onActionClick).toHaveBeenCalledWith('view', { id: 9 });
  rerender(<WorklistView {...props} activeTab="lab" />);
  expect(scroller.scrollLeft).toBe(0);
});
