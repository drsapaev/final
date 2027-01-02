import { api } from './client';
import type { components } from '../types/api';
import type {
  QueueSpecialist,
  QueueData,
  QueuePayload,
  ReceptionState,
  ReceptionSlotArgs,
  CallNextQueueArgs,
  OpenReceptionArgs,
  CloseReceptionArgs,
  QrData,
  QueueActionResponse,
  QueueJoinSessionData,
  QrTokenInfo,
  QueueProfilesResponse,
} from '../types/domain/queue';
import {
  mapQueueSpecialistDtos,
  mapQueueDataDto,
  mapQueuePayloadDto,
  mapQrDataDto,
  mapQueueActionResponseDto,
} from './mappers';

const withParams = (params: Record<string, unknown>): Record<string, unknown> =>
  Object.fromEntries(
    Object.entries(params || {}).filter(
      ([, value]) => value !== undefined && value !== null && value !== ''
    )
  );

export async function fetchAvailableSpecialists(): Promise<QueueSpecialist[]> {
  const response = await api.get('/queue/available-specialists');
  const payload = response.data?.specialists ?? response.data ?? [];
  return mapQueueSpecialistDtos(payload);
}

export async function fetchPublicQueueProfiles(): Promise<QueueProfilesResponse> {
  const response = await api.get('/queues/profiles/public');
  return (response.data as QueueProfilesResponse) ?? { profiles: [] };
}

export type MorningPoster = components['schemas']['MorningPosterResponse'];

export async function createMorningPoster(
  request: components['schemas']['MorningPosterRequest']
): Promise<MorningPoster> {
  const { data } = await api.post<MorningPoster>('/queue/admin/morning-qr', request);
  if (data.target_date !== request.target_date || data.scope !== request.scope ||
      (data.specialist_id ?? null) !== (request.specialist_id ?? null) ||
      !data.qr_code_base64?.startsWith('data:image/png;base64,')) {
    throw new Error('Invalid poster response');
  }
  return data;
}

export async function fetchQrTokenInfo(token: string): Promise<QrTokenInfo> {
  const response = await api.get(`/queue/qr-tokens/${token}/info`);
  return response.data as QrTokenInfo;
}

export async function startQueueJoinSession(token: string): Promise<QueueJoinSessionData> {
  const response = token.startsWith('morning1.')
    ? await api.post('/queue/morning-qr/start', { token })
    : await api.post('/queue/join/start', { token });
  return response.data as QueueJoinSessionData;
}

export async function completeQueueJoinSession(payload: Record<string, unknown>): Promise<QueueActionResponse> {
  const response = await api.post('/queue/join/complete', payload);
  return mapQueueActionResponseDto(response.data as Record<string, unknown>);
}

/** Round-11 (review P1-2): the READ-ONLY recovery oracle — classifies an
 * outstanding attempt against the typed payload WITHOUT any business
 * effect. `/queue/join/complete` must never be used as the ownership
 * probe: for a still-pending session its first claim EXECUTES the join.
 * `result` (only for `joined_match`) is the saved first-attempt response,
 * mapped through the same mapper the complete responses go through. */
export interface QueueJoinProbeResult {
  outcome:
    | 'joined_match'
    | 'joined_mismatch'
    | 'joined_owner_unknown'
    | 'pending_unbound'
    | 'processing'
    | 'expired'
    | 'not_found';
  result: QueueActionResponse | null;
}

export async function probeQueueJoinSession(payload: Record<string, unknown>): Promise<QueueJoinProbeResult> {
  const response = await api.post('/queue/join/probe', payload);
  const data = response.data as { outcome?: string; result?: Record<string, unknown> | null };
  return {
    outcome: (data.outcome ?? 'processing') as QueueJoinProbeResult['outcome'],
    result: data.result ? mapQueueActionResponseDto(data.result) : null,
  };
}

export async function fetchQueuesToday(targetDate: string): Promise<QueuePayload> {
  const response = await api.get('/registrar/queues/today', {
    params: withParams({ target_date: targetDate }),
  });
  return mapQueuePayloadDto(response.data as Record<string, unknown>);
}

export type QueueTransferTargets = components['schemas']['QueueTransferTargetsResponse'];
export type QueueTransferReason = components['schemas']['QueueTransferRequest']['reason_code'];
type QueueTransferResult = components['schemas']['QueueTransferResponse'];

