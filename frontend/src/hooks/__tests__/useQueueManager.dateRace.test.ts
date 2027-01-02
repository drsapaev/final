import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useQueueManager } from '../useQueueManager';

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('../../api/client', () => ({ api }));
vi.mock('../../utils/logger', () => ({
  default: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), log: vi.fn(), debug: vi.fn() },
}));

const doctorId = 3;
const historyDay = '2026-12-31';
const clinicDay = '2027-01-01';

function response(day: string, physicalQueue: number, entries: Array<{ id: number; status: string }>) {
  return { data: {
    date: day, clinic_date: clinicDay, total_queues: 1,
    queues: [{
      queue_id: 1, // Same specialty-bucket ordinal on both days, not a physical queue ID.
      specialist_id: doctorId, specialty: 'cardiology',
      queue_resource_id: null, routing_specialists: [],
      specialists: [{ id: doctorId }],
      entries: entries.map((entry, index) => ({
        ...entry, queue_entry_id: entry.id, daily_queue_id: physicalQueue,
        queue_owner_kind: 'doctor', queue_owner_id: doctorId,
        record_date: day, number: index + 7, patient_id: entry.id + 1000,
      })),
      stats: { total: entries.length, waiting: entries.filter(entry => entry.status === 'waiting').length,
        served: entries.filter(entry => entry.status === 'served').length },
    }],
  } };
}

const deferred = <T,>() => {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
};

describe('useQueueManager date-only request lifecycle', () => {
  beforeEach(() => { vi.resetAllMocks(); });

  it.each(['success', 'failure'] as const)(
    'does not let a delayed historical %s replace the current day for the same doctor',
    async outcome => {
      const old = deferred<ReturnType<typeof response>>();
      const current = deferred<ReturnType<typeof response>>();
      api.get.mockImplementation((url: string, config?: { params?: { target_date?: string } }) => {
        if (url === '/queue/available-specialists') return Promise.resolve({ data: { specialists: [] } });
        if (url !== '/registrar/queues/today') throw new Error(`Unexpected GET ${url}`);
        if (config?.params?.target_date === historyDay) return old.promise;
        if (config?.params?.target_date === clinicDay) return current.promise;
        throw new Error('Unexpected target_date');
      });
      const { result } = renderHook(() => useQueueManager());
      await act(async () => {}); // Settle the independent on-mount specialist request.

      let oldPromise!: ReturnType<typeof result.current.loadQueueSnapshot>;
      await act(async () => {
        oldPromise = result.current.loadQueueSnapshot({ specialistId: doctorId, targetDate: historyDay });
      });
      expect(api.get).toHaveBeenCalledWith('/registrar/queues/today', { params: { target_date: historyDay } });
      expect(result.current.loading).toBe(true);

      await act(async () => {
        const currentPromise = result.current.loadQueueSnapshot({ specialistId: doctorId, targetDate: clinicDay });
        current.resolve(response(clinicDay, 902, [{ id: 202, status: 'waiting' }, { id: 203, status: 'served' }]));
        await currentPromise;
      });
      expect(api.get).toHaveBeenCalledWith('/registrar/queues/today', { params: { target_date: clinicDay } });
      const assertCurrent = () => {
        expect(result.current.queueData?.entries).toMatchObject([
          { id: 202, queue_entry_id: 202, daily_queue_id: 902, record_date: clinicDay },
          { id: 203, queue_entry_id: 203, daily_queue_id: 902, record_date: clinicDay },
        ]);
        expect(result.current.statistics).toEqual({ total_entries: 2, waiting: 1, completed: 1 });
        expect(result.current.loading).toBe(false);
      };
      assertCurrent();

      await act(async () => {
        if (outcome === 'success') old.resolve(response(historyDay, 901, [{ id: 101, status: 'waiting' }]));
        else old.reject(new Error('Historical request failed late'));
        expect(await oldPromise).toBeNull();
      });
      assertCurrent();
      expect(api.get.mock.calls.filter(([url]) => url === '/registrar/queues/today')).toHaveLength(2);
      expect(api.post).not.toHaveBeenCalled();
    },
  );
});
