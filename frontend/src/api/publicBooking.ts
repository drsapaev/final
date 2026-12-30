import { isAxiosError } from 'axios';
import { api, type AuthSessionRequestConfig } from './client';
import type {
  AppointmentDto,
  PublicBookingAvailabilityDto,
  PublicBookingAttemptRecoveryCreateDto,
  PublicBookingAttemptRecoveryOperationDto,
  PublicBookingAttemptRecoveryOutDto,
  PublicBookingOptionsDto,
  PublicBookingRequestCreateDto,
  PublicBookingRequestListOutDto,
  PublicBookingRequestOutDto,
  PublicBookingRequestPatientOutDto,
  PublicBookingRequestStatusDto,
} from '../types/api';

export type PublicBookingLocale = 'ru' | 'uz-Latn';

export type PublicBookingOptions = PublicBookingOptionsDto;
export type PublicBookingAvailability = PublicBookingAvailabilityDto;
export type PublicBookingRequestBody = PublicBookingRequestCreateDto;
export type PublicBookingRequestResult = PublicBookingRequestPatientOutDto;
export type PatientConfirmedPublicBookingResult = Pick<AppointmentDto, 'id' | 'appointment_date'> & {
  appointment_time: string;
  status: 'scheduled';
  timezone: 'Asia/Tashkent';
};

export interface PublicBookingRequestResubmitBody {
  expected_version: number;
  appointment_date: string;
  appointment_time: string;
  expected_settings_version: number;
}

export interface PublicBookingSelection {
  locale: PublicBookingLocale;
  serviceSlug: string;
  doctorSlug: string;
  date: string;
  time: string;
  settingsVersion: number;
  mode?: PublicBookingOptions['mode'];
  createdAt: number;
  resubmit?: PublicBookingResubmitSelection;
}

export interface PublicBookingResubmitSelection {
  requestId: string;
  expectedVersion: number;
  serviceSlug: string;
  doctorSlug: string;
}

export type PublicBookingResume =
  | { kind: 'selection'; selection: PublicBookingSelection }
  | { kind: 'expired'; locale: PublicBookingLocale; resubmitRequired?: true };

export const PUBLIC_BOOKING_SELECTION_TTL_MS = 15 * 60 * 1000;

/** Detect the short-lived, history-state handoff used when a patient must sign in before resubmitting. */
export function hasPublicBookingResubmitHandoff(state: unknown): boolean {
  return Boolean(state && typeof state === 'object'
    && Object.prototype.hasOwnProperty.call(state, 'publicBookingResubmitRequired'));
}

/** Read only a supported locale from a resubmit handoff; never treat its state as a URL. */
export function getPublicBookingResubmitHandoffLocale(state: unknown): PublicBookingLocale | null {
  if (!hasPublicBookingResubmitHandoff(state)) return null;
  const candidate = state as { publicBookingLocale?: unknown };
  return isLocale(candidate.publicBookingLocale) ? candidate.publicBookingLocale : null;
}

// Booking GET responses are no-store. Adding Cache-Control to the request
// would fail the API's CORS preflight on the public site.
const optionsPath = '/public-site/booking-options';
const availabilityPath = '/public-site/availability';
const patientRequestsPath = '/patients/booking-requests';
const patientAppointmentsPath = '/patients/public-booking/appointments';
const patientAttemptRecoveryPath = '/patients/public-booking/attempt-recovery';

export type PublicBookingAttemptRecoveryOperation = PublicBookingAttemptRecoveryOperationDto;
export type PublicBookingAttemptRecovery = PublicBookingAttemptRecoveryOutDto;

export type PatientPublicBookingRequest = PublicBookingRequestOutDto;
export type PatientPublicBookingRequestStatus = PublicBookingRequestStatusDto;

export async function listPatientPublicBookingRequests(input: {
  limit?: number;
  offset?: number;
} = {}): Promise<PatientPublicBookingRequest[]> {
  const response = await api.get<PublicBookingRequestListOutDto>(patientRequestsPath, {
    params: { limit: input.limit ?? 50, offset: input.offset ?? 0 },
  });
  return response.data.items;
}