export async function fetchQueueEntryTransferTargets(entryId: number): Promise<QueueTransferTargets> {
  const { data } = await api.get<QueueTransferTargets>(
    `/registrar/queue/entries/${entryId}/transfer-targets`
  );
  if (data.entry_id !== entryId || !Array.isArray(data.targets)) throw new Error('Invalid transfer targets');
  return data;
}

export async function transferQueueEntry(
  entryId: number, targetQueueId: number, source: QueueTransferTargets, reason: QueueTransferReason,
): Promise<QueueTransferResult> {
  if (entryId !== source.entry_id || !source.targets.some(t => t.queue_id === targetQueueId)) {
    throw new Error('Invalid transfer selection');
  }
  const request: components['schemas']['QueueTransferRequest'] = {
    target_queue_id: targetQueueId, source_queue_id: source.queue_id,
    source_number: source.number, reason_code: reason,
  };
  const { data } = await api.post<QueueTransferResult>(
    `/registrar/queue/entries/${entryId}/transfer`, request
  );
  if (data.entry_id !== entryId || data.source_queue_id !== source.queue_id ||
      data.source_number !== source.number || data.target_queue_id !== targetQueueId ||
      !Number.isSafeInteger(data.target_number) || data.target_number <= 0) {
    throw new Error('Invalid transfer result');
  }
  return data;
}

export async function generateDoctorQrToken({
  specialistId,
  department,
  targetDate,
  expiresHours = 24,
}: {
  specialistId: string | number;
  department?: string;
  targetDate: string;
  expiresHours?: number;
}): Promise<QrData> {
  const payload = {
    specialist_id: Number(specialistId),
    department: department || 'general',
    target_date: targetDate,
    expires_hours: expiresHours,
  };
  const response = await api.post('/queue/admin/qr-tokens/generate', payload);
  return mapQrDataDto(response.data as Record<string, unknown>);
}

export async function generateClinicQrToken({
  targetDate,
  expiresHours = 24,
}: {
  targetDate?: string;
  expiresHours?: number;
}): Promise<QrData> {
  const payload = {
    ...(targetDate ? { target_date: targetDate } : {}),
    expires_hours: expiresHours,
  };
  const response = await api.post(
    '/queue/admin/qr-tokens/generate-clinic',
    payload
  );
  return mapQrDataDto(response.data as Record<string, unknown>);
}

// Preserve the original timestamp (including fractional seconds and offset).
// A JS Date round-trip would change the PostgreSQL concurrency token.
const validOpening = (value: unknown): value is string =>
  typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/.test(value)
  && Number.isFinite(Date.parse(value));

function isProvenSameOriginReception(params: Record<string, unknown>): boolean {
  // Axios resolves the real configured API base and params. If it cannot
  // resolve an absolute same-origin HTTP(S) URL, do not add a non-simple
  // request header: cross-origin deployments must keep their CORS contract.
  try {
    const browserOrigin = globalThis.location?.origin;
    if (!browserOrigin || typeof api.getUri !== 'function') return false;
    const target = new URL(api.getUri({ url: '/registrar/reception', params }));
    return ['http:', 'https:'].includes(target.protocol) && target.origin === browserOrigin
      && !target.username && !target.password;
  } catch { return false; }
}

export async function fetchReceptionState({
  targetDate, specialistId, freshRead = false,
}: ReceptionSlotArgs & { freshRead?: boolean }): Promise<ReceptionState> {
  // The existing stock service worker keys its fallback by the full Request
  // URL. A date/specialist-only GET can replay an older confirmation after a
  // network failure. Only the click-time implicit QR read needs a new key.
  // Use independent randomness (not a clock); if unavailable, fail closed.
  // No persistent client state or backend contract change; the no-store
  // request header is only added for a proven same-origin Axios target.
  const freshKey = freshRead
    ? Array.from(globalThis.crypto.getRandomValues(new Uint8Array(16)),
        byte => byte.toString(16).padStart(2, '0')).join('')
    : undefined;
  const params = { day: targetDate, specialist_id: specialistId, ...(freshKey ? { _reception_fresh: freshKey } : {}) };
  const { data } = await api.get<ReceptionState>('/registrar/reception', {
    params,
    ...(freshKey && isProvenSameOriginReception(params) ? { headers: { 'Cache-Control': 'no-store' } } : {}),
  });
  if (typeof data?.clinic_date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(data.clinic_date)
    || !Array.isArray(data.queues)) throw new Error('Invalid reception state');
  const ids = new Set<number>();
  for (const row of data.queues) {
    if (!Number.isSafeInteger(row?.id) || row.id <= 0 || ids.has(row.id)
      || typeof row.active !== 'boolean' || (row.opened_at !== null && !validOpening(row.opened_at))
      || (row.tag !== null && typeof row.tag !== 'string')
      || (row.cabinet !== null && typeof row.cabinet !== 'string')
      || (row.can_call_next !== undefined && typeof row.can_call_next !== 'boolean')) {
      throw new Error('Invalid daily queue');
    }
    ids.add(row.id);
  }
  return data;
}

