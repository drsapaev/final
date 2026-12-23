import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AxiosHeaders } from 'axios';

vi.mock('../client', () => ({
  api: { get: vi.fn(), post: vi.fn(), delete: vi.fn() },
}));

import { api } from '../client';
import {
  clearPendingPublicBookingSelection,
  createPatientPublicBookingAttemptRecovery,
  createPatientConfirmedPublicBookingAppointment,
  createPatientPublicBookingRequest,
  getPendingPublicBookingLocale,
  getPublicBookingAvailability,
  getPublicBookingErrorCode,
  getPublicBookingOptions,
  listPatientPublicBookingRequests,
  getPublicBookingPath,
  getPatientPublicBookingAttemptRecovery,
  isUnknownPublicBookingOutcome,
  resubmitPatientPublicBookingRequest,
  resolvePatientPublicBookingAttemptRecovery,
  submitPatientPublicBookingAttemptRecovery,
  savePublicBookingSelection,
  takePendingPublicBookingResume,
  withdrawPatientPublicBookingRequest,
  PUBLIC_BOOKING_SELECTION_TTL_MS,
} from '../publicBooking';

const mockedApi = vi.mocked(api);

describe('publicBooking API adapter', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    clearPendingPublicBookingSelection();
  });

  it('recovers a gateway failure once without replaying any write', async () => {
    const failure = { isAxiosError: true, response: { status: 502 } };
    mockedApi.get.mockRejectedValueOnce(failure).mockResolvedValueOnce({ data: { available: false } });
    await expect(getPublicBookingOptions('ru')).resolves.toEqual({ available: false });
    expect(mockedApi.get).toHaveBeenCalledTimes(2);
    expect(mockedApi.get.mock.calls[1][0]).toBe('/public-site/booking-options');
    expect(mockedApi.post).not.toHaveBeenCalled();
  });

  it.each([400, 401, 403, 429, 500, 503])('does not retry options on HTTP %i', async status => {
    const failure = { isAxiosError: true, response: { status } };
    mockedApi.get.mockRejectedValue(failure);
    await expect(getPublicBookingOptions('ru')).rejects.toBe(failure);
    expect(mockedApi.get).toHaveBeenCalledTimes(1);
  });

  it.each([
    { 'retry-after': '5' },
    { 'Retry-After': '5' },
    { 'ReTrY-AfTeR': '0' },
    new AxiosHeaders({ 'Retry-After': '5' }),
  ])('honors a gateway Retry-After header regardless of casing (%j)', async headers => {
    const failure = { isAxiosError: true, response: { status: 502, headers } };
    mockedApi.get.mockRejectedValue(failure);
    await expect(getPublicBookingOptions('ru')).rejects.toBe(failure);
    expect(mockedApi.get).toHaveBeenCalledTimes(1);
    expect(mockedApi.post).not.toHaveBeenCalled();
  });

  it('limits network recovery to one more GET', async () => {
    const failure = { isAxiosError: true, code: 'ERR_NETWORK' };
    mockedApi.get.mockRejectedValue(failure);
    await expect(getPublicBookingOptions('ru')).rejects.toBe(failure);
    expect(mockedApi.get).toHaveBeenCalledTimes(2);
    expect(mockedApi.get.mock.calls[1][1]?.timeout).toBeGreaterThan(0);
    expect(mockedApi.get.mock.calls[1][1]?.timeout).toBeLessThanOrEqual(8_000);
  });

  it('does not retry a canceled options read', async () => {
    const controller = new AbortController();
    const error = { isAxiosError: true, code: 'ERR_NETWORK' };
    mockedApi.get.mockRejectedValueOnce(error);
    const result = getPublicBookingOptions('ru', controller.signal);
    await Promise.resolve();
    controller.abort();
    await expect(result).rejects.toBe(error);
    expect(mockedApi.get).toHaveBeenCalledTimes(1);
  });

  it('reads options and availability without adding headers outside the API CORS allowlist', async () => {
    mockedApi.get.mockResolvedValueOnce({ data: { settings_version: 3 } });
    mockedApi.get.mockResolvedValueOnce({ data: { date: '2026-10-28', timezone: 'Asia/Tashkent', settings_version: 3, slots: ['09:00:00'] } });

    await getPublicBookingOptions('ru');
    await getPublicBookingAvailability({ serviceSlug: 'cardiology', doctorSlug: 'doctor-one', date: '2026-10-28' });

    expect(mockedApi.get).toHaveBeenNthCalledWith(1, '/public-site/booking-options', {
      params: { locale: 'ru' },
      signal: undefined,
    });
    expect(mockedApi.get).toHaveBeenNthCalledWith(2, '/public-site/availability', {
      params: { service_slug: 'cardiology', doctor_slug: 'doctor-one', date: '2026-10-28' },
      signal: undefined,
    });
  });

  it('posts only public slugs and selected time with the mandatory idempotency key', async () => {
    mockedApi.post.mockResolvedValueOnce({ data: { id: 'request-id' } });
    const body = {
      service_slug: 'cardiology',
      doctor_slug: 'doctor-one',
      appointment_date: '2026-10-28',
      appointment_time: '09:00',
      expected_settings_version: 3,
    };

    await createPatientPublicBookingRequest(body, 'key-once', 7);

    expect(mockedApi.post).toHaveBeenCalledWith('/patients/booking-requests', body, {
      headers: { 'Idempotency-Key': 'key-once' },
      expectedAuthSessionGeneration: 7,
    });
    expect(body).not.toHaveProperty('patient_id');
  });

  it('creates a directly confirmed appointment with the same public selection contract and idempotency key', async () => {
    const result = {
      id: 42,
      appointment_date: '2026-10-28',
      appointment_time: '09:00:00',
      status: 'scheduled',
      timezone: 'Asia/Tashkent',
    } as const;
    mockedApi.post.mockResolvedValueOnce({ data: result });
    const body = {
      service_slug: 'cardiology',
      doctor_slug: 'doctor-one',
      appointment_date: '2026-10-28',
      appointment_time: '09:00',
      expected_settings_version: 3,
    };

    await expect(createPatientConfirmedPublicBookingAppointment(body, 'confirmed-key', 7))
      .resolves.toEqual(result);

    expect(mockedApi.post).toHaveBeenCalledWith('/patients/public-booking/appointments', body, {
      headers: { 'Idempotency-Key': 'confirmed-key' },
      expectedAuthSessionGeneration: 7,
    });
    expect(body).not.toHaveProperty('patient_id');
  });

  it('leaves authenticated list headers to the shared client', async () => {
    mockedApi.get.mockResolvedValueOnce({ data: { items: [{ id: 'request-1' }] } });

    const result = await listPatientPublicBookingRequests({ limit: 20, offset: 10 });

    expect(result).toEqual([{ id: 'request-1' }]);
    expect(mockedApi.get).toHaveBeenCalledWith('/patients/booking-requests', {
      params: { limit: 20, offset: 10 },
    });
  });

  it('fetches the latest slots again on retry without a Cache-Control preflight', async () => {
    const selection = { serviceSlug: 'cardiology', doctorSlug: 'doctor-one', date: '2026-10-28' };
    const { signal } = new AbortController();
    mockedApi.get.mockResolvedValueOnce({ data: { slots: ['09:00:00'] } });
    mockedApi.get.mockResolvedValueOnce({ data: { slots: [] } });

    await getPublicBookingAvailability(selection);
    const refreshed = await getPublicBookingAvailability({ ...selection, signal });

    expect(refreshed.slots).toEqual([]);
    expect(mockedApi.get).toHaveBeenCalledTimes(2);
    expect(mockedApi.get).toHaveBeenLastCalledWith('/public-site/availability', {
      params: { service_slug: selection.serviceSlug, doctor_slug: selection.doctorSlug, date: selection.date },
      signal,
    });
  });

  it('withdraws a request using its current version', async () => {
    mockedApi.post.mockResolvedValueOnce({ data: { id: 'request-1', status: 'withdrawn' } });

    await withdrawPatientPublicBookingRequest('request-1', 3);

    expect(mockedApi.post).toHaveBeenCalledWith(
      '/patients/booking-requests/request-1/withdraw',
      { expected_version: 3 },
    );
  });

  it('resubmits the same request with its version and a mandatory idempotency key', async () => {
    mockedApi.post.mockResolvedValueOnce({ data: { id: 'request-1', status: 'pending' } });
    const body = {
      expected_version: 4,
      appointment_date: '2026-10-30',
      appointment_time: '09:40',
      expected_settings_version: 7,
    };

    await resubmitPatientPublicBookingRequest('request/1', body, 'resubmit-key', 7);

    expect(mockedApi.post).toHaveBeenCalledWith(
      '/patients/booking-requests/request%2F1/resubmit',
      body,
      { headers: { 'Idempotency-Key': 'resubmit-key' }, expectedAuthSessionGeneration: 7 },
    );
  });

  it('stores an exact serialized attempt on the server before booking mutation', async () => {
    const record = {
      id: 'attempt-id',
      operation: 'create_request',
      request_id: null,
      idempotency_key: 'persisted-key',
      request_body: '{"service_slug":"cardiology"}',
      expires_at: '2030-04-05T09:15:00Z',
    } as const;
    mockedApi.post.mockResolvedValueOnce({ data: record });

    await expect(createPatientPublicBookingAttemptRecovery({
      operation: 'create_request',
      idempotencyKey: record.idempotency_key,
      requestBody: record.request_body,
      sessionGeneration: 7,
    })).resolves.toEqual(record);

    expect(mockedApi.post).toHaveBeenCalledWith('/patients/public-booking/attempt-recovery', {
      operation: 'create_request',
      request_id: null,
      idempotency_key: 'persisted-key',
      request_body: '{"service_slug":"cardiology"}',
    }, { expectedAuthSessionGeneration: 7 });
  });

  it('recovers the active owner attempt and resolves it with the same session generation', async () => {
    const record = {
      id: 'attempt-id',
      operation: 'create_request',
      request_id: null,
      idempotency_key: 'persisted-key',
      request_body: '{"service_slug":"cardiology"}',
      expires_at: '2030-04-05T09:15:00Z',
    };
    mockedApi.get.mockResolvedValueOnce({ data: record });
    mockedApi.delete.mockResolvedValueOnce({ data: undefined });

    await expect(getPatientPublicBookingAttemptRecovery(9)).resolves.toEqual(record);
    await resolvePatientPublicBookingAttemptRecovery('attempt/id', 9);

    expect(mockedApi.get).toHaveBeenCalledWith(
      '/patients/public-booking/attempt-recovery',
      { expectedAuthSessionGeneration: 9 },
    );
    expect(mockedApi.delete).toHaveBeenCalledWith(
      '/patients/public-booking/attempt-recovery/attempt%2Fid',
      { expectedAuthSessionGeneration: 9 },
    );
  });

  it.each([
    {
      operation: 'create_request' as const,
      request_id: null,
      path: '/patients/booking-requests',
    },
    {
      operation: 'confirmed_appointment' as const,
      request_id: null,
      path: '/patients/public-booking/appointments',
    },
    {
      operation: 'resubmit_request' as const,
      request_id: 'request/id',
      path: '/patients/booking-requests/request%2Fid/resubmit',
    },
  ])('replays $operation as the exact JSON string and original key', async ({
    operation, request_id, path,
  }) => {
    mockedApi.post.mockResolvedValueOnce({ data: {} });
    const exactBody = '{ "service_slug" : "cardiology", "x":1 }';

    await submitPatientPublicBookingAttemptRecovery({
      id: 'attempt-id',
      operation,
      request_id,
      idempotency_key: 'persisted-key',
      request_body: exactBody,
      expires_at: '2030-04-05T09:15:00Z',
    }, 11);

    expect(mockedApi.post).toHaveBeenCalledWith(path, exactBody, {
      headers: {
        'Idempotency-Key': 'persisted-key',
        'Content-Type': 'application/json',
      },
      expectedAuthSessionGeneration: 11,
    });
  });

  it('keeps a short-lived selection only in memory and consumes it once', () => {
    const now = 1_800_000_000_000;
    const selection = {
      locale: 'ru' as const,
      serviceSlug: 'cardiology',
      doctorSlug: 'doctor-one',
      date: '2026-10-28',
      time: '09:00',
      settingsVersion: 3,
      createdAt: now,
    };
    savePublicBookingSelection(selection);

    expect(getPendingPublicBookingLocale(now + 1)).toBe('ru');
    expect(takePendingPublicBookingResume(now + 1)).toEqual({ kind: 'selection', selection });
    expect(takePendingPublicBookingResume(now + 2)).toBeNull();

    savePublicBookingSelection(selection);
    expect(takePendingPublicBookingResume(now + PUBLIC_BOOKING_SELECTION_TTL_MS + 1))
      .toEqual({ kind: 'expired', locale: 'ru' });
  });

  it('marks an expired tab handoff as requiring resubmit so it cannot become a new request', () => {
    const now = 1_800_000_000_000;
    savePublicBookingSelection({
      locale: 'ru',
      serviceSlug: 'cardiology',
      doctorSlug: 'doctor-one',
      date: '2026-10-28',
      time: '09:00',
      settingsVersion: 3,
      createdAt: now,
      resubmit: {
        requestId: '3d7bdb53-c26e-46ed-81ec-9e7bdebd12ab',
        expectedVersion: 4,
        serviceSlug: 'cardiology',
        doctorSlug: 'doctor-one',
      },
    });

    expect(takePendingPublicBookingResume(now + PUBLIC_BOOKING_SELECTION_TTL_MS + 1)).toEqual({
      kind: 'expired',
      locale: 'ru',
      resubmitRequired: true,
    });
  });

  it('maps structured API errors and treats ambiguous outcomes as unsafe to resubmit with a new key', () => {
    const conflict = {
      isAxiosError: true,
      response: { status: 409, data: { detail: { code: 'booking_time_unavailable' } } },
    };
    const ambiguous = { isAxiosError: true, request: {} };
    const reconciliation = {
      isAxiosError: true,
      response: { status: 409, data: { code: 'idempotency_reconciliation_required' } },
    };
    const rejected = {
      isAxiosError: true,
      response: { status: 422, data: { detail: { code: 'booking_time_unavailable' } } },
    };

    expect(getPublicBookingErrorCode(conflict)).toBe('booking_time_unavailable');
    expect(isUnknownPublicBookingOutcome(ambiguous)).toBe(true);
    expect(isUnknownPublicBookingOutcome(reconciliation)).toBe(true);
    expect(isUnknownPublicBookingOutcome(rejected)).toBe(false);
    expect(getPublicBookingPath('ru')).toBe('/ru/booking');
    expect(getPublicBookingPath('uz-Latn')).toBe('/booking');
  });

  it('recognizes the backend patient-profile-required error reason', () => {
    const missingPatientProfile = {
      isAxiosError: true,
      response: {
        status: 404,
        data: { detail: { reason: 'patient_profile_required' } },
      },
    };
    const unrelatedReason = {
      isAxiosError: true,
      response: {
        status: 404,
        data: { detail: { reason: 'unrelated_not_found' } },
      },
    };

    expect(getPublicBookingErrorCode(missingPatientProfile)).toBe('patient_profile_required');
    expect(getPublicBookingErrorCode(unrelatedReason)).toBeNull();
  });
});
