/**
 * LABQ-FE-001 / LABQ-FE-002 (audit 3886, ledger group «laboratory queue
 * pagination and card interaction») — fail-first regressions for the
 * LabPanel queue pagination ownership:
 *
 * **LABQ-FE-001 (P1):** a load-more page launched against queue snapshot A
 * (offset = A's page size) must not append into a snapshot B that a
 * refresh installed while A's page was still in flight. The guard is an
 * epoch/generation check — the request mock resolves despite `abort()`,
 * so AbortController cancellation alone cannot enforce ownership.
 *
 * **LABQ-FE-002 (P2):** the aborted/outdated request's `finally` must not
 * clear the newer request's loading state — while the newer refresh is
 * still pending, the skeleton must stay visible.
 *
 * Red-first: on the pre-fix source the stale page is appended into the
 * refreshed snapshot (duplicated/foreign rows, offset no longer describes
 * a coherent page), and the aborted request's finally clears the newer
 * request's loading flag.
 */
import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import { ThemeProvider } from '../../contexts/ThemeContext';
import i18n from '../../i18n';
import { LabDirtyGuardProvider } from '../../components/laboratory/LabDirtyGuardContext';

const listQueueTodayMock = vi.hoisted(() => vi.fn());
const listWorklistMock = vi.hoisted(() => vi.fn(async (_query: unknown, _options?: { cursor?: string }): Promise<unknown> => {
  throw Object.assign(new Error('Worklist unavailable'), { status: 404 });
}));
const forceRefreshTokenMock = vi.hoisted(() => vi.fn());

vi.mock('../../api/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../api/client')>();
  return {
    ...actual,
    forceRefreshToken: forceRefreshTokenMock,
  };
});

vi.mock('../../api/labReporting', () => ({
  labReportingApi: {
    listQueueToday: listQueueTodayMock,
    listWorklist: listWorklistMock,
    listTemplates: vi.fn(async () => ({ entries: [{ id: 5, name: 'Rule Demo' }], total: 1 })),
    resolveTemplateOptions: vi.fn(async () => ({
      visit_id: 601,
      service_codes: ['svc-101'],
      allowed_templates: [],
      default_template: null,
      unmapped_service_codes: [],
      resolution_mode: 'mapped',
    })),
    listInstances: vi.fn(async () => ({ entries: [], total: 0 })),
    getInstance: vi.fn(async () => ({})),
    createInstance: vi.fn(),
    updateInstance: vi.fn(),
    bulkSaveValues: vi.fn(),
    finalize: vi.fn(),
    revise: vi.fn(),
    markPrinted: vi.fn(),
    downloadPdf: vi.fn(async () => ({ blob: new Blob(), url: '' })),
  },
}));

vi.mock('../../services/print', () => ({
  printService: { printLabResults: vi.fn() },
}));

// Test double: plain cards (the real virtualizer measures through rAF) with
// an explicit load-more trigger; ownership assertions do not depend on it.
vi.mock('../../components/laboratory/VirtualizedQueueList', () => ({
  default: ({ appointments, selectedAppointment, onOpenAppointment, onLoadMore }: {
    appointments: Array<Record<string, unknown>>;
    selectedAppointment?: Record<string, unknown> | null;
    onOpenAppointment: (appointment: Record<string, unknown>) => void;
    onLoadMore?: () => void;
  }) => (
    <div className="lqw-virtualized-list" data-testid="vql"
      data-selected-patient={String(selectedAppointment?.patient_id ?? '')}
      data-selected-visit={String(selectedAppointment?.visit_id ?? '')}>
      {appointments.map((appointment) => (
        <div
          key={JSON.stringify([appointment.id, appointment.patient_id, appointment.visit_id, appointment.appointment_id])}
          data-testid={`vql-row-${appointment.id}`}
          role="button"
          tabIndex={0}
          onClick={() => onOpenAppointment(appointment)}
          onKeyDown={() => undefined}
        >
          {String(appointment.patient_fio ?? '')}
        </div>
      ))}
      {typeof onLoadMore === 'function' && (
        <button data-testid="vql-load-more" type="button" onClick={() => onLoadMore()}>
          load more
        </button>
      )}
    </div>
  ),
}));