export async function openReceptionSlot({
  targetDate, specialistId, dailyQueueId,
}: OpenReceptionArgs): Promise<QueueActionResponse> {
  // Zero is the server's compare-and-create guard for a confirmed empty list.
  if (!Number.isSafeInteger(dailyQueueId) || dailyQueueId < 0) throw new Error('Invalid daily queue');
  const response = await api.post('/registrar/open-reception', null, {
    params: {
      day: targetDate,
      specialist_id: specialistId,
      daily_queue_id: dailyQueueId,
    },
  });
  return mapQueueActionResponseDto(response.data as Record<string, unknown>);
}

// UX Audit Registrar #7: closeReceptionSlot — закрытие приёма.
// P2 ARCHITECTURE AUDIT: backend mounts this at /queue/legacy/close
// (queue.py is mounted with prefix="/queue/legacy" in api.py:389).
// The previous /queue/close path was a frontend orphan — no backend match.
export async function closeReceptionSlot({
  targetDate, specialistId, dailyQueueId, expectedOpenedAt,
}: CloseReceptionArgs): Promise<QueueActionResponse> {
  if (!Number.isSafeInteger(dailyQueueId) || dailyQueueId <= 0 || !validOpening(expectedOpenedAt)) {
    throw new Error('Invalid reception version');
  }
  const response = await api.post('/queue/legacy/close', null, {
    params: {
      day: targetDate,
      specialist_id: specialistId,
      daily_queue_id: dailyQueueId,
      expected_opened_at: expectedOpenedAt,
    },
  });
  return mapQueueActionResponseDto(response.data as Record<string, unknown>);
}

export async function callNextQueuePatient({
  specialistId,
  targetDate,
  expectedDailyQueueId,
}: CallNextQueueArgs): Promise<QueueActionResponse> {
  if (expectedDailyQueueId !== undefined
    && (!Number.isSafeInteger(expectedDailyQueueId) || expectedDailyQueueId <= 0)) {
    throw new Error('Invalid expected daily queue');
  }
  const response = await api.post(
    `/queue/${Number(specialistId)}/call-next`,
    null,
    {
      params: withParams({ target_date: targetDate, expected_daily_queue_id: expectedDailyQueueId }),
    }
  );
  return mapQueueActionResponseDto(response.data as Record<string, unknown>);
}

/**
 * Массовое создание записей в очереди (при добавлении новых услуг)
 * @returns {Promise<QueueActionResponse>}
 */
export async function createQueueEntriesBatch({
  patientId,
  source,
  services,
}: {
  patientId: string | number;
  source: string;
  services: Array<{ specialist_id: string | number; service_id: string | number; quantity?: number }>;
}): Promise<QueueActionResponse> {
  const payload = {
    patient_id: Number(patientId),
    source,
    services: services.map((service) => ({
      specialist_id: Number(service.specialist_id),
      service_id: Number(service.service_id),
      quantity: Number(service.quantity || 1),
    })),
  };
  const response = await api.post(
    '/registrar-integration/queue/entries/batch',
    payload
  );
  return mapQueueActionResponseDto(response.data as Record<string, unknown>);
}

