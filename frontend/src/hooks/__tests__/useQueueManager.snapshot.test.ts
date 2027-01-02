/**
 * REG-FE-035 + REG-FE-042 (registrar audit ledger 3803) — queue manager
 * snapshot lifecycle.
 *
 * REG-FE-035: loadQueueSnapshot had no request epoch, so an older
 * doctor/date snapshot resolving late overwrote the currently selected
 * one (entries + statistics), and a late older `finally` cleared the
 * shared loading flag while the newer request was still pending.
 *
 * REG-FE-042: a doctor with no matching queue got a fabricated
 * { id: specialistId, entries: [], stats: null } queue, erasing the
 * distinction between "Очередь не найдена" (queueData = null) and a real
 * "Очередь пуста" (queue with zero entries) that QueueTable renders.
 *
 * Contract:
 * - the latest selected doctor/date snapshot wins; a superseded response
 *   (success, failure or finally) must not touch newer state
 * - a doctor absent from the payload keeps queueData = null and zeroes
 *   the statistics — the not-found UI, never a fake empty queue
 * - a real empty queue stays a real queue object (distinction preserved)
 */
import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { useQueueManager } from '../useQueueManager';

const api = vi.hoisted(() => ({
  get: vi.fn(),
  post: vi.fn(),
}));

vi.mock('../../api/client', () => ({ api }));

vi.mock('../../utils/logger', () => ({
  default: {
    error: vi.fn(),
    warn: vi.fn(),
    info: vi.fn(),
    log: vi.fn(),
    debug: vi.fn(),
  },
}));

const apiMock = api as unknown as {
  get: ReturnType<typeof vi.fn>;
  post: ReturnType<typeof vi.fn>;
};

const LAB_SPECIALIST_ID = 7;
const CARDIO_DOCTOR_ID = 3;

const labQueue = {
  queue_id: 1,
  specialist_id: null,
  specialty: 'laboratory',
  queue_resource_id: 5,
  routing_specialists: [LAB_SPECIALIST_ID],
  specialist_name: 'Ресурс очереди',
  cabinet: '7',
  entries: [
    { id: 101, status: 'waiting', patient_name: 'Синтетов С.' },
    { id: 102, status: 'waiting', patient_name: 'Синтетова С.' },
  ],
  stats: { total_entries: 2, waiting: 2, completed: 0 },
};

const cardioQueue = {
  queue_id: 2,
  specialist_id: CARDIO_DOCTOR_ID,
  specialty: 'cardiology',
  queue_resource_id: null,
  routing_specialists: [],
  entries: [],
  stats: { total_entries: 0, waiting: 0, completed: 0 },
};

const deferred = <T,>() => {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
};

/**
 * The hook auto-loads /queue/available-specialists on mount, so the mock
 * must be URL-aware: only /registrar/queues/today draws from the
 * per-test deferred queue.
 */
function mockTodayQueue(calls: Array<Promise<{ data: { queues: unknown[] } }>>) {
  apiMock.get.mockImplementation(async (url: string) => {
    if (url === '/queue/available-specialists') {
      return { data: { specialists: [] } };
    }
    if (url === '/registrar/queues/today') {
      const next = calls.shift();
      if (!next) throw new Error('unexpected /registrar/queues/today call');
      return next;
    }
    throw new Error(`unexpected api.get url: ${url}`);
  });
}

