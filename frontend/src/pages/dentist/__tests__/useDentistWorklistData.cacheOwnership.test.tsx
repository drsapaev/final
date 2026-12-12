/**
 * Audit 3892 round 3 — fail-first regression for DENTCACHE-FE-001:
 * a slow older dentist-worklist request must never repopulate the module
 * cache or the panel state after the cache ownership was invalidated.
 * Cache invalidation (context switch, unmount) revokes the in-flight
 * loader's ownership; only the current epoch's response may commit.
 */
import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { apiClient, getAuthSessionGeneration } from '../../../api/client';
import tokenManager from '../../../utils/tokenManager';

import { useDentistWorklistData } from '../useDentistWorklistData';
import { dentistCache, invalidateDentistPanelCaches } from '../dentistContracts';

vi.mock('../../../api/client', () => ({
  apiClient: { get: vi.fn() },
  getAuthSessionGeneration: vi.fn(() => 1),
}));
vi.mock('../../../utils/logger', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('../../../utils/tokenManager', () => ({
  default: { getAccessToken: vi.fn(() => 'test-token') },
}));

const t = (key: string, params?: Record<string, unknown>) =>
  params ? `${key}:${JSON.stringify(params)}` : key;

const queueResponseFor = (patientId: number) => ({
  status: 200,
  data: {
    queues: [{
      specialty: 'dentistry',
      entries: [{
        id: patientId * 10,
        patient_id: patientId,
        patient_name: `SYNTHETIC Patient ${patientId}`,
        visit_id: patientId * 100,
        status: 'waiting',
        discount_mode: 'none',
        services: [],
        service_codes: [],
        available_actions: [],
      }],
    }],
  },
});

const doctorQueueResponseFor = (doctorId: number) => ({
  status: 200,
  data: {
    doctor: { id: doctorId, name: 'SYNTHETIC Dentist' },
    date: '2026-12-04',
    entries: [],
  },
});

const deferred = <T,>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => { resolve = res; });
  return { promise, resolve };
};

beforeEach(() => {
  vi.clearAllMocks();
  invalidateDentistPanelCaches();
  vi.mocked(getAuthSessionGeneration).mockReturnValue(1);
  vi.mocked(tokenManager.getAccessToken).mockReturnValue('test-token');
});