class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}
(globalThis as Record<string, unknown>).ResizeObserver = ResizeObserverStub;

import LabPanel from '../LabPanel';

const rows = (prefix: string, from: number, count: number) =>
  Array.from({ length: count }, (_, i) => ({
    id: from + i,
    appointment_id: `appt-${from + i}`,
    patient_id: from + i,
    patient_fio: `${prefix}-ROW-${i + 1}`,
    patient_phone: '',
    status: 'waiting',
    report_instance_id: null,
    services: [],
    service_codes: [],
    service_details: [],
  }));

// Snapshot B: 10 rows, more available (total 25).
const SNAP_B_PAGE1 = rows('B', 1001, 10);
// A's second page (launched at offset 10 against snapshot B's list length).
const STALE_PAGE = rows('A', 3001, 5);
// Snapshot C (after refresh): 8 rows, nothing more (total 8).
const SNAP_C = rows('C', 2001, 8);

function abortLikeError(): Error {
  return Object.assign(new Error('The operation was aborted'), { name: 'AbortError' });
}

const settle = async () => {
  for (let i = 0; i < 10; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
};

const skeletonVisible = () => document.querySelector('.lqw-skeleton') !== null;

it('refreshes the loaded worklist depth with fresh cursors before replacing queue rows', async () => {
  const firstPage = rows('FIRST', 1001, 50);
  const secondPage = rows('SECOND', 1051, 50);
  const refreshedSecondPage = rows('REFRESHED-SECOND', 1051, 50);
  const page = (entries: typeof firstPage, nextCursor: string) => ({
    entries,
    total: 125,
    counts: { actionable: 125, today: 125, overdue: 0, awaiting_specimen: 0, in_review: 0, ready: 0 },
    date: '2026-11-24',
    timezone: 'Asia/Tashkent',
    next_cursor: nextCursor,
  });
  let finishRefreshPage: () => void = () => { throw new Error('Refresh did not request the loaded depth'); };
  listWorklistMock
    .mockResolvedValueOnce(page(firstPage, 'initial-second-page'))
    .mockResolvedValueOnce(page(secondPage, 'initial-third-page'))
    .mockResolvedValueOnce(page(firstPage, 'refresh-second-page'))
    .mockImplementationOnce(() => new Promise((resolve) => {
      finishRefreshPage = () => resolve(page(refreshedSecondPage, 'refresh-third-page'));
    }));

  render(
    <MemoryRouter initialEntries={['/lab?tab=queue']}>
      <ThemeProvider>
        <LabDirtyGuardProvider>
          <LabPanel />
        </LabDirtyGuardProvider>
      </ThemeProvider>
    </MemoryRouter>,
  );
  await settle();
  const queueLabel = i18n.t('labWorkspace.title');
  const queueTab = screen.getByRole('tab', { name: `${queueLabel} 125` });
  expect(queueTab).toHaveAccessibleDescription(i18n.t('misc.lp_tab_label_statuscounters_tab', { label: queueLabel, id: 125 }));
  expect(queueTab).toHaveAttribute('aria-selected', 'true');
  fireEvent.click(screen.getByTestId('vql-load-more'));
  await settle();
  expect(screen.getByTestId('vql-row-1051')).toHaveTextContent('SECOND-ROW-1');

  fireEvent.click(screen.getByRole('button', { name: /Yangilash|Обновить|Refresh/i }));
  await settle();

  expect(screen.getByTestId('vql-row-1051')).toHaveTextContent('SECOND-ROW-1');
  finishRefreshPage();
  await settle();
  expect(screen.getByTestId('vql-row-1051')).toHaveTextContent('REFRESHED-SECOND-ROW-1');
  expect(listWorklistMock.mock.calls.slice(-4).map(([, options]) => options?.cursor)).toEqual([
    undefined, 'initial-second-page', undefined, 'refresh-second-page',
  ]);
// The jsdom test renders two 50-row pages and a second 100-row snapshot.
// Keep the complete cursor and atomic replacement assertions; allow slower CI.
}, 15_000);

describe('lab queue fallback row identity', () => {
  const ticket = {
    id: 42, patient_id: 11, visit_id: 81, record_kind: 'online_queue',
    queue_entry_id: 42, queue_number: 17, patient_fio: 'SYNTHETIC-TICKET', status: 'waiting',
  };

  async function openFallback(status: number) {
    listWorklistMock.mockRejectedValueOnce(Object.assign(new Error('Legacy server'), { status }));
    render(<MemoryRouter initialEntries={['/lab?tab=queue']}>
      <ThemeProvider><LabDirtyGuardProvider><LabPanel /></LabDirtyGuardProvider></ThemeProvider>
    </MemoryRouter>);
    await settle();
  }

  it.each([404, 405])('keeps colliding ticket, visit and appointment IDs on fallback %s', async (status) => {
    const first = status === 404 ? ticket : {
      id: 42, patient_id: 11, visit_id: 81, patient_fio: 'SYNTHETIC-TICKET',
    };
    const visit = { id: 42, patient_id: 12, visit_id: 42, patient_fio: 'SYNTHETIC-VISIT' };
    const appointment = { id: 42, patient_id: 12, appointment_id: 42, patient_fio: 'SYNTHETIC-APPOINTMENT' };
    listQueueTodayMock.mockReset()
      .mockResolvedValueOnce({ entries: [first], total: 3 })
      .mockResolvedValueOnce({ entries: [first, visit, appointment], total: 3 });
    await openFallback(status);
    fireEvent.click(screen.getByTestId('vql-load-more'));
    await settle();
    expect(screen.getByText('SYNTHETIC-VISIT')).toBeInTheDocument();
    expect(screen.getByText('SYNTHETIC-APPOINTMENT')).toBeInTheDocument();
    expect(screen.getAllByText('SYNTHETIC-TICKET')).toHaveLength(1);
  });

  it.each([{ patient_id: 12 }, { visit_id: 82 }])('does not switch a selected ticket on refresh: %j', async (change) => {
    listQueueTodayMock.mockReset()
      .mockResolvedValueOnce({ entries: [ticket], total: 1 })
      .mockResolvedValue({ entries: [{ ...ticket, ...change, patient_fio: 'SYNTHETIC-OTHER' }], total: 1 });
    await openFallback(404);
    const refresh = screen.getByRole('button', { name: /Yangilash|Обновить|Refresh/i });
    fireEvent.click(screen.getByTestId('vql-row-42'));
    await settle();
    fireEvent.click(refresh);
    await settle();
    expect(screen.getByTestId('vql-row-42')).toHaveTextContent('SYNTHETIC-OTHER');
    expect(screen.getByTestId('vql')).toHaveAttribute('data-selected-patient', '11');
    expect(screen.getByTestId('vql')).toHaveAttribute('data-selected-visit', '81');
  });
});

describe('LABQ-FE-001 — a load-more page is owned by the queue generation it was launched in', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    listQueueTodayMock.mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('does not append the stale page into the refreshed snapshot (mock resolves despite abort)', async () => {
    let releaseStalePage: (mode: 'data' | 'abort') => void = () => {
      throw new Error('stale page release not armed');
    };
    const callLog: string[] = [];
    listQueueTodayMock.mockImplementation(async (_date: unknown, params: { offset?: number; signal?: AbortSignal } & Record<string, unknown>) => {
      const offset = Number(params?.offset ?? 0);
      callLog.push(`offset=${offset}`);
      if (offset === 0) {
        // Generation 1's page 1, then generation 2 (refresh) — both resolve
        // immediately; the refreshed snapshot has completely different rows.
        return { entries: callLog.filter((c) => c === 'offset=0').length === 1 ? SNAP_B_PAGE1 : SNAP_C, total: callLog.filter((c) => c === 'offset=0').length === 1 ? 25 : 8 };
      }
      // offset=10: the stale load-more page hangs until the test releases it.
      return new Promise((resolve, reject) => {
        releaseStalePage = (mode) => {
          if (mode === 'abort') {
            reject(abortLikeError());
          } else {
            // resolve DESPITE the abort() the refresh issued — the epoch
            // guard, not cancellation, must enforce ownership.
            resolve({ entries: STALE_PAGE, total: 25 });
          }
        };
      });
    });

    render(
      <MemoryRouter initialEntries={['/lab?tab=queue']}>
        <ThemeProvider>
          <LabDirtyGuardProvider>
            <LabPanel />
          </LabDirtyGuardProvider>
        </ThemeProvider>
      </MemoryRouter>,
    );
    await settle();

    // Snapshot B page 1 is rendered.
    expect(screen.getByTestId('vql-row-1001')).toBeInTheDocument();
    expect(screen.getByTestId('vql-row-1010')).toBeInTheDocument();

    // Page 2 for snapshot B starts (offset 10) and hangs.
    fireEvent.click(screen.getByTestId('vql-load-more'));
    await settle();

    // Refresh installs snapshot C while the page is in flight.
    fireEvent.click(screen.getByRole('button', { name: /Yangilash|Обновить|Refresh/i }));
    await settle();

    // Only C's rows are present — B's page 1 is replaced, no A rows yet.
    for (const row of SNAP_C) {
      expect(screen.getByTestId(`vql-row-${row.id}`)).toBeInTheDocument();
    }
    expect(screen.queryByTestId('vql-row-1001')).toBeNull();
    expect(screen.queryByTestId('vql-row-3001')).toBeNull();

    // The stale page resolves despite its abort() — it must be ignored.
    releaseStalePage('data');
    await settle();

    // Pre-fix: A's rows were appended into C's snapshot. Post-fix: absent.
    for (const row of STALE_PAGE) {
      expect(screen.queryByTestId(`vql-row-${row.id}`)).toBeNull();
    }
    for (const row of SNAP_C) {
      expect(screen.getByTestId(`vql-row-${row.id}`)).toBeInTheDocument();
    }
    // No duplicate ids in the visible list.
    const visibleIds = screen.getAllByRole('button').map((el) => el.getAttribute('data-testid') || '');
    const rowIds = visibleIds.filter((id) => id.startsWith('vql-row-'));
    expect(new Set(rowIds).size).toBe(rowIds.length);
    // Snapshot C is complete (total 8) — no further page was requested.
    expect(callLog.filter((c) => c === 'offset=10')).toHaveLength(1);
    expect(callLog.filter((c) => c === 'offset=0')).toHaveLength(2);
  });

  it('the aborted request must not clear the newer request\'s loading state (LABQ-FE-002)', async () => {
    // Two overlapping REFRESH requests (the finding is about
    // loadLabAppointments' own loading flag, not the incremental one):
    // generation 1 hangs, generation 2 aborts it and stays pending.
    let releaseFirst: (mode: 'data' | 'abort') => void = () => {
      throw new Error('first release not armed');
    };
    let releaseSecond: () => void = () => {
      throw new Error('second release not armed');
    };
    listQueueTodayMock.mockImplementation(async (_date: unknown, params: { offset?: number } & Record<string, unknown>) => {
      const offset = Number(params?.offset ?? 0);
      expect(offset).toBe(0);
      const calls = listQueueTodayMock.mock.calls.filter(([, p]) => Number((p as { offset?: number })?.offset ?? 0) === 0);
      if (calls.length === 1) {
        return new Promise((resolve, reject) => {
          releaseFirst = (mode) => {
            if (mode === 'abort') {
              reject(abortLikeError());
            } else {
              resolve({ entries: SNAP_B_PAGE1, total: 25 });
            }
          };
        });
      }
      return new Promise((resolve) => {
        releaseSecond = () => resolve({ entries: SNAP_C, total: 8 });
      });
    });

    render(
      <MemoryRouter initialEntries={['/lab?tab=queue']}>
        <ThemeProvider>
          <LabDirtyGuardProvider>
            <LabPanel />
          </LabDirtyGuardProvider>
        </ThemeProvider>
      </MemoryRouter>,
    );
    await settle();

    // Generation 1 is in flight — the skeleton is visible.
    expect(skeletonVisible()).toBe(true);

    // A refresh opens generation 2 (the F5 hotkey — the refresh button is
    // disabled while generation 1 is loading): it aborts generation 1 and
    // stays pending.
    fireEvent.keyDown(document.body, { key: 'F5' });
    await settle();

    // Generation 1 completes with an AbortError-like rejection while
    // generation 2 is STILL pending.
    releaseFirst('abort');
    await settle();

    // Pre-fix: the outdated finally cleared the loading state here and the
    // skeleton disappeared while generation 2 was still in flight.
    // Post-fix: generation 2 still owns the loading flag.
    expect(skeletonVisible()).toBe(true);

    // Generation 2 completes and may clear the loading state.
    releaseSecond();
    await settle();
    expect(skeletonVisible()).toBe(false);
    expect(screen.getByTestId('vql-row-2001')).toBeInTheDocument();
    // No stale page ever appeared.
    expect(screen.queryByTestId('vql-row-3001')).toBeNull();
  });

});

