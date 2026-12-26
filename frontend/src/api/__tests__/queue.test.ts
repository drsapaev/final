import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../client', () => ({
  api: {
    get: vi.fn(),
    post: vi.fn(),
    put: vi.fn(),
  },
}));

import { api } from '../client';
import {
  applyRegistrarEditDelta,
  completeQueueJoinSession,
  createMorningPoster,
  fetchPublicQueueProfiles,
  fetchQrTokenInfo,
  fetchQueuesToday,
  fetchReceptionOptions,
  openReceptionSlot,
  closeReceptionSlot,
  fetchQueueEntryTransferTargets,
  transferQueueEntry,
  startQueueJoinSession,
} from '../queue';
import { mapQueuePayloadDto } from '../mappers/queue';

// Cast api through unknown so we can call vitest mock methods on its
// members without fighting the real AxiosInstance type.
const apiMock = api as unknown as {
  get: ReturnType<typeof vi.fn>;
  post: ReturnType<typeof vi.fn>;
  put: ReturnType<typeof vi.fn>;
};

describe('queue API', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('sends only the selected ticket, original queue, number, reason and allowed target', async () => {
    const source = {
      entry_id: 8, number: 12, queue_id: 3, doctor_id: 1, doctor_name: 'SYNTHETIC-A',
      queue_tag: 'cardio', targets: [{ queue_id: 5, doctor_id: 2, doctor_name: 'SYNTHETIC-B' }],
    };
    apiMock.get.mockResolvedValueOnce({ data: source });
    expect(await fetchQueueEntryTransferTargets(8)).toEqual(source);
    expect(apiMock.get).toHaveBeenCalledWith('/registrar/queue/entries/8/transfer-targets');
    await expect(transferQueueEntry(8, 6, source, 'doctor_replacement')).rejects.toThrow();
    await expect(transferQueueEntry(7, 5, source, 'patient_request')).rejects.toThrow();
    expect(apiMock.post).not.toHaveBeenCalled();
    const data = { entry_id: 8, source_queue_id: 3, target_queue_id: 5, source_number: 12, target_number: 4 };
    apiMock.post.mockResolvedValueOnce({ data });
    expect(await transferQueueEntry(8, 5, source, 'patient_request')).toEqual(data);
    expect(apiMock.post).toHaveBeenCalledWith('/registrar/queue/entries/8/transfer', {
      target_queue_id: 5, source_queue_id: 3, source_number: 12, reason_code: 'patient_request',
    });
    apiMock.post.mockResolvedValueOnce({ data: { ...data, entry_id: 9 } });
    await expect(transferQueueEntry(8, 5, source, 'patient_request')).rejects.toThrow();
  });

  it('requests the selected future day and rejects a stale or misrouted sheet', async () => {
    const request = { target_date: '2031-01-05', scope: 'doctor' as const, specialist_id: 11 };
    const data = { ...request, qr_code_base64: 'data:image/png;base64,YQ==' };
    apiMock.post.mockResolvedValueOnce({ data });
    await expect(createMorningPoster(request)).resolves.toEqual(data);
    expect(apiMock.post).toHaveBeenCalledWith('/queue/admin/morning-qr', request);
    for (const change of [
      { target_date: '2031-01-04' }, { specialist_id: 12 }, { scope: 'clinic' },
      { qr_code_base64: 'invalid' },
    ]) {
      apiMock.post.mockResolvedValueOnce({ data: { ...data, ...change } });
      await expect(createMorningPoster(request)).rejects.toThrow('Invalid poster response');
    }
  });

  it('exchanges only printed morning addresses at the dedicated session endpoint', async () => {
    const token = 'morning1.SYNTHETIC';
    apiMock.post.mockResolvedValueOnce({ data: {} });
    await startQueueJoinSession(token);
    expect(apiMock.post).toHaveBeenCalledWith('/queue/morning-qr/start', { token });
  });

  it('loads public queue profiles', async () => {
    apiMock.get.mockResolvedValueOnce({ data: { items: [] } });
    const data = await fetchPublicQueueProfiles();

    expect(apiMock.get).toHaveBeenCalledWith('/queues/profiles/public');
    expect(data).toEqual({ items: [] });
  });

  it('loads QR token info by token', async () => {
    apiMock.get.mockResolvedValueOnce({ data: { valid: true } });
    const data = await fetchQrTokenInfo('token-123');

    expect(apiMock.get).toHaveBeenCalledWith('/queue/qr-tokens/token-123/info');
    expect(data).toEqual({ valid: true });
  });

  it('starts queue join session', async () => {
    apiMock.post.mockResolvedValueOnce({ data: { started: true } });
    const data = await startQueueJoinSession('token-abc');

    expect(apiMock.post).toHaveBeenCalledWith('/queue/join/start', { token: 'token-abc' });
    expect(data).toEqual({ started: true });
  });

  it('completes queue join session', async () => {
    const payload = { token: 'token-abc', patient_name: 'Test User' };
    apiMock.post.mockResolvedValueOnce({ data: { success: true } });
    const data = await completeQueueJoinSession(payload);

    expect(apiMock.post).toHaveBeenCalledWith('/queue/join/complete', payload);
    expect(data).toEqual({ success: true });
  });

  it('posts registrar edit deltas without create-like queue endpoints', async () => {
    apiMock.post.mockResolvedValueOnce({ data: { success: true, total_amount: 25000 } });

    const data = await applyRegistrarEditDelta({
      patientId: '42',
      targetDate: '2026-05-31',
      patientData: { full_name: 'Test Patient', sex: 'F' },
      services: [
        { service_id: '7', quantity: '2', specialist_id: null, queue_entry_id: 777 },
        { service_id: 8, quantity: 1, specialist_id: '3' },
      ],
      existingQueueEntryIds: ['10', 11],
    });

    expect(apiMock.post).toHaveBeenCalledWith('/registrar/cart/edit-delta', {
      patient_id: 42,
      target_date: '2026-05-31',
      patient_data: { full_name: 'Test Patient', sex: 'F' },
      payment_method: 'cash',
      discount_mode: 'none',
      all_free: false,
      // Codex R10 PR 3115 (P1): queue_entry_id (идентичность исходной записи
      // позиции) доходит до API; отсутствие — явный null (глобальный контракт).
      services: [
        { service_id: 7, quantity: 2, specialist_id: null, queue_entry_id: 777 },
        { service_id: 8, quantity: 1, specialist_id: 3, queue_entry_id: null },
      ],
      existing_queue_entry_ids: [10, 11],
    });
    expect(data).toEqual({ success: true, total_amount: 25000 });
  });
});

