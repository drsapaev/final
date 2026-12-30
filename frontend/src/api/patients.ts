// ADR-0016: WrappedApiError replaced by canonical HttpApiError from types/errors.ts.
import type { HttpApiError } from '../types/errors';

function createWrappedError(message: string, extras: { status?: number; detail?: string; code?: string; response?: unknown }): HttpApiError & Error {
  const err = new Error(message) as HttpApiError & Error;
  err.status = extras.status;
  err.detail = extras.detail;
  // E-054 leftover 3: машиночитаемый код доменного дубля patients
  // (patient_phone_exists / patient_doc_exists) — распознавание дубликата
  // по коду вместо формулировок русской строки.
  err.code = extras.code;
  return err;
}

// E-054 leftover 3: backend возвращает структурный detail {code, message}
// для доменных дублей patients; легаси и прочие 400 несут строку. Нормализуем
// оба вида: message — человекочитаемый текст, code — только у структурных.
export const parsePatientErrorDetail = (detail: unknown): { message: string; code?: string } => {
  if (detail && typeof detail === 'object' && 'message' in (detail as Record<string, unknown>)) {
    const d = detail as { message?: unknown; code?: unknown };
    return {
      message: d.message == null ? '' : String(d.message),
      code: d.code == null ? undefined : String(d.code),
    };
  }
  return { message: detail == null ? '' : String(detail) };
};

/**
 * Patients API client — centralized wrapper over `api` from api/client.js.
 *
 * UX Audit Stage 3 (Wizard issue 5.1):
 * Раньше в AppointmentWizardV2.jsx было 13 raw fetch() вызовов к /patients/*
 * и /registrar/cart с дублированием:
 *   - URL-построения (`${API_BASE}/patients/?phone=...`)
 *   - Headers (Authorization, Content-Type)
 *   - JSON-parsing и error-handling
 *
 * Этот модуль инкапсулирует все patients/cart операции в одном месте.
 * Auth/CSRF/refresh-token обрабатываются централизованно через axios-interceptor
 * в api/client.js — здесь мы этим не занимаемся.
 *
 * Все методы возвращают Promise<data> (response.data) и бросают Error
 * с человекочитаемым сообщением при неудаче.
 */

import { api } from './client';
import logger from '../utils/logger';
import type { PatientDto } from '../types/api';
import type { Patient } from '../types/domain/clinic';
import { mapPatientDto, mapPatientDtos } from './mappers';

// =====================================================================
// PATIENTS API
// =====================================================================

// PatientDtoSchema strips unknown keys. Reject a second, contradictory
// patient identity before mapping, while both values are still available.
function hasConflictingPatientId(row: unknown): boolean {
  return typeof row === 'object' && row !== null && 'patient_id' in row &&
    row.patient_id != null && (!('id' in row) || row.patient_id !== row.id);
}

/**
 * Получить пациента по ID.
 * @returns {Promise<Patient>} Domain Patient (canonical)
 * @throws {Error} Если пациент не найден или сеть недоступна
 */
export async function getPatient(patientId: string | number, signal?: AbortSignal): Promise<Patient> {
  const response = await api.get<PatientDto>(`/patients/${patientId}`, { signal });
  if (String(response.data?.id) !== String(patientId) || hasConflictingPatientId(response.data)) {
    throw new Error('Patient identity mismatch');
  }
  return mapPatientDto(response.data);
}

/**
 * Создать нового пациента.
 * @param patientData - { full_name, phone, sex, last_name, first_name, ... }
 * @returns {Promise<Patient>} Created patient (domain)
 * @throws {Error} Если валидация не прошла (например, телефон уже существует)
 */
export async function createPatient(patientData: Record<string, unknown>): Promise<Patient> {
  try {
    const response = await api.post<PatientDto>('/patients/', patientData);
    return mapPatientDto(response.data);
  } catch (error) {
    // 400 — типичная ошибка «пациент уже существует» (теперь структурный
    // detail {code, message}, строковые детали совместимы)
    if ((error as HttpApiError)?.response?.status === 400) {
      const { message, code } = parsePatientErrorDetail(
        (error as HttpApiError)?.response?.data?.detail ?? 'Пациент с таким номером телефона уже существует',
      );
      throw createWrappedError(message, { status: 400, detail: message, code, response: (error as HttpApiError)?.response });
    }
    // Другие ошибки — пробрасываем с нормализованным сообщением
    const parsed = parsePatientErrorDetail(
      (error as HttpApiError)?.response?.data?.detail ?? (error as { message?: string })?.message ?? 'Ошибка создания пациента',
    );
    throw createWrappedError(parsed.message || 'Ошибка создания пациента', { status: (error as HttpApiError)?.response?.status as number | undefined, code: parsed.code, response: (error as HttpApiError)?.response });
  }
}

/**
 * Обновить пациента (PUT /patients/{id}).
 * @returns {Promise<Patient>} Updated patient (domain)
 */
export async function updatePatient(patientId: string | number, updateData: Record<string, unknown>): Promise<Patient> {
  try {
    const response = await api.put<PatientDto>(`/patients/${patientId}`, updateData);
    return mapPatientDto(response.data);
  } catch (error) {
    const status = (error as HttpApiError)?.response?.status;
    const { message, code } = parsePatientErrorDetail((error as HttpApiError)?.response?.data?.detail);
    logger.error('[patients API] updatePatient failed', { patientId, status, code, message });
    throw createWrappedError(message || `Ошибка обновления пациента (${status || 'network'})`, { status: status as number | undefined, code, response: (error as HttpApiError)?.response });
  }
}