describe('useQueueManager snapshot lifecycle (REG-FE-035 / REG-FE-042)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('REG-FE-042: a doctor absent from the payload keeps queueData null with zeroed stats — no fabricated empty queue', async () => {
    apiMock.get.mockResolvedValue({ data: { queues: [labQueue, cardioQueue] } });
    const { result } = renderHook(() => useQueueManager());

    let picked: unknown = 'sentinel';
    await act(async () => {
      picked = await result.current.loadQueueSnapshot({
        specialistId: 999,
        targetDate: '2026-11-03',
      });
    });

    expect(picked).toBeNull();
    expect(result.current.queueData).toBeNull();
    expect(result.current.statistics).toEqual({ total_entries: 0, waiting: 0, completed: 0 });
  });

  it('REG-FE-042: a real empty queue stays a real queue object (not-found vs empty distinction preserved)', async () => {
    apiMock.get.mockResolvedValue({ data: { queues: [labQueue, cardioQueue] } });
    const { result } = renderHook(() => useQueueManager());

    let picked: unknown = null;
    await act(async () => {
      picked = await result.current.loadQueueSnapshot({
        specialistId: CARDIO_DOCTOR_ID,
        targetDate: '2026-11-03',
      });
    });

    const queue = picked as { queue_id?: number; entries?: unknown[] };
    expect(queue.queue_id).toBe(2);
    expect(queue.entries).toEqual([]);
    expect(result.current.queueData?.queue_id).toBe(2);
  });

  it('REG-FE-035: a late older snapshot must not overwrite the newer selection', async () => {
    const lateA = deferred<{ data: { queues: unknown[] } }>();
    const freshB = deferred<{ data: { queues: unknown[] } }>();
    mockTodayQueue([lateA.promise, freshB.promise]);

    const { result } = renderHook(() => useQueueManager());

    // Request A (lab) starts and hangs.
    let aPromise: Promise<unknown> | null = null;
    await act(async () => {
      aPromise = result.current.loadQueueSnapshot({ specialistId: LAB_SPECIALIST_ID, targetDate: '2026-11-03' });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    // Request B (cardio) starts and resolves first.
    await act(async () => {
      void result.current.loadQueueSnapshot({ specialistId: CARDIO_DOCTOR_ID, targetDate: '2026-11-03' });
      freshB.resolve({ data: { queues: [labQueue, cardioQueue] } });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(result.current.queueData?.queue_id).toBe(2);

    // A resolves LATE: the newer cardio selection must win.
    await act(async () => {
      lateA.resolve({ data: { queues: [labQueue] } });
      await aPromise;
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(result.current.queueData?.queue_id).toBe(2);
    expect(result.current.statistics?.waiting).toBe(0);
    expect(result.current.loading).toBe(false);
  });

  it('REG-FE-035: a superseded request resolving early does not clear loading while the newer request is pending', async () => {
    const earlyA = deferred<{ data: { queues: unknown[] } }>();
    const pendingB = deferred<{ data: { queues: unknown[] } }>();
    mockTodayQueue([earlyA.promise, pendingB.promise]);

    const { result } = renderHook(() => useQueueManager());

    let aPromise: Promise<unknown> | null = null;
    await act(async () => {
      aPromise = result.current.loadQueueSnapshot({ specialistId: LAB_SPECIALIST_ID, targetDate: '2026-11-03' });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await act(async () => {
      void result.current.loadQueueSnapshot({ specialistId: CARDIO_DOCTOR_ID, targetDate: '2026-11-03' });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    // A (superseded) resolves while B is still pending: loading must stay true.
    await act(async () => {
      earlyA.resolve({ data: { queues: [labQueue] } });
      await aPromise;
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(result.current.loading).toBe(true);

    await act(async () => {
      pendingB.resolve({ data: { queues: [cardioQueue] } });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(result.current.loading).toBe(false);
    expect(result.current.queueData?.queue_id).toBe(2);
  });

  it('REG-FE-035: a superseded request failing late resolves null and does not disturb the newer state', async () => {
    const lateA = deferred<{ data: { queues: unknown[] } }>();
    const freshB = deferred<{ data: { queues: unknown[] } }>();
    mockTodayQueue([lateA.promise, freshB.promise]);

    const { result } = renderHook(() => useQueueManager());

    let aPromise: Promise<unknown> | null = null;
    await act(async () => {
      aPromise = result.current.loadQueueSnapshot({ specialistId: LAB_SPECIALIST_ID, targetDate: '2026-11-03' });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await act(async () => {
      void result.current.loadQueueSnapshot({ specialistId: CARDIO_DOCTOR_ID, targetDate: '2026-11-03' });
      freshB.resolve({ data: { queues: [cardioQueue] } });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    // The superseded request rejects late: resolves null (no unhandled throw
    // into the newer caller's UI), cardio state untouched.
    let lateOutcome: unknown = 'sentinel';
    await act(async () => {
      lateA.reject(new Error('late failure'));
      lateOutcome = await aPromise!.then(
        (value) => value,
        () => 'rejected',
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(lateOutcome).toBeNull();
    expect(result.current.queueData?.queue_id).toBe(2);
    expect(result.current.loading).toBe(false);
  });

  // REG-FE-068: deselecting the doctor is a snapshot lifecycle transition —
  // the epoch bump must happen BEFORE the no-specialist early return, the
  // previous doctor's queue/statistics must be cleared, and a late response
  // of the in-flight request must not resurrect the deselected queue.
  it('REG-FE-068: deselecting the doctor invalidates an in-flight snapshot — the late response cannot resurrect it', async () => {
    const lateA = deferred<{ data: { queues: unknown[] } }>();
    mockTodayQueue([lateA.promise]);

    const { result } = renderHook(() => useQueueManager());

    // Doctor A (lab) is selected — the request hangs in flight.
    let aPromise: Promise<unknown> | null = null;
    await act(async () => {
      aPromise = result.current.loadQueueSnapshot({ specialistId: LAB_SPECIALIST_ID, targetDate: '2026-11-03' });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    // The user deselects the doctor while A is still in flight.
    let deselected: unknown = 'sentinel';
    await act(async () => {
      deselected = await result.current.loadQueueSnapshot({ specialistId: '', targetDate: '2026-11-03' });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(deselected).toBeNull();
    // The deselected state is explicit: no queue, no statistics (null — not
    // misleading zeroed cards; see the #3856 review follow-up), no spinner.
    expect(result.current.queueData).toBeNull();
    expect(result.current.statistics).toBeNull();
    expect(result.current.loading).toBe(false);

    // A's late response arrives after the deselection — it must NOT
    // resurrect the deselected doctor's queue (pre-fix: the untouched epoch
    // let it pass the staleness check and setQueueData(labQueue)).
    await act(async () => {
      lateA.resolve({ data: { queues: [labQueue] } });
      await aPromise;
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(result.current.queueData).toBeNull();
    expect(result.current.statistics).toBeNull();
    expect(result.current.loading).toBe(false);
  });

  it('REG-FE-068: a deselection followed by a new selection keeps the new selection authoritative', async () => {
    const lateA = deferred<{ data: { queues: unknown[] } }>();
    const freshB = deferred<{ data: { queues: unknown[] } }>();
    mockTodayQueue([lateA.promise, freshB.promise]);

    const { result } = renderHook(() => useQueueManager());

    let aPromise: Promise<unknown> | null = null;
    await act(async () => {
      aPromise = result.current.loadQueueSnapshot({ specialistId: LAB_SPECIALIST_ID, targetDate: '2026-11-03' });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    // Deselect, then immediately pick another doctor.
    await act(async () => {
      void result.current.loadQueueSnapshot({ specialistId: '', targetDate: '2026-11-03' });
      void result.current.loadQueueSnapshot({ specialistId: CARDIO_DOCTOR_ID, targetDate: '2026-11-03' });
      freshB.resolve({ data: { queues: [cardioQueue] } });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(result.current.queueData?.queue_id).toBe(2);

    await act(async () => {
      lateA.resolve({ data: { queues: [labQueue] } });
      await aPromise;
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(result.current.queueData?.queue_id).toBe(2);
    expect(result.current.loading).toBe(false);
  });
});

describe('QMAN-FE-001 (audit 3886): failed current-selection load is fail-closed', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('a failed CURRENT selection load clears the previous selection\'s queue and stats — no stale doctor data', async () => {
    // Doctor A (lab) loads successfully; the switch to doctor B (cardio)
    // FAILS. The hook must not leave A's queue/statistics on screen as if
    // they were B's current queue.
    // Lazy rejection: the failure is created at call time (an eagerly
    // created Promise.reject would surface as an unhandled rejection
    // before the hook attaches its handler).
    let todayCallCount = 0;
    apiMock.get.mockImplementation(async (url: string) => {
      if (url === '/queue/available-specialists') {
        return { data: { specialists: [] } };
      }
      if (url === '/registrar/queues/today') {
        todayCallCount += 1;
        if (todayCallCount === 1) return { data: { queues: [labQueue] } };
        throw new Error('network down');
      }
      throw new Error(`unexpected api.get url: ${url}`);
    });

    const { result } = renderHook(() => useQueueManager());

    await act(async () => {
      await result.current.loadQueueSnapshot({
        specialistId: LAB_SPECIALIST_ID,
        targetDate: '2026-11-03',
      });
    });
    expect(result.current.queueData?.queue_id).toBe(1);
    expect(result.current.statistics?.total_entries).toBe(2);

    await act(async () => {
      await expect(
        result.current.loadQueueSnapshot({
          specialistId: CARDIO_DOCTOR_ID,
          targetDate: '2026-11-03',
        }),
      ).rejects.toThrow('network down');
    });

    // Fail-closed: the failed current selection owns NO data — the previous
    // doctor's rows/is_open decisions must not be presented as current.
    expect(result.current.queueData).toBeNull();
    expect(result.current.statistics).toBeNull();
    expect(result.current.loading).toBe(false);
  });

  it('positive control: a successful switch still replaces the queue with the new selection', async () => {
    mockTodayQueue([
      Promise.resolve({ data: { queues: [labQueue] } }),
      Promise.resolve({ data: { queues: [cardioQueue] } }),
    ]);

    const { result } = renderHook(() => useQueueManager());

    await act(async () => {
      await result.current.loadQueueSnapshot({ specialistId: LAB_SPECIALIST_ID, targetDate: '2026-11-03' });
    });
    expect(result.current.queueData?.queue_id).toBe(1);

    await act(async () => {
      await result.current.loadQueueSnapshot({ specialistId: CARDIO_DOCTOR_ID, targetDate: '2026-11-03' });
    });
    expect(result.current.queueData?.queue_id).toBe(2);
    expect(result.current.statistics).toEqual({ total_entries: 0, waiting: 0, completed: 0 });
  });
});

describe('T18: historical specialty buckets preserve physical doctor ownership', () => {
  const targetDate = '2026-11-03';
  const doctorRow = (id: number, owner: number, queueId: number | null, status: string) => ({
    id,
    status,
    queue_owner_kind: 'doctor',
    queue_owner_id: owner,
    daily_queue_id: queueId,
  });
  const mixedQueue = {
    ...cardioQueue,
    entries: [
      doctorRow(201, CARDIO_DOCTOR_ID, 41, 'waiting'),
      doctorRow(202, 4, 42, 'served'),
      doctorRow(203, CARDIO_DOCTOR_ID, 43, 'served'),
      doctorRow(204, 5, null, 'scheduled'),
    ],
    stats: { total_entries: 4, waiting: 1, completed: 2 },
  };

  beforeEach(() => {
    vi.clearAllMocks();
    apiMock.get.mockResolvedValue({ data: { date: targetDate, queues: [mixedQueue, labQueue] } });
  });

  it('selects only the first doctor\'s physical entries across distinct historical queue IDs', async () => {
    const { result } = renderHook(() => useQueueManager());
    await act(async () => {
      await result.current.loadQueueSnapshot({ specialistId: CARDIO_DOCTOR_ID, targetDate });
    });
    expect(result.current.queueData?.entries?.map(entry => entry.id)).toEqual([201, 203]);
    expect(result.current.statistics).toEqual({ total_entries: 2, waiting: 1, completed: 1 });
    expect(result.current.queueData?.queue_id).toBeUndefined();
  });

  it('selects a second doctor despite a different legacy bucket representative', async () => {
    const { result } = renderHook(() => useQueueManager());
    await act(async () => {
      await result.current.loadQueueSnapshot({ specialistId: 4, targetDate });
    });
    expect(result.current.queueData?.entries?.map(entry => entry.id)).toEqual([202]);
    expect(result.current.statistics).toEqual({ total_entries: 1, waiting: 0, completed: 1 });
    expect(result.current.queueData?.queue_id).toBe(42);
  });

  it('does not synthesize a physical queue from an appointment without a queue ticket', async () => {
    apiMock.get.mockResolvedValue({ data: { date: targetDate, queues: [{
      ...mixedQueue, specialist_id: 5, entries: [doctorRow(204, 5, null, 'scheduled')],
      stats: { total_entries: 1, waiting: 0, completed: 0 },
    }] } });
    const { result } = renderHook(() => useQueueManager());
    await act(async () => {
      await result.current.loadQueueSnapshot({ specialistId: 5, targetDate });
    });
    expect(result.current.queueData).toBeNull();
    expect(result.current.statistics).toEqual({ total_entries: 0, waiting: 0, completed: 0 });
  });

  it('preserves the registry resource queue even when rows include explicit resource ownership', async () => {
    const resourceRows = labQueue.entries.map(entry => ({
      ...entry, queue_owner_kind: 'resource', queue_owner_id: 5, daily_queue_id: 51,
    }));
    apiMock.get.mockResolvedValue({ data: { date: targetDate, queues: [{
      ...labQueue, entries: resourceRows,
    }] } });
    const { result } = renderHook(() => useQueueManager());
    await act(async () => {
      await result.current.loadQueueSnapshot({ specialistId: LAB_SPECIALIST_ID, targetDate });
    });
    expect(result.current.queueData?.entries).toEqual(resourceRows);
    expect(result.current.statistics).toEqual({ total_entries: 2, waiting: 2, completed: 0 });
  });
});


describe('T18: mixed ownership axes and ambiguous legacy buckets', () => {
  const targetDate = '2026-11-03';
  const mixed = {
    queue_id: 1, specialist_id: 3, specialty: 'cardiology',
    queue_resource_id: 5, routing_specialists: [7], specialists: [{ id: 3 }],
    entries: [
      { id: 1, status: 'waiting', queue_owner_kind: 'doctor', queue_owner_id: 3, daily_queue_id: 31 },
      { id: 2, status: 'served', queue_owner_kind: 'resource', queue_owner_id: 5, daily_queue_id: 51 },
      { id: 3, status: 'waiting', queue_owner_kind: null, queue_owner_id: null, daily_queue_id: null },
    ], stats: { total_entries: 3, waiting: 2, completed: 1 },
  };
  beforeEach(() => vi.clearAllMocks());
  async function readQueue(bucket: unknown, specialistId: number) {
    apiMock.get.mockResolvedValue({ data: { date: targetDate, queues: [bucket] } });
    const { result } = renderHook(() => useQueueManager());
    await act(async () => { await result.current.loadQueueSnapshot({ specialistId, targetDate }); });
    return result.current;
  }
  it('selects only doctor-owned physical rows in a mixed resource bucket', async () => {
    const result = await readQueue(mixed, 3);
    expect(result.queueData?.entries?.map(entry => entry.id)).toEqual([1]);
    expect(result.queueData?.queue_id).toBe(31);
    expect(result.queueData?.queue_resource_id).toBeUndefined();
    expect(result.statistics).toEqual({ total_entries: 1, waiting: 1, completed: 0 });
  });
  it('selects only explicitly resource-owned physical rows for a routed specialist', async () => {
    const result = await readQueue(mixed, 7);
    expect(result.queueData?.entries?.map(entry => entry.id)).toEqual([2]);
    expect(result.queueData?.queue_id).toBe(51);
    expect(result.queueData?.queue_resource_id).toBe(5);
    expect(result.queueData?.specialist_id).toBeUndefined();
    expect(result.statistics).toEqual({ total_entries: 1, waiting: 0, completed: 1 });
  });
  it('keeps an issued resource queue when a different valid resource has an unissued record', async () => {
    const result = await readQueue({ ...mixed, entries: [...mixed.entries,
      { id: 6, status: 'scheduled', queue_owner_kind: 'resource', queue_owner_id: 6, daily_queue_id: null },
    ] }, 7);
    expect(result.queueData?.entries?.map(entry => entry.id)).toEqual([2]);
    expect(result.queueData?.queue_id).toBe(51);
    expect(result.queueData?.queue_resource_id).toBe(5);
    expect(result.statistics).toEqual({ total_entries: 1, waiting: 0, completed: 1 });
  });
  it('does not fabricate a second physical owner axis from an explicitly unissued resource record', async () => {
    const result = await readQueue({ ...mixed, routing_specialists: [3], entries: [mixed.entries[0],
      { id: 6, status: 'scheduled', queue_owner_kind: 'resource', queue_owner_id: 5, daily_queue_id: null },
    ] }, 3);
    expect(result.queueData?.entries?.map(entry => entry.id)).toEqual([1]);
    expect(result.queueData?.queue_id).toBe(31);
  });
  it.each([
    { queue_owner_id: null, daily_queue_id: null },
    { queue_owner_id: 6, daily_queue_id: undefined },
    { queue_owner_id: 6, daily_queue_id: 0 },
  ])('does not treat malformed resource ownership as a known unissued row (%j)', async malformed => {
    const result = await readQueue({ ...mixed, entries: [...mixed.entries,
      { id: 6, status: 'scheduled', queue_owner_kind: 'resource', ...malformed },
    ] }, 7);
    expect(result.queueData).toBeNull();
  });
  it('fails closed if a selected specialist matches both ownership axes', async () => {
    const result = await readQueue({ ...mixed, routing_specialists: [3] }, 3);
    expect(result.queueData).toBeNull();
  });
  it('fails closed if multiple resource owners make bucket routing ambiguous', async () => {
    const result = await readQueue({ ...mixed, entries: [...mixed.entries,
      { id: 4, status: 'waiting', queue_owner_kind: 'resource', queue_owner_id: 6, daily_queue_id: 61 },
    ] }, 7);
    expect(result.queueData).toBeNull();
  });
  it('fails closed on multiple advertised doctors with no row ownership metadata', async () => {
    const result = await readQueue({ queue_id: 1, specialist_id: 3, specialists: [{ id: 3 }, { id: 4 }],
      entries: [{ id: 1, status: 'waiting' }, { id: 2, status: 'waiting' }],
    }, 3);
    expect(result.queueData).toBeNull();
  });
  it('preserves a clearly single-owner legacy payload without new row fields', async () => {
    const result = await readQueue({ queue_id: 1, specialist_id: 3, specialists: [{ id: 3 }],
      entries: [{ id: 1, status: 'waiting' }], stats: { total_entries: 1, waiting: 1, completed: 0 },
    }, 3);
    expect(result.queueData?.entries?.map(entry => entry.id)).toEqual([1]);
    expect(result.statistics?.total_entries).toBe(1);
  });
  it('fails closed on contradictory owners for the same physical queue ID', async () => {
    const result = await readQueue({ ...mixed, entries: [...mixed.entries,
      { id: 5, status: 'waiting', queue_owner_kind: 'doctor', queue_owner_id: 4, daily_queue_id: 31 },
    ] }, 3);
    expect(result.queueData).toBeNull();
  });
  it.each([3, 7])('rejects ambiguous legacy doctor/resource overlap for specialist %s', async specialistId => {
    const result = await readQueue({ ...mixed, entries: [{ id: 1, status: 'waiting' }, { id: 2, status: 'waiting' }] }, specialistId);
    expect(result.queueData).toBeNull();
  });
  it.each([false, true])('uses the proven physical owner, never unknown rows, even if the bucket agrees (%s)', async matchingBucket => {
    const bucket = { queue_id: matchingBucket ? 31 : 42, specialist_id: matchingBucket ? 3 : 4,
      entries: [
        { id: 1, status: 'waiting', queue_owner_kind: 'doctor', queue_owner_id: 3, daily_queue_id: 31 },
        { id: 404, status: 'waiting' },
      ], stats: { total_entries: 2, waiting: 2, completed: 0 },
    };
    const actualOwner = await readQueue(bucket, 3);
    expect(actualOwner.queueData?.queue_id).toBe(31);
    expect(actualOwner.queueData?.entries?.map(entry => entry.id)).toEqual([1]);
    expect(actualOwner.statistics?.waiting).toBe(1);
    const otherOwner = await readQueue(bucket, 4);
    expect(otherOwner.queueData).toBeNull();
  });

  it('rejects a nonempty legacy bucket whose representative is the only ownership clue', async () => {
    const result = await readQueue({ queue_id: 1, specialist_id: 3,
      entries: [{ id: 1, status: 'waiting' }, { id: 2, status: 'waiting' }],
    }, 3);
    expect(result.queueData).toBeNull();
  });
  it('preserves a legacy bucket when every row identifies the selected specialist', async () => {
    const result = await readQueue({ queue_id: 1, specialist_id: 3,
      entries: [{ id: 1, status: 'waiting', specialist_id: 3 }],
    }, 3);
    expect(result.queueData?.entries?.map(entry => entry.id)).toEqual([1]);
  });
});