export async function withdrawPatientPublicBookingRequest(
  requestId: string,
  expectedVersion: number,
): Promise<PatientPublicBookingRequest> {
  const response = await api.post<PatientPublicBookingRequest>(
    `${patientRequestsPath}/${encodeURIComponent(requestId)}/withdraw`,
    { expected_version: expectedVersion },
  );
  return response.data;
}

function bookingMutationConfig(idempotencyKey: string, sessionGeneration: number): AuthSessionRequestConfig {
  return {
    headers: { 'Idempotency-Key': idempotencyKey },
    expectedAuthSessionGeneration: sessionGeneration,
  };
}

export async function getPatientPublicBookingAttemptRecovery(
  sessionGeneration: number,
): Promise<PublicBookingAttemptRecovery | null> {
  const config: AuthSessionRequestConfig = {
    expectedAuthSessionGeneration: sessionGeneration,
  };
  const response = await api.get<PublicBookingAttemptRecovery | null>(
    patientAttemptRecoveryPath,
    config,
  );
  return response.data;
}

export async function createPatientPublicBookingAttemptRecovery(input: {
  operation: PublicBookingAttemptRecoveryOperation;
  requestId?: string;
  idempotencyKey: string;
  requestBody: string;
  sessionGeneration: number;
}): Promise<PublicBookingAttemptRecovery> {
  const payload: PublicBookingAttemptRecoveryCreateDto = {
    operation: input.operation,
    request_id: input.requestId ?? null,
    idempotency_key: input.idempotencyKey,
    request_body: input.requestBody,
  };
  const config: AuthSessionRequestConfig = {
    expectedAuthSessionGeneration: input.sessionGeneration,
  };
  const response = await api.post<PublicBookingAttemptRecovery>(
    patientAttemptRecoveryPath,
    payload,
    config,
  );
  return response.data;
}

export async function resolvePatientPublicBookingAttemptRecovery(
  attemptId: string,
  sessionGeneration: number,
): Promise<void> {
  const config: AuthSessionRequestConfig = {
    expectedAuthSessionGeneration: sessionGeneration,
  };
  await api.delete(
    `${patientAttemptRecoveryPath}/${encodeURIComponent(attemptId)}`,
    config,
  );
}

/** Replay a stored request body as the same byte-for-byte JSON string and key. */
export async function submitPatientPublicBookingAttemptRecovery(
  attempt: PublicBookingAttemptRecovery,
  sessionGeneration: number,
): Promise<void> {
  const mutationConfig = bookingMutationConfig(
    attempt.idempotency_key, sessionGeneration,
  );
  const config: AuthSessionRequestConfig = {
    ...mutationConfig,
    headers: {
      ...mutationConfig.headers,
      'Content-Type': 'application/json',
    },
  };
  if (attempt.operation === 'resubmit_request') {
    if (!attempt.request_id) throw new Error('Invalid stored resubmit operation');
    await api.post<PatientPublicBookingRequest>(
      `${patientRequestsPath}/${encodeURIComponent(attempt.request_id)}/resubmit`,
      attempt.request_body,
      config,
    );
    return;
  }
  if (attempt.operation === 'confirmed_appointment') {
    await api.post<PatientConfirmedPublicBookingResult>(
      patientAppointmentsPath,
      attempt.request_body,
      config,
    );
    return;
  }
  await api.post<PublicBookingRequestResult>(
    patientRequestsPath,
    attempt.request_body,
    config,
  );
}

export async function resubmitPatientPublicBookingRequest(
  requestId: string,
  body: PublicBookingRequestResubmitBody,
  idempotencyKey: string,
  sessionGeneration: number,
): Promise<PatientPublicBookingRequest> {
  const response = await api.post<PatientPublicBookingRequest>(
    `${patientRequestsPath}/${encodeURIComponent(requestId)}/resubmit`,
    body,
    bookingMutationConfig(idempotencyKey, sessionGeneration),
  );
  return response.data;
}