// REG-FE-034 (registrar audit ledger 3803): канонический конверт ответа
// /registrar/queues/today — объект с МАССИВОМ queues. Всё остальное
// (null, чужой конверт, отсутствие queues) — ошибка контракта, а не
// «пустая очередь»: замалчивание превращает регрессию API/прокси в
// «сегодня записей нет».
describe('queue API envelope fail-closed (REG-FE-034)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('mapQueuePayloadDto rejects null and non-object payloads instead of inventing an empty queue', () => {
    expect(() => mapQueuePayloadDto(null as never)).toThrow();
    expect(() => mapQueuePayloadDto(undefined as never)).toThrow();
    expect(() => mapQueuePayloadDto('nope' as never)).toThrow();
  });

  it('mapQueuePayloadDto rejects objects without a queues array', () => {
    expect(() => mapQueuePayloadDto({ message: 'temporary issue' } as never)).toThrow();
    expect(() => mapQueuePayloadDto({ queues: null } as never)).toThrow();
    expect(() => mapQueuePayloadDto({ other: [] } as never)).toThrow();
  });

  it('mapQueuePayloadDto passes a valid envelope through', () => {
    const payload = { queues: [] } as never;
    expect(mapQueuePayloadDto(payload)).toEqual({ queues: [] });
  });

  it('reads authoritative physical IDs, not the legacy specialty ordinal', async () => {
    const payload = { clinic_date: '2026-11-03', queues: [
      { id: 183, tag: null, cabinet: '1', opened_at: null, active: true },
      { id: 274, tag: 'cardiology', cabinet: '2', opened_at: '2026-11-03T08:00:00.123456+05:00', active: true },
    ] };
    apiMock.get.mockResolvedValueOnce({ data: payload });
    await expect(fetchReceptionOptions({ day: '2026-11-03', specialistId: 7 })).resolves.toEqual(payload);
    expect(apiMock.get).toHaveBeenCalledWith('/registrar/reception', { params: { day: '2026-11-03', specialist_id: 7 } });
  });

  it('rejects malformed and duplicate reception IDs', async () => {
    for (const row of [
      { id: 0, tag: 'cardiology', cabinet: null, opened_at: null, active: true },
      { id: 183, tag: 'cardiology', cabinet: null, opened_at: 'bad', active: true },
      { id: 183, tag: 'cardiology', cabinet: null, opened_at: null, active: 'true' },
    ]) {
      apiMock.get.mockResolvedValueOnce({ data: { clinic_date: '2026-11-03', queues: [row] } });
      await expect(fetchReceptionOptions({ day: '2026-11-03', specialistId: 7 })).rejects.toThrow();
    }
    const row = { id: 183, tag: 'cardiology', cabinet: null, opened_at: null, active: true };
    apiMock.get.mockResolvedValueOnce({ data: { clinic_date: '2026-11-03', queues: [row, row] } });
    await expect(fetchReceptionOptions({ day: '2026-11-03', specialistId: 7 })).rejects.toThrow();
  });

  it('binds open to exact queue ID or create-only zero, and close to original opened timestamp', async () => {
    apiMock.post.mockResolvedValue({ data: { success: true } });
    const day = '2026-11-03';
    const expectedOpenedAt = '2026-11-03T08:00:00.123456+05:00';
    await openReceptionSlot({ day, specialistId: 7, dailyQueueId: 0 });
    expect(apiMock.post).toHaveBeenLastCalledWith('/registrar/open-reception', null,
      { params: { day, specialist_id: 7, daily_queue_id: 0 } });
    await openReceptionSlot({ day, specialistId: 7, dailyQueueId: 183 });
    expect(apiMock.post).toHaveBeenLastCalledWith('/registrar/open-reception', null,
      { params: { day, specialist_id: 7, daily_queue_id: 183 } });
    await closeReceptionSlot({ day, specialistId: 7, dailyQueueId: 183, expectedOpenedAt });
    expect(apiMock.post).toHaveBeenLastCalledWith('/queue/legacy/close', null,
      { params: { day, specialist_id: 7, daily_queue_id: 183, expected_opened_at: expectedOpenedAt } });
    await expect(closeReceptionSlot({ day, specialistId: 7, dailyQueueId: 0, expectedOpenedAt })).rejects.toThrow();
    expect(apiMock.post).toHaveBeenCalledTimes(3);
  });

  it('fetchQueuesToday rejects a malformed 200 body', async () => {
    apiMock.get.mockResolvedValueOnce({ data: { message: 'unexpected envelope' } });
    await expect(fetchQueuesToday('2026-11-03')).rejects.toThrow();
    expect(apiMock.get).toHaveBeenCalledWith(
      '/registrar/queues/today',
      expect.objectContaining({ params: { target_date: '2026-11-03' } }),
    );
  });

  it('fetchQueuesToday rejects a null body', async () => {
    apiMock.get.mockResolvedValueOnce({ data: null });
    await expect(fetchQueuesToday('2026-11-03')).rejects.toThrow();
  });

  it('fetchQueuesToday resolves a valid empty envelope', async () => {
    apiMock.get.mockResolvedValueOnce({ data: { queues: [] } });
    await expect(fetchQueuesToday('2026-11-03')).resolves.toEqual({ queues: [] });
  });
});