/**
 * Найти пациентов по телефону.
 * @returns {Promise<Patient[]>} Массив найденных пациентов (домен)
 */
export async function searchPatientsByPhone(phone: string): Promise<Patient[]> {
  if (!phone) return [];
  const response = await api.get<unknown>('/patients/', {
    params: { phone },
  });
  return mapPatientDtos(response.data);
}

/**
 * Найти пациентов по произвольному запросу (ФИО, телефон, ID).
 * @param query - Минимум 2 символа
 * @returns {Promise<Patient[]>} Массив найденных пациентов (домен)
 */
export async function searchPatients(
  query: string,
  options?: { skip?: number; limit?: number; signal?: AbortSignal },
): Promise<Patient[]> {
  if (!query || query.length < 2) return [];
  const { signal, ...pagination } = options ?? {};
  const response = await api.get<unknown>('/patients/', {
    params: { q: query, ...pagination },
    signal,
  });
  if (!Array.isArray(response.data)) throw new Error('Invalid patient search response');
  const patients = mapPatientDtos(response.data.filter(row => !hasConflictingPatientId(row)));
  if (response.data.length && !patients.length) {
    throw new Error('Invalid patient search response');
  }
  return patients;
}

/**
 * Проверить, авторизован ли пользователь (lightweight probe через GET /patients/).
 *
 * UX Audit: Раньше Wizard делал «test fetch» к /patients/ перед submit,
 * чтобы проверить токен. Теперь это делается через api-клиент — если
 * interceptor вернёт 401, мы это знаем. Метод оставлен для backward-compat.
 *
 * @returns {Promise<boolean>} true если авторизован
 */
export async function checkAuthProbe(): Promise<boolean> {
  try {
    await api.get('/patients/', { params: { limit: 1 } });
    return true;
  } catch (error) {
    const status = (error as HttpApiError)?.response?.status;
    if (status === 401 || status === 403) {
      return false;
    }
    // Сетевые ошибки — не делаем вывод, что не авторизован
    logger.warn('[patients API] checkAuthProbe network error', { status });
    return true;
  }
}

// =====================================================================
// REGISTRAR CART API
// =====================================================================

/**
 * Создать корзину визитов (POST /registrar/cart).
 *
 * @api-transport backend returns a free-form cart result dict that varies
 *               by visit_type / discount_mode combination; no domain type
 *               exists yet (planned for Wave 4 follow-up when the wizard
 *               cart refactor lands).
 *
 * @param cartData - { patient_id, visits, discount_mode, payment_method, all_free, notes }
 * @returns {Promise<Record<string, unknown>>} Created cart result
 */
export async function createRegistrarCart(
  cartData: Record<string, unknown>,
  options: { idempotencyKey?: string } = {}
): Promise<Record<string, unknown>> {
  try {
    // Fix C: Idempotency-Key делает повторную отправку (потерянный ответ,
    // двойной сабмит) безопасной — backend вернёт кэшированный ответ.
    const response = await api.post(
      '/registrar/cart',
      cartData,
      options.idempotencyKey
        ? { headers: { 'Idempotency-Key': options.idempotencyKey } }
        : undefined
    );
    return response.data;
  } catch (error) {
    const status = (error as HttpApiError)?.response?.status;
    const detail = (error as HttpApiError)?.response?.data?.detail;
    logger.error('[patients API] createRegistrarCart failed', { status, detail });
    throw createWrappedError(String(detail || `Ошибка создания записи (${status || 'network'})`), { status: status as number | undefined, response: (error as HttpApiError)?.response });
  }
}

// =====================================================================
// HIGH-LEVEL HELPER: findOrCreatePatientByPhone
// =====================================================================

/**
 * UX Audit Stage 3 (Wizard issue 5.3):
 * Унификация дублированной логики поиска пациента по телефону.
 *
 * Раньше в Wizard было 4 места с почти идентичным кодом:
 *   1. handlePhoneBlur (строка ~556)
 *   2. handleComplete edit-mode (строка ~1631)
 *   3. handleComplete create-mode fallback (строка ~1816)
 *   4. handleComplete edit-mode QR fallback (строка ~1649)
 *
 * Все искали пациента по двум вариантам телефона: форматированному (+998...) и
 * очищенному (998XXX...). Этот helper инкапсулирует оба варианта.
 *
 * @param {string} phone - Телефон в любом формате
 * @returns {Promise<object|null>} Найденный пациент или null
 */
export async function findPatientByPhoneVariants(phone: string): Promise<Patient | null> {
  if (!phone) return null;

  // Очищенный телефон (только цифры, без + и пробелов)
  const digits = String(phone).replace(/\D/g, '');

  // Попытка 1: Поиск по форматированному номеру
  let patients = await searchPatientsByPhone(phone);
  let found = patients.find((p) => String(p.phone || '').replace(/\D/g, '') === digits);
  if (found) return found;

  // Попытка 2: Поиск по очищенному номеру (если отличается от форматированного)
  if (digits.length >= 9 && digits !== phone) {
    patients = await searchPatientsByPhone(digits);
    found = patients.find((p) => String(p.phone || '').replace(/\D/g, '') === digits);
    if (found) return found;
  }

  return null;
}

const patientsAPI = {
  get: getPatient,
  create: createPatient,
  update: updatePatient,
  searchByPhone: searchPatientsByPhone,
  search: searchPatients,
  checkAuth: checkAuthProbe,
  createCart: createRegistrarCart,
  findByPhoneVariants: findPatientByPhoneVariants,
};

export default patientsAPI;