export async function applyRegistrarEditDelta({
  patientId,
  targetDate,
  patientData,
  services,
  paymentMethod = 'cash',
  discountMode = 'none',
  allFree = false,
  existingQueueEntryIds = [],
  // R-08 fix: optimistic locking — map of entry_id → ISO updated_at string.
  expectedEntryUpdatedAt = null,
  // Codex R4 PR 3095 (P1): привязка подтверждённой edit-квоты к команде.
  quoteToken = null,
}: {
  patientId: string | number;
  targetDate: string;
  patientData?: Record<string, unknown> | null;
  services: Array<{ service_id: string | number; quantity?: unknown; specialist_id?: string | number | null; queue_entry_id?: string | number | null }>;
  paymentMethod?: string;
  discountMode?: string;
  allFree?: boolean;
  existingQueueEntryIds?: Array<string | number>;
  expectedEntryUpdatedAt?: Record<string, string> | null;
  quoteToken?: string | null;
}): Promise<QueueActionResponse> {
  const payload: Record<string, unknown> = {
    patient_id: Number(patientId),
    target_date: targetDate,
    patient_data: patientData || null,
    payment_method: paymentMethod,
    discount_mode: discountMode,
    all_free: Boolean(allFree),
    services: (services || []).map((service) => ({
      service_id: Number(service.service_id),
      quantity: service.quantity === 0 ? 0 : Number(service.quantity || 1),
      specialist_id: service.specialist_id === null || service.specialist_id === undefined
        ? null
        : Number(service.specialist_id),
      // Codex R10 #3115 (P1): идентичность исходной записи позиции доходит до
      // API — иначе backend при одном service_id под разными врачами/записями
      // мутирует «ближайшую» запись по глобальному preferred-набору, а не ту,
      // которую редактирует регистратор (buildEditDeltaTargetItems её уже
      // проставляет). Отсутствует → null: глобальный контракт без изменений.
      queue_entry_id: service.queue_entry_id === null || service.queue_entry_id === undefined
        ? null
        : Number(service.queue_entry_id),
    })),
    existing_queue_entry_ids: (existingQueueEntryIds || [])
      .filter((id) => id !== null && id !== undefined && id !== '')
      .map((id) => Number(id)),
  };
  // R-08 fix: add optimistic locking map if provided
  if (expectedEntryUpdatedAt && typeof expectedEntryUpdatedAt === 'object') {
    payload.expected_entry_updated_at = expectedEntryUpdatedAt;
  }
  // Codex R4 PR 3095 (P1): привязка подтверждённой edit-квоты
  if (quoteToken) {
    payload.quote_token = quoteToken;
  }
  const response = await api.post('/registrar/cart/edit-delta', payload);
  return mapQueueActionResponseDto(response.data as Record<string, unknown>);
}

/**
 * Обновление существующей QR-записи (вместо создания новой)
 * ⭐ SSOT: Этот endpoint обновляет существующую запись в очереди,
 * предотвращая создание дубликатов при редактировании QR-записей в мастере
 * @returns {Promise<QueueActionResponse>}
 */
export async function updateOnlineQueueEntry({
  entryId,
  patientData,
  visitType,
  discountMode,
  services,
  allFree = false,
  aggregatedIds = null,
  quoteToken = null,
}: {
  entryId: string | number;
  patientData: Record<string, unknown> | null;
  visitType: string;
  discountMode: string;
  services: Array<{ service_id: string | number; quantity?: unknown }>;
  allFree?: boolean;
  aggregatedIds?: Array<string | number> | null;
  quoteToken?: string | null;
}): Promise<QueueActionResponse> {
  const payload = {
    patient_data: patientData,
    visit_type: visitType,
    discount_mode: discountMode,
    services: services.map((service) => ({
      service_id: Number(service.service_id),
      quantity: Number(service.quantity || 1),
    })),
    all_free: allFree,
    aggregated_ids: aggregatedIds,
    // Codex R4 PR 3095 (P1): привязка подтверждённой full-update квоты
    ...(quoteToken ? { quote_token: quoteToken } : {}),
  };
  const response = await api.put(
    `/queue/online-entry/${Number(entryId)}/full-update`,
    payload
  );
  return mapQueueActionResponseDto(response.data as Record<string, unknown>);
}

/** Helper for callers that need QueueData (not QueuePayload) directly. */
export async function fetchQueueDataForDoctor(
  targetDate: string,
  specialistId: string | number,
): Promise<QueueData | null> {
  const payload = await fetchQueuesToday(targetDate);
  if (!payload?.queues) return null;
  const id = Number(specialistId);
  return (
    payload.queues.find((q) => {
      const sid = q.specialist_id;
      return sid !== undefined && sid !== null && Number(sid) === id;
    }) ?? null
  );
}
