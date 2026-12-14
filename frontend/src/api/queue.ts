import { api } from './client';
import type {
  QueueSpecialist,
  QueueData,
  QueuePayload,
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

export async function fetchQrTokenInfo(token: string): Promise<QrTokenInfo> {
  const response = await api.get(`/queue/qr-tokens/${token}/info`);
  return response.data as QrTokenInfo;
}

export async function startQueueJoinSession(token: string): Promise<QueueJoinSessionData> {
  const response = await api.post('/queue/join/start', { token });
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

export interface ReceptionQueue {
  id: number;
  tag: string | null;
  cabinet: string | null;
  active: boolean;
  opened_at: string | null;
}

export async function fetchQueueReceptionState({ targetDate, specialistId }: {
  targetDate: string; specialistId: string | number;
}): Promise<{ queues: ReceptionQueue[]; clinic_date: string }> {
  const { data } = await api.get('/registrar/reception', {
    params: withParams({ day: targetDate, specialist_id: specialistId }),
  });
  if (!Array.isArray(data?.queues) || !data.clinic_date) throw new Error('Invalid reception state');
  return data;
}

export interface QueueTransferTarget {
  queue_id: number;
  doctor_id: number;
  doctor_name: string;
  cabinet: string | null;
}

export interface QueueTransferTargets {
  cabinet?: string | null;
  entry_id: number;
  queue_id: number;
  number: number;
  doctor_id: number;
  doctor_name: string;
  queue_tag: string | null;
  targets: QueueTransferTarget[];
}

export interface QueueTransferResult {
  entry_id: number;
  source_queue_id: number;
  target_queue_id: number;
  source_doctor_id: number;
  target_doctor_id: number;
  source_number: number;
  target_number: number;
}

/** Return only valid same-day doctor queues for one waiting queue entry. */
export async function fetchQueueEntryTransferTargets(entryId: number): Promise<QueueTransferTargets> {
  const response = await api.get(
    `/registrar/queue/entries/${Number(entryId)}/transfer-targets`
  );
  return response.data as QueueTransferTargets;
}

/** Explicitly move one waiting queue entry to a selected doctor queue. */
export async function transferQueueEntry(
  entryId: number,
  targetQueueId: number,
  source: QueueTransferTargets, reason: string,
): Promise<QueueTransferResult> {
  const response = await api.post(
    `/registrar/queue/entries/${Number(entryId)}/transfer`,
    { target_queue_id: Number(targetQueueId), source_queue_id: source.queue_id, source_number: source.number, reason_code: reason },
  );
  return response.data as QueueTransferResult;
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
  targetDate: string;
  expiresHours?: number;
}): Promise<QrData> {
  const payload = {
    target_date: targetDate,
    expires_hours: expiresHours,
  };
  const response = await api.post(
    '/queue/admin/qr-tokens/generate-clinic',
    payload
  );
  return mapQrDataDto(response.data as Record<string, unknown>);
}

export async function openReceptionSlot({
  day, dailyQueueId,
  specialistId,
}: {
  day: string; dailyQueueId?: number;
  specialistId: string | number;
}): Promise<QueueActionResponse> {
  const response = await api.post('/registrar/open-reception', null, {
    params: {
      day,
      specialist_id: specialistId, daily_queue_id: dailyQueueId,
    },
  });
  return mapQueueActionResponseDto(response.data as Record<string, unknown>);
}

// UX Audit Registrar #7: closeReceptionSlot — закрытие приёма.
// P2 ARCHITECTURE AUDIT: backend mounts this at /queue/legacy/close
// (queue.py is mounted with prefix="/queue/legacy" in api.py:389).
// The previous /queue/close path was a frontend orphan — no backend match.
export async function closeReceptionSlot({
  day, dailyQueueId, expectedOpenedAt,
  specialistId,
}: {
  day: string; dailyQueueId?: number; expectedOpenedAt?: string;
  specialistId: string | number;
}): Promise<QueueActionResponse> {
  const response = await api.post('/queue/legacy/close', null, {
    params: {
      day,
      specialist_id: specialistId, daily_queue_id: dailyQueueId, expected_opened_at: expectedOpenedAt,
    },
  });
  return mapQueueActionResponseDto(response.data as Record<string, unknown>);
}

export async function callNextQueuePatient({
  specialistId,
  targetDate,
}: {
  specialistId: string | number;
  targetDate: string;
}): Promise<QueueActionResponse> {
  const response = await api.post(
    `/queue/${Number(specialistId)}/call-next`,
    null,
    {
      params: withParams({ target_date: targetDate }),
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