describe('useDentistWorklistData cache ownership (DENTCACHE-FE-001, audit 3892 round 3)', () => {
  it('a stale worklist response cannot repopulate the cache after invalidation', async () => {
    const a = deferred<{ status: number; data: unknown }>();
    let registrarLoads = 0;
    vi.mocked(apiClient.get).mockImplementation((path) => {
      if (path === '/doctor/dentistry/queue/today') {
        return Promise.resolve(doctorQueueResponseFor(91)) as never;
      }
      registrarLoads += 1;
      return registrarLoads === 1
        ? a.promise as never
        : Promise.resolve(queueResponseFor(9)) as never;
    });

    const { result } = renderHook(() => useDentistWorklistData({ tI18n: t, activeTab: 'appointments' }));

    // A's request is pending when the context switch invalidates the caches.
    await waitFor(() => expect(apiClient.get).toHaveBeenCalledTimes(2));
    act(() => {
      invalidateDentistPanelCaches();
    });

    // B's fresh request resolves first and owns the cache.
    await act(async () => {
      await result.current.loadDentistryAppointments();
    });
    expect(dentistCache.appointments).toEqual([
      expect.objectContaining({ patient_id: 9 }),
    ]);

    // A's response arrives late — it must not overwrite B's cache or state.
    await act(async () => {
      a.resolve(queueResponseFor(7));
      await Promise.resolve();
    });
    expect(dentistCache.appointments).toEqual([
      expect.objectContaining({ patient_id: 9 }),
    ]);
    expect(result.current.appointmentsTableData).toEqual([
      expect.objectContaining({ patient_id: 9 }),
    ]);
    expect(result.current.patients).toEqual([
      expect.objectContaining({ patient_id: 9 }),
    ]);
  });

  it('an unmount-time invalidation also revokes the in-flight loader', async () => {
    const a = deferred<{ status: number; data: unknown }>();
    vi.mocked(apiClient.get).mockImplementation((path) => (
      path === '/doctor/dentistry/queue/today'
        ? Promise.resolve(doctorQueueResponseFor(91)) as never
        : a.promise as never
    ));

    const { unmount } = renderHook(() =>
      useDentistWorklistData({ tI18n: t, activeTab: 'appointments' }));
    await waitFor(() => expect(apiClient.get).toHaveBeenCalledTimes(2));

    // Unmount (logout/navigation) triggers the panel's cache invalidation.
    act(() => {
      invalidateDentistPanelCaches();
    });
    unmount();

    await act(async () => {
      a.resolve(queueResponseFor(7));
      await Promise.resolve();
    });
    expect(dentistCache.appointments).toBeNull();
  });

  it('publishes active rows and releases loading before the optional response', async () => {
    const completed = deferred<{ status: number; data: unknown }>();
    vi.mocked(apiClient.get).mockImplementation((path) => (
      path === '/doctor/dentistry/queue/today'
        ? completed.promise as never
        : Promise.resolve(queueResponseFor(9)) as never
    ));
    const { result } = renderHook(() =>
      useDentistWorklistData({ tI18n: t, activeTab: 'appointments' }));

    await waitFor(() => {
      expect(result.current.appointmentsLoading).toBe(false);
      expect(result.current.appointmentsTableData.map((row) => row.patient_id)).toEqual([9]);
    });

    const served = { id: 99, visit_id: 1000, patient_id: 10, patient_name: 'SYNTHETIC Completed', status: 'served' };
    await act(async () => {
      completed.resolve({
        status: 200,
        data: { ...doctorQueueResponseFor(91).data, entries: [served, served] },
      });
    });
    expect(result.current.appointmentsTableData.map((row) => row.patient_id)).toEqual([9, 10]);
    expect(result.current.patients.map((row) => row.patient_id)).toEqual([9, 10]);
    expect(result.current.appointmentsTableData[1]).toMatchObject({ can_start_visit: false, can_complete: false });
  });

  it('drops a delayed completed snapshot once cache ownership is invalidated', async () => {
    const completed = deferred<{ status: number; data: unknown }>();
    vi.mocked(apiClient.get).mockImplementation((path) => (
      path === '/doctor/dentistry/queue/today'
        ? completed.promise as never
        : Promise.resolve(queueResponseFor(9)) as never
    ));
    const { result } = renderHook(() =>
      useDentistWorklistData({ tI18n: t, activeTab: 'appointments' }));
    await waitFor(() => expect(result.current.appointmentsTableData).toHaveLength(1));
    act(() => { invalidateDentistPanelCaches(); });

    await act(async () => {
      completed.resolve({
        status: 200,
        data: { ...doctorQueueResponseFor(91).data, entries: [
          { id: 99, visit_id: 1000, patient_id: 10, patient_name: 'SYNTHETIC Stale', status: 'served' },
        ] },
      });
    });
    expect(dentistCache.appointments).toBeNull();
    expect(result.current.appointmentsTableData.map((row) => row.patient_id)).toEqual([9]);
  });
  it('publishes the active worklist after an access token refresh in the same login', async () => {
    const registrar = deferred<{ status: number; data: unknown }>();
    vi.mocked(apiClient.get).mockImplementation((path) => (
      path === '/doctor/dentistry/queue/today'
        ? Promise.resolve(doctorQueueResponseFor(91)) as never
        : registrar.promise as never
    ));
    const { result } = renderHook(() =>
      useDentistWorklistData({ tI18n: t, activeTab: 'appointments' }));
    await waitFor(() => expect(apiClient.get).toHaveBeenCalledTimes(2));

    // The API client rotates the token during refresh without changing the login generation.
    vi.mocked(tokenManager.getAccessToken).mockReturnValue('test-token-rotated');
    await act(async () => { registrar.resolve(queueResponseFor(9)); });

    expect(result.current.appointmentsLoading).toBe(false);
    expect(result.current.appointmentsTableData.map((row) => row.patient_id)).toEqual([9]);
  });

  it('drops delayed completed rows from an earlier login generation', async () => {
    const completed = deferred<{ status: number; data: unknown }>();
    vi.mocked(apiClient.get).mockImplementation((path) => (
      path === '/doctor/dentistry/queue/today'
        ? completed.promise as never
        : Promise.resolve(queueResponseFor(9)) as never
    ));
    const { result } = renderHook(() =>
      useDentistWorklistData({ tI18n: t, activeTab: 'appointments' }));
    await waitFor(() => expect(result.current.appointmentsTableData).toHaveLength(1));

    vi.mocked(getAuthSessionGeneration).mockReturnValue(2);
    vi.mocked(tokenManager.getAccessToken).mockReturnValue('other-login-token');
    await act(async () => {
      completed.resolve({
        status: 200,
        data: { ...doctorQueueResponseFor(91).data, entries: [
          { id: 99, visit_id: 1000, patient_id: 10, patient_name: 'SYNTHETIC Other Session', status: 'served' },
        ] },
      });
    });
    expect(result.current.appointmentsTableData.map((row) => row.patient_id)).toEqual([9]);
  });

});