describe('LABQ-FE-004 — the generation transition releases the incremental pagination flag', () => {
  // Post-merge review of #3907 (P2): a refresh aborts the in-flight
  // load-more page and advances the generation; that page's finally is
  // generation-guarded (LABQ-FE-002) and therefore does NOT reset
  // `loadingMore`. Without an explicit ownership transfer at the
  // generation boundary the flag stays stuck `true` forever and the
  // refreshed list can never request further pages (pagination deadlock).
  beforeEach(() => {
    vi.clearAllMocks();
    listQueueTodayMock.mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('after a refresh aborted the in-flight page, load-more still works on the refreshed snapshot (pre-fix: stuck loadingMore blocks every further page)', async () => {
    const callLog: string[] = [];
    let releaseStalePage: (mode: 'data' | 'abort') => void = () => {
      throw new Error('stale page release not armed');
    };
    // Snapshot C2 after refresh: 8 rows, MORE available (total 20) so the
    // load-more control stays meaningful on the refreshed snapshot.
    const SNAP_C2 = rows('C2', 2101, 8);
    const SNAP_D = rows('D', 4101, 4);
    listQueueTodayMock.mockImplementation(async (_date: unknown, params: { offset?: number } & Record<string, unknown>) => {
      const offset = Number(params?.offset ?? 0);
      callLog.push(`offset=${offset}`);
      if (offset === 0) {
        const zeroCalls = callLog.filter((c) => c === 'offset=0').length;
        return zeroCalls === 1
          ? { entries: SNAP_B_PAGE1, total: 25 }
          : { entries: SNAP_C2, total: 20 };
      }
      if (offset === 10) {
        // The pre-refresh load-more page hangs until the test releases it.
        return new Promise((resolve, reject) => {
          releaseStalePage = (mode) => {
            if (mode === 'abort') {
              reject(abortLikeError());
            } else {
              resolve({ entries: STALE_PAGE, total: 25 });
            }
          };
        });
      }
      // offset=8: the post-refresh load-more page resolves immediately.
      return { entries: SNAP_D, total: 12 };
    });

    render(
      <MemoryRouter initialEntries={['/lab?tab=queue']}>
        <ThemeProvider>
          <LabDirtyGuardProvider>
            <LabPanel />
          </LabDirtyGuardProvider>
        </ThemeProvider>
      </MemoryRouter>,
    );
    await settle();

    // Snapshot B page 1 rendered; its page 2 (offset 10) starts and hangs.
    expect(screen.getByTestId('vql-row-1001')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('vql-load-more'));
    await settle();
    expect(callLog.filter((c) => c === 'offset=10')).toHaveLength(1);

    // A refresh opens a new generation: it aborts the in-flight page and
    // installs snapshot C2 (8 rows of 20).
    fireEvent.click(screen.getByRole('button', { name: /Yangilash|Обновить|Refresh/i }));
    await settle();
    expect(screen.getByTestId('vql-row-2101')).toBeInTheDocument();
    expect(screen.queryByTestId('vql-row-1001')).toBeNull();

    // The aborted page settles with an AbortError-like rejection — its
    // finally must NOT reset the NEW generation's flag, and the generation
    // transition must have released the stale `loadingMore`.
    releaseStalePage('abort');
    await settle();

    // The refreshed snapshot still has pages available (8 of 20): clicking
    // load-more must actually request the next page (offset 8).
    fireEvent.click(screen.getByTestId('vql-load-more'));
    await settle();

    // Pre-fix: the stuck `loadingMore` guard blocked the request entirely.
    expect(callLog.filter((c) => c === 'offset=8')).toHaveLength(1);
    for (const row of SNAP_D) {
      expect(screen.getByTestId(`vql-row-${row.id}`)).toBeInTheDocument();
    }
  });
});