let pendingResume: PublicBookingResume | null = null;

function isLocale(value: unknown): value is PublicBookingLocale {
  return value === 'ru' || value === 'uz-Latn';
}

function isDate(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function isTime(value: unknown): value is string {
  return typeof value === 'string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value);
}

function isSelection(value: unknown): value is PublicBookingSelection {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Partial<PublicBookingSelection>;
  return isLocale(candidate.locale)
    && typeof candidate.serviceSlug === 'string'
    && candidate.serviceSlug.length > 0
    && candidate.serviceSlug.length <= 120
    && typeof candidate.doctorSlug === 'string'
    && candidate.doctorSlug.length > 0
    && candidate.doctorSlug.length <= 120
    && isDate(candidate.date)
    && isTime(candidate.time)
    && Number.isSafeInteger(candidate.settingsVersion)
    && (candidate.settingsVersion ?? -1) >= 0
    && (candidate.mode === undefined
      || candidate.mode === 'registrar_request'
      || candidate.mode === 'confirmed_appointment')
    && Number.isSafeInteger(candidate.createdAt)
    && (candidate.createdAt ?? 0) > 0
    && (candidate.resubmit === undefined || isResubmitSelection(candidate.resubmit, candidate));
}

function isResubmitSelection(value: unknown, selection: Partial<PublicBookingSelection>): value is PublicBookingResubmitSelection {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Partial<PublicBookingResubmitSelection>;
  return typeof candidate.requestId === 'string'
    && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(candidate.requestId)
    && Number.isSafeInteger(candidate.expectedVersion)
    && (candidate.expectedVersion ?? 0) >= 1
    && candidate.serviceSlug === selection.serviceSlug
    && candidate.doctorSlug === selection.doctorSlug;
}

export async function getPublicBookingOptions(
  locale: PublicBookingLocale,
  signal?: AbortSignal,
): Promise<PublicBookingOptions> {
  const read = (timeout?: number) => api.get<PublicBookingOptions>(optionsPath, {
    params: { locale },
    signal,
    ...(timeout !== undefined && { timeout }),
  });
  const retryDeadline = Date.now() + 8_000;
  const retryDelay = 200;
  try {
    return (await read()).data;
  } catch (error) {
    if (!isAxiosError(error) || signal?.aborted) throw error;
    const { response } = error;
    const headers = response?.headers;
    const retryAfter = typeof headers?.get === 'function'
      ? headers.get('Retry-After')
      : Object.entries(headers ?? {}).find(([name]) => name.toLowerCase() === 'retry-after')?.[1];
    // A structured 503 can indicate invalid clinic settings. Leave it closed.
    const transient = response
      ? [502, 504].includes(response.status) && retryAfter == null
      : error.code === 'ERR_NETWORK';
    if (!transient || Date.now() + retryDelay >= retryDeadline) throw error;
    await new Promise(resolve => setTimeout(resolve, retryDelay));
    const remaining = retryDeadline - Date.now();
    if (signal?.aborted || remaining <= 0) throw error;
    return (await read(remaining)).data;
  }
}

export async function getPublicBookingAvailability(input: {
  serviceSlug: string;
  doctorSlug: string;
  date: string;
  signal?: AbortSignal;
}): Promise<PublicBookingAvailability> {
  const response = await api.get<PublicBookingAvailability>(availabilityPath, {
    params: {
      service_slug: input.serviceSlug,
      doctor_slug: input.doctorSlug,
      date: input.date,
    },
    signal: input.signal,
  });
  return response.data;
}

export async function createPatientPublicBookingRequest(
  body: PublicBookingRequestBody,
  idempotencyKey: string,
  sessionGeneration: number,
): Promise<PublicBookingRequestResult> {
  const response = await api.post<PublicBookingRequestResult>(
    patientRequestsPath,
    body,
    bookingMutationConfig(idempotencyKey, sessionGeneration),
  );
  return response.data;
}

export async function createPatientConfirmedPublicBookingAppointment(
  body: PublicBookingRequestBody,
  idempotencyKey: string,
  sessionGeneration: number,
): Promise<PatientConfirmedPublicBookingResult> {
  const response = await api.post<PatientConfirmedPublicBookingResult>(
    patientAppointmentsPath,
    body,
    bookingMutationConfig(idempotencyKey, sessionGeneration),
  );
  return response.data;
}

/** Keep selection only in this tab's memory while a patient signs in or activates a card. */
export function savePublicBookingSelection(selection: PublicBookingSelection): void {
  if (!isSelection(selection)) {
    pendingResume = null;
    return;
  }
  pendingResume = {
    kind: 'selection',
    selection: {
      ...selection,
      ...(selection.resubmit ? { resubmit: { ...selection.resubmit } } : {}),
    },
  };
}

/** Return the localized destination without exposing the selection in a URL or history state. */
export function getPendingPublicBookingLocale(now = Date.now()): PublicBookingLocale | null {
  if (!pendingResume) return null;
  if (pendingResume.kind === 'selection'
    && (now < pendingResume.selection.createdAt
      || now - pendingResume.selection.createdAt > PUBLIC_BOOKING_SELECTION_TTL_MS)) {
    pendingResume = {
      kind: 'expired',
      locale: pendingResume.selection.locale,
      ...(pendingResume.selection.resubmit ? { resubmitRequired: true } : {}),
    };
  }
  return pendingResume.kind === 'selection'
    ? pendingResume.selection.locale
    : pendingResume.locale;
}

/** Consume once after authentication; expired selection data is discarded before returning. */
export function takePendingPublicBookingResume(now = Date.now()): PublicBookingResume | null {
  const current = pendingResume;
  pendingResume = null;
  if (!current) return null;
  if (current.kind === 'expired') return current;
  if (now < current.selection.createdAt
    || now - current.selection.createdAt > PUBLIC_BOOKING_SELECTION_TTL_MS) {
    return {
      kind: 'expired',
      locale: current.selection.locale,
      ...(current.selection.resubmit ? { resubmitRequired: true } : {}),
    };
  }
  return current;
}

export function clearPendingPublicBookingSelection(): void {
  pendingResume = null;
}

export function getPublicBookingErrorCode(error: unknown): string | null {
  if (!isAxiosError(error)) return null;
  const data = error.response?.data;
  if (!data || typeof data !== 'object') return null;
  const payload = data as { code?: unknown; detail?: unknown };
  if (typeof payload.code === 'string') return payload.code;
  if (payload.detail && typeof payload.detail === 'object') {
    const detail = payload.detail as { code?: unknown; reason?: unknown };
    if (typeof detail.code === 'string') return detail.code;
    if (detail.reason === 'patient_profile_required') return detail.reason;
  }
  return null;
}

export function isPublicBookingRateLimited(error: unknown): boolean {
  return isAxiosError(error) && error.response?.status === 429;
}

export function isUnknownPublicBookingOutcome(error: unknown): boolean {
  if (!isAxiosError(error)) return true;
  const code = getPublicBookingErrorCode(error);
  return code === 'idempotency_uncertain_outcome'
    || code === 'idempotency_reconciliation_required'
    || code === 'idempotency_in_flight'
    || !error.response
    || (error.response?.status ?? 0) >= 500;
}

export function createPublicBookingIdempotencyKey(): string {
  const cryptoApi = globalThis.crypto;
  if (typeof cryptoApi?.randomUUID === 'function') return cryptoApi.randomUUID();
  if (typeof cryptoApi?.getRandomValues !== 'function') {
    throw new Error('Secure randomness is unavailable.');
  }
  const bytes = cryptoApi.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function getPublicBookingPath(locale: PublicBookingLocale): string {
  return locale === 'ru' ? '/ru/booking' : '/booking';
}
