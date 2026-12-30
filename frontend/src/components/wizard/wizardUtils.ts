/**
 * UX Audit Stage 3 (Wizard issue 5.2):
 * Вынесенные helper-функции и константы из AppointmentWizardV2.jsx.
 *
 * Раньше основной файл wizard'а содержал 4175 строк, из которых ~280 строк
 * были utility-функциями для нормализации данных, queue-управления и т.д.
 * Теперь они в этом модуле, что:
 *   - Уменьшает основной файл
 *   - Позволяет переиспользовать функции в тестах
 *   - Упрощает code review (утилиты отделены от UI-логики)
 */

import { useEffect, useRef } from 'react';
import { toast } from 'react-toastify';
import { normalizeCategoryCode } from '../../utils/serviceCodeUtils';
import { api } from '../../api/client';
import logger from '../../utils/logger';
// RQ-05.b: тип записи каталога — импорт связывает утилиты мастера с DTO
// (переименование/удаление requires_doctor ломает компиляцию здесь).
import type { RegistrarCatalogService } from '../../api/registrar';
// Codex R10 PR 3118 (P1): канонизация специальностей — через УСТАНОВЛЕННУЮ
// SSOT-таблицу алиасов (doctorPanelShared), выровненную с backend
// DOCTOR_QUEUE_SPECIALTY_VARIANTS (AGENTS.md: не допускать дрейфа SSOT между
// маппинг-слоями doctor/queue).
import { SPECIALTY_ALIASES } from '../../utils/doctorPanelShared';
import { Activity, ClipboardList, FlaskConical, Scan, Stethoscope, Syringe, Waves } from 'lucide-react';

// =====================================================================
// CONSTANTS
// =====================================================================

export const PATIENT_NAME_PATTERN = /^[\p{L}\s\-']+$/u;
export const MIXED_REPEAT_WARNING =
  'В текущей модели repeat применяется на весь checkout; для точного применения разделите оформление по специалистам.';

// Именованные константы шагов wizard'а вместо магических чисел 1/2.
export const STEP_PATIENT = 1;
export const STEP_CART = 2;
export const TOTAL_STEPS = 2;

// =====================================================================
// DATE HELPERS
// =====================================================================

export const getLocalISODate = () => {
  const now = new Date();
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
};

// =====================================================================
// W2-PR2: КАНОНИЧЕСКАЯ ДАТА РЕДАКТИРУЕМОЙ ЗАПИСИ
// =====================================================================

/**
 * День записи, открытой в мастере в режиме редактирования.
 *
 * Источник истины — read-модель: `record_date` (день очереди/визита,
 * проставляется backend'ом в /registrar/queues/today). Fallback — дата из
 * `queue_time` (timestamp дня очереди; и то, и другое относятся к дню
 * записи, а не к «сегодня» на момент запроса).
 *
 * Раньше edit-сабмит и edit-квота шлы `targetDate: getLocalISODate()` —
 * правка записи на будущую дату уходила в «сегодня»: визит создавался
 * сегодня, исходная запись оставалась нетронутой (дата терялась).
 * Backend дополнительно канонизирует день по preferred-записям
 * (RegistrarEditDeltaService.resolve_edit_target_day) — эта функция лишь
 * посылает корректную дату сразу, чтобы квота и команда совпадали с первого
 * запроса (без 409-рефетча).
 *
 * Возвращает 'YYYY-MM-DD' или null, если день записи неизвестен
 * (вызывающий код использует день клиники).
 */
export const resolveEditRecordDate = (
  initialData: Record<string, unknown> | null | undefined
): string | null => {
  if (!initialData) return null;

  const recordDate = initialData.record_date;
  if (typeof recordDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(recordDate.trim())) {
    return recordDate.trim();
  }

  // Codex R9 PR 3118 (P1): адаптер рабочего списка несёт record_date
  // (канонический день строки /registrar/queues/today) и appointment_date
  // (день, назначенный самой записи, для appointment-строк R-22). Они
  // предпочтительнее queue_time: adaptTimeFields подставляет created_at,
  // когда queue_time отсутствует, — и днём записи становился день СОЗДАНИЯ,
  // из-за чего правка будущей записи таргетила «сегодня».
  const appointmentDate = initialData.appointment_date;
  if (typeof appointmentDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(appointmentDate.trim())) {
    return appointmentDate.trim();
  }

  const visitDate = initialData.visit_date;
  if (typeof visitDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(visitDate.trim())) {
    return visitDate.trim();
  }

  // adaptTimeFields can use the registration timestamp for display only.
  if (initialData.display_time_kind === 'created_at') return null;
  // Fallback: date part of queue_time (ISO datetime of the queue day).
  const queueTime = initialData.queue_time;
  if (typeof queueTime === 'string') {
    const match = queueTime.match(/^(\d{4}-\d{2}-\d{2})/);
    if (match) return match[1];
  }

  return null;
};

// =====================================================================
// W2-PR2: ФИЛЬТР ВРАЧЕЙ ПО ПРОФИЛЮ УСЛУГИ (ADR-001)
// =====================================================================

export interface WizardDoctorRecord {
  id?: string | number;
  specialty?: string;
  [k: string]: unknown;
}

/**
 * Врачи, допустимые для услуги по её department_key (PR-23 P0 #1).
 *
 * W2-PR2: fallback «нет совпадений → показать ВСЕХ врачей» удалён — врач без
 * профильной специальности становился владельцем очереди
 * (DailyQueue.specialist_id) и выбранный врач терялся. Пустой результат —
 * валидный ответ: UI показывает ограничение, сабмит блокируется валидацией
 * «для услуги требуется врач».
 *
 * Codex R10 PR 3118 (P1): сопоставление — через каноническую таблицу алиасов
 * (doctorPanelShared.SPECIALTY_ALIASES, выровнена с backend
 * DOCTOR_QUEUE_SPECIALTY_VARIANTS), а не через substring: подстрока отбрасывала
 * валидные пары вида department_key="dental" ↔ specialty="dentistry" (обе
 * формы живут в репо: dev_seed создаёт dental-услуги, нормализация докторов
 * хранит dentistry) — стоматологические консультации оставались без врача.
 * Ключ услуги сначала канонизируется ("dental" → "dentistry"), затем
 * специальность врача сравнивается с каноном и его алиасами; пары вне
 * таблицы сравниваются только на точное совпадение (без подстрок).
 *
 * RQ-08.a (родительский критерий RQ-08 «UI не требует alias-списков»):
 * приоритетный путь — серверная eligibility (`accepted_specialties` из
 * каталога GET /registrar/services), вычисленная ТОЙ ЖЕ функцией, что и
 * серверный гейт корзины (RQ-05.a): список в UI и запрет при сохранении
 * буквально совпадают. Три состояния (codex P1 #3311): массив — фильтр
 * строго по серверному набору; null — проверка неприменима (пустое поле
 * Service.department_key — гейт не проверяет, UI показывает всех);
 * undefined/мусор/[] — легаси-fallback на фронтовую таблицу алиасов
 * (старые/частичные ответы каталога, вызовы со строковым ключом).
 */

/**
 * RQ-08.a: источник eligibility для фильтра врачей — либо строковый ключ
 * отделения (легаси-вызовы), либо запись каталога с серверным набором
 * допустимых специальностей (приоритетный путь).
 *
 * Workstream A (registrar doctor-services plan, Task 3): запись каталога
 * может нести явное назначение врача (Service.doctor_id из DTO каталога) —
 * такая услуга предлагается ТОЛЬКО карточке назначенного врача. Пин —
 * ДОПОЛНИТЕЛЬНОЕ ограничение поверх specialty-eligibility (не замена):
 * назначенный врач чужой специальности не показывается нигде, а
 * неактивный/отсутствующий врач даёт admin-instruction состояние, а не
 * услугу под карточкой коллеги (см. collectDoctorAssignmentGaps).
 */
export type DoctorEligibilityInput =
  | string
  | null
  | undefined
  | {
      department_key?: string | null;
      accepted_specialties?: string[] | null;
      doctor_id?: string | number | null;
      [key: string]: unknown;
    };

const _specialtyAliasIndex: Record<string, Set<string>> = Object.fromEntries(
  Object.entries(SPECIALTY_ALIASES).map(([canonical, aliases]) => [
    canonical,
    new Set([canonical, ...aliases.map((a) => String(a).toLowerCase())]),
  ]),
);

const _canonicalSpecialtyOf = (rawKey: string): string =>
  Object.keys(_specialtyAliasIndex).find(
    (canonical) => _specialtyAliasIndex[canonical].has(rawKey),
  ) ?? rawKey;

export const filterDoctorsForService = (
  doctors: Array<WizardDoctorRecord | null | undefined> | null | undefined,
  service: DoctorEligibilityInput,
): WizardDoctorRecord[] => {
  const all: WizardDoctorRecord[] = Array.isArray(doctors)
    ? doctors.filter((d): d is WizardDoctorRecord => Boolean(d))
    : [];
  const entry = typeof service === 'string' ? null : service;
  // Workstream A (Task 3): явное назначение Service.doctor_id — услуга
  // доступна ТОЛЬКО этому врачу. Приоритет выше specialty-фильтра: пин
  // сужает список до одного врача, а specialty-eligibility ниже решает,
  // годен ли он (пин к врачу чужой специальности = конфиг-ошибка,
  // услуга не показывается ни одной карточке — это ловит readiness-чек).
  const pinnedDoctorId = entry?.doctor_id;
  if (pinnedDoctorId != null && String(pinnedDoctorId) !== '') {
    const pinned = all.filter(
      (doctor) => String(doctor.id) === String(pinnedDoctorId),
    );
    if (pinned.length === 0) {
      // Назначенный врач не в списке (неактивен/удалён/без аккаунта):
      // услуга не переезжает к коллегам — ConfigurableInstruction
      // (collectDoctorAssignmentGaps) объясняет, где починить.
      return [];
    }
    return filterDoctorsBySpecialty(pinned, service);
  }
  return filterDoctorsBySpecialty(all, service);
};

const filterDoctorsBySpecialty = (
  doctors: WizardDoctorRecord[],
  service: DoctorEligibilityInput,
): WizardDoctorRecord[] => {
  const all: WizardDoctorRecord[] = doctors;
  const entry = typeof service === 'string' ? null : service;
  const key = String((entry ? entry.department_key : service) || '')
    .toLowerCase()
    .trim();
  if (!key) return all;

  // RQ-08.a: ТРИ состояния серверных данных (codex P1 #3311, раунд 2).
  // null — сервер ЯВНО сказал «проверка неприменима» (пустое поле
  // Service.department_key; гейт RQ-05.a при accepted is None тоже не
  // проверяет): показываем ВСЕХ врачей, НЕ фильтруя по link-priority
  // department_key (иначе спрячем врачей, которых сервер принял бы).
  const serverAccepted = entry?.accepted_specialties;
  if (serverAccepted === null) return all;
  if (Array.isArray(serverAccepted) && serverAccepted.length > 0) {
    // Серверный набор (тот же код, что гейт корзины RQ-05.a) — приоритетный
    // путь; UI не зависит от фронтовой alias-таблицы. Пустой массив
    // невозможен от сервера при заданном поле — трактуем как отсутствие
    // данных и уходим в fallback (defensive).
    const acceptedSet = new Set(
      serverAccepted.map((s) => String(s).toLowerCase().trim()),
    );
    return all.filter((doctor) => {
      const docSpecialty = String(doctor.specialty || '').toLowerCase().trim();
      if (!docSpecialty) return true; // пустая специальность — как раньше
      return acceptedSet.has(docSpecialty);
    });
  }

  // Fallback: undefined (старый бэкенд, поле отсутствует) / мусор / [] —
  // прежняя alias-таблица W2-PR2 по ключу отделения.
  const canonicalKey = _canonicalSpecialtyOf(key);
  const accepted = _specialtyAliasIndex[canonicalKey];
  return all.filter((doctor) => {
    const docSpecialty = String(doctor.specialty || '').toLowerCase().trim();
    if (!docSpecialty) return true; // пустая специальность — как раньше
    if (accepted) return accepted.has(docSpecialty);
    // Пара вне таблицы алиасов: точное совпадение, без подстрок.
    return docSpecialty === canonicalKey;
  });
};

// =====================================================================
// DOCTOR ASSIGNMENT GAPS (Workstream A, Task 3)
// =====================================================================

/** Услуга каталога с явным назначением врача (DTO /registrar/services). */
export interface AssignmentGapServiceLike {
  id?: string | number | null;
  name?: string | null;
  service_code?: string | null;
  code?: string | null;
  doctor_id?: string | number | null;
  doctor_selection_required?: boolean;
  is_consultation?: boolean;
  requires_doctor?: boolean;
  accepted_specialties?: string[] | null;
  department_key?: string | null;
  [key: string]: unknown;
}

export type DoctorAssignmentGapReason =
  | 'doctor_missing'
  | 'specialty_mismatch';

/** Статус запроса списка врачей (проводится из AppointmentWizardV2 в CartStepV2). */
export type DoctorsRequestStatus = 'idle' | 'loading' | 'loaded' | 'error';

export interface DoctorAssignmentGap {
  serviceId: string | number;
  serviceName: string;
  serviceCode: string | null;
  pinnedDoctorId: string | number;
  reason: DoctorAssignmentGapReason;
}

export interface DoctorAssignmentGapOptions {
  /**
   * Раунд-3 ревью PR #3511 (P2): пустой roster имеет ДВЕ разные причины,
   * которые нельзя смешивать.
   *
   * - `true` / флаг опущен — переданный массив это ДОСТОВЕРНЫЙ список
   *   активных врачей (запрос успешно завершён). Даже пустой: каждая
   *   закреплённая услуга не может быть предложена ни одной карточке →
   *   `doctor_missing` с инструкцией администратору.
   * - `false` — список ещё НЕ получен (запрос в полёте или упал).
   *   Отсутствие врача в неполученном списке — НЕ конфиг-ошибка:
   *   блок instructions не показываем, иначе ложная ошибка конфигурации
   *   при временном сбое загрузки.
   */
  rosterLoaded?: boolean;
}

/**
 * Явные назначения, которые НЕ могут быть предложены ни одной карточке
 * врача: назначенный врач отсутствует в списке активных (неактивен,
 * удалён, без связанного аккаунта) или не проходит specialty-eligibility
 * услуги. Такие услуги не переезжают к коллегам — мастер показывает
 * инструкцию администратору (Admin → Врачи / Услуги → Каталог), а
 * серверный гейт корзины отверг бы бронирование 409-м.
 *
 * Чистая функция: те же входные данные (каталог + врачи), тот же
 * predicate eligibility (filterDoctorsForService), без догадок.
 *
 * Пустой roster (раунд-3 ревью PR #3511, P2): ПУСТОЙ, но достоверно
 * загруженный список активных врачей — валидное состояние, при котором
 * закреплённые услуги дают `doctor_missing` (ранний выход `[]` убран —
 * он прятал причину недоступности услуги). Незавершённый/упавший запрос
 * различается опцией `rosterLoaded: false` — с ней конфиг-ошибок не
 * показываем; `doctors` null/undefined (список не передан) — нечем
 * сверять, тоже без gaps.
 */
export const collectDoctorAssignmentGaps = (
  services: AssignmentGapServiceLike[],
  doctors: Array<WizardDoctorRecord | null | undefined> | null | undefined,
  options: DoctorAssignmentGapOptions = {},
): DoctorAssignmentGap[] => {
  if (!Array.isArray(services) || services.length === 0) return [];
  // Список врачей ещё не получен (loading/error): «отсутствие» назначенного
  // врача в неподтверждённом списке — не конфиг-ошибка.
  if (options.rosterLoaded === false) return [];
  // Список не передан вовсе (null/undefined/не-массив) — нечем сверять.
  if (!Array.isArray(doctors)) return [];
  const roster: WizardDoctorRecord[] = doctors
    .filter((d): d is WizardDoctorRecord => Boolean(d));
  // РАННИЙ ВЫХОД ПРИ ПУСТОМ ROSTER УБРАН (P2 #3511): успешно загруженный
  // пустой список активных врачей судится тем же predicate — закреплённая
  // услуга не появляется ни на одной карточке и обязана объяснить причину.

  const gaps: DoctorAssignmentGap[] = [];
  for (const service of services) {
    const pinnedDoctorId = service.doctor_id;
    if (pinnedDoctorId == null || String(pinnedDoctorId) === '') continue;
    const pinned = roster.filter(
      (doctor) => String(doctor.id) === String(pinnedDoctorId),
    );
    const serviceName = String(service.name || service.service_code || service.id);
    if (pinned.length === 0) {
      gaps.push({
        serviceId: service.id as string | number,
        serviceName,
        serviceCode: (service.service_code || service.code) ?? null,
        pinnedDoctorId,
        reason: 'doctor_missing',
      });
      continue;
    }
    // Врач есть, но не проходит specialty-eligibility услуги — пин к
    // чужой специальности это конфиг-ошибка назначения, а не «показать
    // коллегам».
    const eligible = filterDoctorsForService(pinned, service);
    if (eligible.length === 0) {
      gaps.push({
        serviceId: service.id as string | number,
        serviceName,
        serviceCode: (service.service_code || service.code) ?? null,
        pinnedDoctorId,
        reason: 'specialty_mismatch',
      });
    }
  }
  return gaps;
};

// =====================================================================
// CONTRACT / NORMALIZATION HELPERS
// =====================================================================

export const normalizeWizardContractValue = (value: unknown): string => {
  if (value === null || value === undefined) return '';
  return String(value).trim().toLowerCase();
};

export const getWizardRecordKind = (record: Record<string, unknown> | null | undefined): string =>
  normalizeWizardContractValue(record?.record_kind ?? record?.record_type ?? record?.type);

export const getWizardSourceKind = (record: Record<string, unknown> | null | undefined): string =>
  normalizeWizardContractValue(record?.source_kind ?? record?.source);

export const hasQueueIdentityValue = (value: unknown): boolean =>
  value !== null && value !== undefined && value !== '';

// =====================================================================
// QUEUE ENTRY ID RESOLUTION
// =====================================================================

interface QueueRecordLike {
  original_queue_id?: unknown;
  queue_entry_id?: unknown;
  doctor_queue_entry_id?: unknown;
  queue_id?: unknown;
  id?: unknown;
  queue_numbers?: unknown;
  record_kind?: unknown;
  record_type?: unknown;
  type?: unknown;
  source_kind?: unknown;
  source?: unknown;
  [key: string]: unknown;
}

export const resolveExplicitQueueEntryId = (
  record: QueueRecordLike | null | undefined,
  { allowLegacyId = true }: { allowLegacyId?: boolean } = {}
): string | number | null => {
  if (!record || typeof record !== 'object') return null;

  const explicitQueueEntryId =
    record.original_queue_id ?? record.queue_entry_id ?? record.doctor_queue_entry_id ?? null;
  if (hasQueueIdentityValue(explicitQueueEntryId)) {
    return (explicitQueueEntryId as string | number) ?? null;
  }

  if (!allowLegacyId || hasQueueIdentityValue(record.queue_id)) {
    return null;
  }

  return hasQueueIdentityValue(record.id) ? ((record.id as string | number) ?? null) : null;
};

export const getFirstQueueNumberId = (record: QueueRecordLike | null | undefined): string | number | null => {
  if (!Array.isArray(record?.queue_numbers) || record.queue_numbers.length === 0) {
    return null;
  }
  return resolveExplicitQueueEntryId(record.queue_numbers[0] as QueueRecordLike);
};

export const resolveOnlineQueueEntryId = (
  record: QueueRecordLike | null | undefined,
  recordKind: string,
  effectiveSource: string
): string | number | null => {
  if (!record || recordKind !== 'online_queue' || effectiveSource !== 'online') {
    return null;
  }
  return resolveExplicitQueueEntryId(record) ?? getFirstQueueNumberId(record);
};

// =====================================================================
// QUEUE CANCELLATION (when cart items removed)
// =====================================================================

interface CartItemLike {
  original_queue_id?: string | number | null;
  [key: string]: unknown;
}

export const getRemovedQueueEntryIds = (
  originalQueueIds: Array<string | number> | null | undefined,
  cartItems: CartItemLike[] = []
): Array<string | number> => {
  // REG-FE-085 (follow-up audit 2026-11-02): идентичность записи очереди
  // сравнивается по НОРМАЛИЗОВАННОЙ строке. Число 42 и строка "42" — одна
  // и та же запись (read-model и корзина живут в смешанных типах), а
  // прежний raw Set<string | number> считал их разными: сохраняемая запись
  // помечалась к отмене — POST /online-queue/entries/42/cancel отменял
  // ЕЩЁ АКТИВНУЮ запись пациента.
  const currentQueueIds = new Set<string>(
    cartItems
      .map((item) => item.original_queue_id)
      .filter((id): id is string | number => Boolean(id))
      .map((id) => String(id))
  );

  return Array.from(originalQueueIds || []).filter(
    (id) => !currentQueueIds.has(String(id))
  );
};

// Detect removed services whose original ticket is still represented in the cart.
// The edit-delta route sends these as explicit zero targets; the legacy QR
// route still uses its original guard and does not support partial removal.
export const detectRemovedServicesWithinRetainedEntries = (
  identity: EditOriginalServiceIdentity,
  cartItems: Array<Record<string, unknown>> = []
): RemovedWithinRetainedEntry[] => {
  if (identity.originalEntryServices.size === 0) return [];
  const currentPairs = new Set<string>();
  const retainedQueueIds = new Set<string>();
  (cartItems || []).forEach((item) => {
    if (!item) return;
    const queueId = item.original_queue_id ?? item.queue_entry_id;
    const serviceId = item.service_id;
    if (queueId == null || serviceId == null) return;
    const queueKey = String(queueId);
    currentPairs.add(`${queueKey}:${String(serviceId)}`);
    retainedQueueIds.add(queueKey);
  });
  const removed: RemovedWithinRetainedEntry[] = [];
  identity.originalEntryServices.forEach((original, pairKey) => {
    if (currentPairs.has(pairKey)) return;
    // Запись целиком ушла из корзины → существующая семантика отмены
    // записи (getRemovedQueueEntryIds) — это НЕ наш случай.
    if (!retainedQueueIds.has(String(original.queueId))) return;
    removed.push({
      queueId: original.queueId,
      serviceId: original.serviceId,
      name: original.name,
    });
  });
  return removed;
};

// REG-FE-084: текст громкого отказа. Русская строка без i18n-ключа —
// намеренно, конвенция describeUnroutableEditDeltaRows (тот же класс
// wizard-гуардов сабмита).
export const describeRemovedWithinRetainedRows = (
  rows: Array<{ name: string }>
): string =>
  `Удаление услуги «${rows.map((r) => r.name).join('», «')}» внутри сохраняемой записи очереди недоступно: ` +
    'правка отдельных услуг внутри записи не поддерживается. Отмените запись целиком ' +
    '(если нужны все услуги) или обратитесь к администратору.';

export class QueueEntryCancelError extends Error {
  /** ID записей очереди, отменить которые не удалось (409/сеть и т.п.). */
  readonly failedIds: Array<string | number>;

  constructor(failedIds: Array<string | number>) {
    super(
      `Не удалось отменить удалённые записи очереди (ID: ${failedIds.join(', ')}). ` +
        'Изменения сохранены, но записи остались активными — отмените их вручную в очереди.'
    );
    this.name = 'QueueEntryCancelError';
    this.failedIds = failedIds;
  }
}

export const cancelRemovedQueueEntries = async (
  originalQueueIds: Array<string | number> | null | undefined,
  cartItems: CartItemLike[],
  contextLabel: string
): Promise<void> => {
  const removedQueueIds = getRemovedQueueEntryIds(originalQueueIds, cartItems);
  if (removedQueueIds.length === 0) {
    logger.log(`[AppointmentWizardV2] no removed queue entries to cancel (${contextLabel})`);
    return;
  }

  logger.log(
    `[AppointmentWizardV2] cancelling removed queue entries (${contextLabel}): ${removedQueueIds.join(', ')}`
  );
  const results = await Promise.allSettled(
    removedQueueIds.map((id) => api.post(`/online-queue/entries/${id}/cancel`))
  );
  const failedIds = results
    .map((result, index) => ({ result, id: removedQueueIds[index] }))
    .filter(({ result }) => result.status === 'rejected')
    .map(({ id }) => id as string | number);

  if (failedIds.length > 0) {
    logger.error('[AppointmentWizardV2] failed to cancel removed queue entries', {
      contextLabel,
      failedIds,
    });
    // Codex R14 PR 3121 (P1): неудача отмены удалённых записей — это
    // ЧАСТИЧНОЕ сохранение (изменения уже применены backend'ом). Ошибка
    // больше не превращается в тихий warning: вызов бросает
    // QueueEntryCancelError, чтобы вызывающий путь НЕ сообщал успех,
    // НЕ закрывал мастер и явно показал частичное сохранение.
    throw new QueueEntryCancelError(failedIds);
  }

  logger.log(`[AppointmentWizardV2] removed queue entries cancelled (${contextLabel})`);
};

// =====================================================================
// SERVICE SELECTION NORMALIZATION
// =====================================================================

type ServiceSelectionValue = string | number | bigint | Record<string, unknown> | null | undefined;

export const normalizeServiceSelectionValue = (serviceValue: ServiceSelectionValue): string => {
  if (serviceValue == null) return '';

  if (
    typeof serviceValue === 'string' ||
    typeof serviceValue === 'number' ||
    typeof serviceValue === 'bigint'
  ) {
    return String(serviceValue).trim();
  }

  if (typeof serviceValue === 'object') {
    const obj = serviceValue as Record<string, unknown>;
    const candidate =
      obj.service_code ||
      obj.code ||
      obj.name ||
      obj.label ||
      obj.title ||
      obj.service_name ||
      obj.value ||
      obj._temp_name ||
      '';
    return String(candidate).trim();
  }

  return String(serviceValue).trim();
};

export const normalizeServiceSelectionName = (serviceValue: ServiceSelectionValue): string => {
  if (serviceValue == null) return '';

  if (typeof serviceValue === 'object') {
    const obj = serviceValue as Record<string, unknown>;
    const candidate =
      obj.name ||
      obj.service_name ||
      obj.label ||
      obj.title ||
      obj.code ||
      obj.service_code ||
      obj.value ||
      '';
    return String(candidate).trim();
  }

  return String(serviceValue).trim();
};

// =====================================================================
// GENDER / SEX NORMALIZATION
// =====================================================================

export const normalizeGenderForForm = (value: unknown): string => {
  const normalized = String(value || '').trim().toLowerCase();
  if (!normalized) return '';
  if (['m', 'male', 'man', 'men', '1', 'м', 'муж', 'мужской', 'мужчина', 'erkak'].includes(normalized))
    return 'male';
  if (['f', 'female', 'woman', 'women', '2', 'ж', 'жен', 'женский', 'женщина', 'ayol'].includes(normalized))
    return 'female';
  return String(value);
};

export const firstNonEmpty = (...values: Array<unknown>): unknown => {
  for (const value of values) {
    if (value !== null && value !== undefined && String(value).trim() !== '') {
      return value;
    }
  }
  return '';
};

interface PatientGenderRecordLike {
  patient_gender?: unknown;
  patient_sex?: unknown;
  gender?: unknown;
  sex?: unknown;
  patient?: { gender?: unknown; sex?: unknown } | null;
}

export const resolvePatientGenderValue = (record: PatientGenderRecordLike | null | undefined): unknown =>
  firstNonEmpty(
    record?.patient_gender,
    record?.patient_sex,
    record?.gender,
    record?.sex,
    record?.patient?.gender,
    record?.patient?.sex
  );

export const genderToPatientSexForApi = (value: unknown): 'M' | 'F' | null => {
  const normalized = normalizeGenderForForm(value);
  if (normalized === 'male') return 'M';
  if (normalized === 'female') return 'F';
  return null;
};

// =====================================================================
// BIRTH DATE CALENDAR VALIDATION (Fix E)
// ==============================================================
export type BirthDateValidation = 'empty' | 'incomplete' | 'invalid' | 'future' | 'ok';

// Календарная валидация даты рождения в формате ДД.ММ.ГГГГ.
// Раньше проверялись только диапазоны 1..31 / 1..12 / год 1900..текущий —
// несуществующие даты (31.02.2020) и будущие даты в текущем году проходили.
// Неполный ввод ('31.02', '3102') не считается валидным — он не должен
// молча превращаться в пустую дату.
export const getBirthDateValidationError = (
  value: string,
  now: Date = new Date()
): BirthDateValidation => {
  const trimmed = String(value || '').trim();
  if (!trimmed || trimmed === '00.00.0000') return 'empty';

  const parts = trimmed.split('.');
  if (parts.length !== 3 || parts.some((part) => part.length === 0)) {
    return 'incomplete';
  }
  const day = Number(parts[0]);
  const month = Number(parts[1]);
  const year = Number(parts[2]);
  if (!Number.isFinite(day) || !Number.isFinite(month) || !Number.isFinite(year)) {
    return 'incomplete';
  }
  if (parts[2].length !== 4) return 'incomplete';

  if (month < 1 || month > 12) return 'invalid';
  if (day < 1 || day > 31) return 'invalid';
  if (year < 1900) return 'invalid';

  // Календарная существованность: Date нормализует переполнения
  // (31.02 → 3 марта), поэтому сверяем компоненты обратно.
  const probe = new Date(year, month - 1, day);
  if (
    probe.getFullYear() !== year ||
    probe.getMonth() !== month - 1 ||
    probe.getDate() !== day
  ) {
    return 'invalid';
  }

  // Будущая дата (полная дата, а не только год)
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  if (probe > today) return 'future';

  return 'ok';
};

// =====================================================================
// CART QUOTE (Fix D: server-side pricing preview)
// =====================================================================

export interface CartQuoteItem {
  service_id: number;
  service_name: string;
  unit_price: number;
  quantity: number;
  discount_percent: number;
  final_price: number;
}

export interface CartQuote {
  items: CartQuoteItem[];
  total_amount: number;
  approval_status: string; // "approved" | "pending"
  // Codex R3 PR 3095 (P1): привязка подтверждённой квоты к команде сохранения.
  // Заполняется ТОЛЬКО для pricing_mode='cart' (save /registrar/cart
  // перепроверяет цены/настройки на момент подтверждения — расхождение даёт
  // 409 «цены изменились» вместо тихого invoice на другую сумму).
  quote_token?: string;
}

export type CartQuoteStatus = 'idle' | 'loading' | 'ready' | 'error';

interface QuoteCartSource {
  items?: Array<{ service_id?: unknown; quantity?: unknown; custom_price?: unknown; doctor_id?: unknown }>;
  discount_mode?: unknown;
  all_free?: unknown;
}

// Строит запрос квоты из корзины. null — когда нет ни одной позиции
// с разрешённым service_id (квотировать нечего).
export interface CartQuoteRequestOptions {
  // Fix D (Codex R1 #3095): edit-режим квотирует РОВНО edit-delta payload
  // (pricing_mode='edit_delta' зеркалирует правила /registrar/cart/edit-delta).
  // Codex R2 #3095 (P1): 'full_update' — правила /queue/online-entry/{id}/
  // full-update (консультация при repeat/benefit → 0, all_free → 0, остальное
  // — каталог-цена); выбирается по фактическому маршруту команды.
  pricingMode?: 'cart' | 'edit_delta' | 'full_update';
  itemsOverride?: QuoteCartSource['items'];
  // Codex R6 #3095 (P2): edit-delta контекст — квота биллит ту же дельту,
  // что и команда (активная запись того же дня, уже содержащая услугу,
  // биллит max(запрошено − есть, 0)). Передаётся только для edit_delta.
  patientId?: number | string | null;
  targetDate?: string | null;
  preferredEntryIds?: Array<number | string>;
}

export const buildCartQuoteRequest = (
  cart: QuoteCartSource | null | undefined,
  options: CartQuoteRequestOptions = {}
): { items: Array<{ service_id: number; quantity: number; custom_price?: number; specialist_id?: number; queue_entry_id?: number }>; discount_mode: string; all_free: boolean; pricing_mode: string; patient_id?: number; target_date?: string; preferred_entry_ids?: number[] } | null => {
  const rawItems = (options.itemsOverride ?? (Array.isArray(cart?.items) ? cart.items : [])) || [];
  const items = rawItems
    .filter((item) => item && item.service_id != null)
    .map((item) => {
      const quoteItem: { service_id: number; quantity: number; custom_price?: number; specialist_id?: number; queue_entry_id?: number } = {
        service_id: Number(item.service_id),
        quantity: options.pricingMode === 'edit_delta' && item.quantity === 0
          ? 0 : Math.max(1, Number(item.quantity || 1)),
      };
      // Codex R1 #3095 (P2): custom_price зеркалится в квоту (cart-режим)
      const customPrice = (item as { custom_price?: unknown }).custom_price;
      if (customPrice != null && Number.isFinite(Number(customPrice))) {
        quoteItem.custom_price = Number(customPrice);
      }
      // Codex R12 #3095 (P2): specialist_id зеркалится в квоту — маршрутизация
      // дельты в квоте обязана совпадать с маршрутизацией команды (ADR-001).
      // Источники: item.specialist_id у edit-delta target-item'ов (для
      // существующих позиций — null: перенос врача запрещён), иначе
      // doctor_id сырой корзины — ТО ЖЕ, что шлёт команда сохранения
      // (newServices: specialist_id: item.doctor_id). Иначе edit добавляет
      // услугу без default-врача каталога и без активной очереди дня: квота
      // отвечает 400 "specialist_id is required", хотя команда создала бы
      // очередь выбранного врача — завершение заблокировано навсегда.
      // Save-ревалидация токена пере-считывает квоту по ЭТИМ ЖЕ item'ам —
      // зеркалирование в маппере покрывает оба пути одним местом.
      const itemRecord = item as Record<string, unknown>;
      const specialistId = 'specialist_id' in itemRecord ? itemRecord.specialist_id : itemRecord.doctor_id;
      if (specialistId != null && Number.isFinite(Number(specialistId)) && Number(specialistId) > 0) {
        quoteItem.specialist_id = Number(specialistId);
      }
      // Codex R8 #3115 (P1): идентичность исходной записи зеркалится в квоту
      const queueEntryId = (item as { queue_entry_id?: unknown }).queue_entry_id
        ?? (item as { original_queue_id?: unknown }).original_queue_id;
      if (queueEntryId != null && Number.isFinite(Number(queueEntryId)) && Number(queueEntryId) > 0) {
        quoteItem.queue_entry_id = Number(queueEntryId);
      }
      return quoteItem;
    });
  if (items.length === 0) return null;
  const request: { items: Array<{ service_id: number; quantity: number; custom_price?: number; specialist_id?: number; queue_entry_id?: number }>; discount_mode: string; all_free: boolean; pricing_mode: string; patient_id?: number; target_date?: string; preferred_entry_ids?: number[] } = {
    items,
    discount_mode: String(cart?.discount_mode || 'none'),
    all_free: Boolean(cart?.all_free),
    pricing_mode: options.pricingMode || 'cart',
  };
  // Codex R6 #3095 (P2): edit-delta контекст — backend биллит в квоте ту же
  // дельту, которую реально выставит команда (см. _edit_delta_billable_quantity).
  if (options.pricingMode === 'edit_delta') {
    const patientIdNum = Number(options.patientId);
    if (options.patientId != null && Number.isFinite(patientIdNum) && patientIdNum > 0) {
      request.patient_id = patientIdNum;
    }
    if (options.targetDate) {
      request.target_date = String(options.targetDate);
    }
    const entryIds = (options.preferredEntryIds || [])
      .map((id) => Number(id))
      .filter((id) => Number.isFinite(id) && id > 0);
    if (entryIds.length > 0) {
      request.preferred_entry_ids = entryIds;
    }
  }
  return request;
};

// =====================================================================
// BIRTH DATE INPUT MASK (extracted from AppointmentWizardV2)
// =====================================================================

// Маска ввода: только цифры, максимум 8, формат ДД.ММ.ГГГГ
export const formatBirthDateInput = (value: string): string => {
  const digits = value.replace(/\D/g, '');
  const limitedDigits = digits.slice(0, 8);
  if (limitedDigits.length === 0) return '';
  if (limitedDigits.length <= 2) return limitedDigits;
  if (limitedDigits.length <= 4) return `${limitedDigits.slice(0, 2)}.${limitedDigits.slice(2)}`;
  return `${limitedDigits.slice(0, 2)}.${limitedDigits.slice(2, 4)}.${limitedDigits.slice(4)}`;
};

// Конвертация ДД.ММ.ГГГГ → ГГГГ-ММ-ДД
export const convertDateToISO = (dateStr: string): string => {
  if (!dateStr || dateStr.length !== 10) return '';
  const [day, month, year] = dateStr.split('.');
  if (!day || !month || !year || year.length !== 4) return '';
  return `${year}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`;
};

// Конвертация ГГГГ-ММ-ДД → ДД.ММ.ГГГГ
export const convertDateFromISO = (isoStr: string): string => {
  if (!isoStr) return '';
  const [year, month, day] = isoStr.split('-');
  if (!year || !month || !day) return '';
  return `${day}.${month}.${year}`;
};

// =====================================================================
// PATIENT SELECTION SAFETY (Fix A: data mixing / duplicate-phone stop)
// =====================================================================

// Marker set by the wizard when ALL patient fields were populated from an
// explicitly selected card (selectPatient). Editing ФИО afterwards switches
// the form to new-patient mode and must clear every inherited field,
// otherwise a new patient is created with another person's address/phone.
export const PATIENT_SELECTED_FROM_CARD_FLAG = '_selectedFromCard';

export const isPatientSelectedFromCard = (
  patient: Record<string, unknown> | null | undefined
): boolean => Boolean(patient && patient[PATIENT_SELECTED_FROM_CARD_FLAG]);

// Identity fields that must never leak from one patient card into a
// different patient's registration. Returned as a patch for spread.
export const buildInheritedPatientClearPatch = (): Record<string, unknown> => ({
  birth_date: '',
  phone: '',
  address: '',
  gender: '',
  lastName: '',
  firstName: '',
  middleName: '',
  [PATIENT_SELECTED_FROM_CARD_FLAG]: false,
});

// Backend currently signals "duplicate phone" with HTTP 400 + a text detail.
// The same 400 is also used for unrelated validation problems (e.g. duplicate
// doc_number), so only an explicit phone-duplicate message may trigger the
// duplicate-phone UX path. Until the backend exposes a dedicated error code,
// this is the narrowest safe discriminator.
export const isPhoneDuplicateErrorMessage = (message: unknown): boolean => {
  const normalized = String(message || '').toLowerCase();
  return normalized.includes('уже существует') && normalized.includes('телефон');
};

// =====================================================================
// CARD SAVE PERSISTENCE CHECK (E-054 leftover 2, из superseded #3086 Fix B)
// =====================================================================

// 200 OK не доказывает сохранение: сервер может ответить успехом без
// фактической записи. После PUT карточки пациент перечитывается (getPatient)
// и каждое отправленное поле сверяется с прочитанным. Несовпадение →
// остановка отправки без корзины (успех никогда не показывается для
// несохранённых правок карточки).
export interface CardPersistMismatch {
  field: string;
  sent: unknown;
  readBack: unknown;
}

// Формат-толерантная нормализация значения поля для сравнения:
// birth_date — ДД.ММ.ГГГГ и ГГГГ-ММ-ДД сводятся к ISO; sex — к верхнему
// регистру; остальное — trimmed string. Пустые значения не сравниваются
// как «отправлено, но не сохранилось» только если поле реально отправлялось.
export const normalizeCardPersistValue = (field: string, value: unknown): string => {
  const raw = value == null ? '' : String(value).trim();
  if (field === 'birth_date') {
    if (!raw) return '';
    return /^\d{2}\.\d{2}\.\d{4}$/.test(raw) ? convertDateToISO(raw) : raw;
  }
  if (field === 'sex') return raw.toUpperCase();
  return raw;
};

// Сравнивает каждое ОТПРАВЛЕННОЕ поле с перечитанной карточкой.
// readBack=null/undefined → все отправленные поля считаются несохранёнными
// (перечитывание не удалось — «200 без эффекта» невозможно исключить).
export const findCardPersistMismatches = (
  sent: Record<string, unknown>,
  readBack: Record<string, unknown> | null | undefined,
): CardPersistMismatch[] => {
  if (!readBack || typeof readBack !== 'object') {
    return Object.keys(sent).map((field) => ({ field, sent: sent[field], readBack: undefined }));
  }
  const mismatches: CardPersistMismatch[] = [];
  for (const field of Object.keys(sent)) {
    const expected = normalizeCardPersistValue(field, sent[field]);
    const actual = normalizeCardPersistValue(field, readBack[field]);
    if (expected !== actual) {
      mismatches.push({ field, sent: sent[field], readBack: readBack[field] });
    }
  }
  return mismatches;
};

// IDEMPOTENCY KEY (Fix C: duplicate submit / lost-response retry)
// =====================================================================

// Один логический сабмит корзины = один Idempotency-Key. При потере ответа
// и повторной отправке с тем же ключом backend вернёт кэшированный ответ
// (IdempotencyMiddleware), а не создаст вторую корзину.
export const createIdempotencyKey = (): string => {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `cart-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
};

/** Repeat preview echoes cart item IDs, which may be strings or numbers. */
export const repeatPreviewCandidateKey = (value: string | number | null | undefined): string | null =>
  value == null ? null : String(value);

/** QR full-update retains the entry's owner; a specialty bucket is not an owner. */
export const resolveQrLockedDoctorId = (
  isFullUpdateRoute: boolean,
  record: Record<string, unknown> | null | undefined,
): string | number | null | undefined => {
  if (!isFullUpdateRoute) return undefined;
  if (record?.queue_owner_kind !== 'doctor') return null;
  const ownerId = record.queue_owner_id;
  if (typeof ownerId === 'number') return Number.isFinite(ownerId) && ownerId > 0 ? ownerId : null;
  if (typeof ownerId === 'string') return ownerId.trim() || null;
  return null;
};

export interface WizardCartSelectionItem {
  id?: string | number;
  service_id?: string | number;
  service_name?: string;
  service_price?: number;
  quantity?: number;
  doctor_id?: string | number | null;
  doctor_name?: string;
  visit_date?: string;
  visit_time?: string | null;
  _new_for_wizard?: boolean;
  [key: string]: unknown;
}

export interface WizardCartSelectionDoctor {
  id?: string | number;
  name?: string;
  full_name?: string;
  user?: { full_name?: string; username?: string } | null;
  [key: string]: unknown;
}

export const getWizardDoctorDisplayName = (doctor: WizardCartSelectionDoctor): string =>
  String(doctor.user?.full_name || doctor.full_name || doctor.name || doctor.user?.username || `Врач #${doctor.id}`);

/** One interaction adds or increments the exact (service, doctor) pair. */
export const addServiceToWizardCart = (
  items: WizardCartSelectionItem[],
  service: { id?: string | number; name: string; price?: number; doctor_selection_required?: boolean; doctor_booking_available?: boolean },
  doctor: WizardCartSelectionDoctor | null,
  itemId: string,
  visitDate: string,
): WizardCartSelectionItem[] => {
  // PR #3438 review P1-1: doctor_booking_available=false блокирует только
  // запись К ВРАЧУ (флаг — про doctor-owned очередь услуги). Ресурсная
  // услуга (doctor_selection_required=false, напр. K10/ecg) легально
  // добавляется в корзину БЕЗ врача — общий список остаётся кликабельным.
  if (service.id == null ||
    (doctor?.id != null && service.doctor_booking_available === false) ||
    (service.doctor_selection_required && doctor?.id == null)) return items;
  const doctorId = doctor?.id ?? null;
  const existingIndex = items.findIndex((item) =>
    String(item.service_id) === String(service.id) && String(item.doctor_id ?? '') === String(doctorId ?? '')
  );
  if (existingIndex >= 0) {
    return items.map((item, index) => index === existingIndex
      ? { ...item, quantity: (item.quantity || 1) + 1 }
      : item);
  }
  return [...items, {
    id: itemId,
    service_id: service.id,
    service_name: service.name,
    service_price: service.price,
    quantity: 1,
    doctor_id: doctorId,
    doctor_name: doctor ? getWizardDoctorDisplayName(doctor) : undefined,
    visit_date: visitDate,
    visit_time: null,
    _new_for_wizard: true,
  }];
};

// Codex R2 PR 3092 (P1): ключ привязан к снимку payload первой попытки.
// Чистая гвардия: 'bind' — первая попытка (ключ + снимок), 'proceed' —
// повтор с теми же данными (кэш backend вернёт сохранённый ответ),
// 'block' — повтор с ИЗМЕНЁННЫМИ данными и старым ключом (backend вернёт 409,
// оригинальный успех нельзя натянуть на новые данные).
export type CartIdempotencyGuardAction = 'bind' | 'proceed' | 'block';
export interface CartIdempotencyGuardArgs {
  existingKey: string | null;
  existingPayload: string | null;
  payload: string;
  newKey: string;
}
export interface CartIdempotencyGuardResult {
  action: CartIdempotencyGuardAction;
  key: string | null;
  payload: string | null;
}
export const cartIdempotencyGuard = (args: CartIdempotencyGuardArgs): CartIdempotencyGuardResult => {
  if (!args.existingKey) {
    return { action: 'bind', key: args.newKey, payload: args.payload };
  }
  if (args.existingPayload != null && args.existingPayload !== args.payload) {
    return { action: 'block', key: args.existingKey, payload: args.existingPayload };
  }
  return { action: 'proceed', key: args.existingKey, payload: args.existingPayload };
};

// Общие стили тостов Fix C (токены --mac-*; общий модуль = без дублирования).
export const TOAST_WARNING_STYLE = {
  backgroundColor: 'color-mix(in srgb, var(--mac-warning), transparent 84%)',
  border: '1px solid color-mix(in srgb, var(--mac-warning), transparent 72%)',
  color: 'var(--mac-text-primary)'
} as const;

export const TOAST_ERROR_STYLE = {
  backgroundColor: 'color-mix(in srgb, var(--mac-error), transparent 84%)',
  border: '1px solid color-mix(in srgb, var(--mac-error), transparent 72%)',
  color: 'var(--mac-text-primary)'
} as const;

// =====================================================================
// CART GROUPING BY VISIT (вынесено из AppointmentWizardV2 без изменения логики)
// =====================================================================

export interface WizardCartItemLike {
  service_id?: unknown;
  doctor_id?: unknown;
  quantity?: number;
  original_queue_id?: string | number | null;
  service_code?: string | null;
  service_name?: string | null;
  name?: string | null;
  visit_date?: string;
  visit_time?: string | null;
  _source?: string | null;
  [key: string]: unknown;
}

export interface GroupedVisitLike {
  doctor_id: string | number | null;
  services: Array<{
    service_id?: string | number;
    quantity?: number;
    original_queue_id?: string | number | null;
    service_code?: string | null;
    service_name?: string | null;
    _source?: string | null;
  }>;
  visit_date?: string;
  visit_time?: string | null;
  department: string;
  notes: string | null;
}

export const groupCartItemsByVisit = (
  items: WizardCartItemLike[],
  getDepartmentByService: (serviceId: string | number) => string,
  getResourceQueueTagByService: (serviceId: string | number) => string | null,
): GroupedVisitLike[] => {
  const visits: Record<string, GroupedVisitLike> = {};

  // ✅ ИСПРАВЛЕНО: Фильтруем элементы корзины без service_id
  const validItems = items.filter((item) => {
    if (!item.service_id) {
      logger.warn('⚠️ Пропущен элемент корзины без service_id:', item);
      return false;
    }
    return true;
  });

  if (validItems.length === 0) {
    logger.warn('⚠️ Нет валидных элементов в корзине');
    return [];
  }

  validItems.forEach((item) => {
    // Определяем отделение для услуги
    const department = getDepartmentByService(item.service_id as string | number);

    // ✅ ИСПРАВЛЕНО: Объединяем все процедуры в один визит
    // Все процедуры (P, C, D_PROC) должны быть в одном визите с department = 'procedures'
    let finalDepartment = department;
    if (department === 'procedures') {
      finalDepartment = 'procedures'; // Все процедуры в одном отделе
    }

    // Безврачебная ресурсная очередь — единая точка обслуживания, даже если
    // услуги каталога относятся к разным отделениям. Для неё queue_tag
    // определяет владельца группировки, а department остаётся метаданными
    // созданного визита.
    //
    // Workstream A (registrar doctor-services plan, Task 4): врачебная
    // группировка — ТОЛЬКО по врачу и времени записи. Department/тег/
    // категория услуги НЕ владеют визитом врача: услуги одного врача из
    // разных отделений (D01 «dermatology» + D_PROC «procedures») идут
    // ОДНИМ визитом в ЕДИНУЮ очередь врача (один номер), а не раскалывают
    // бронирование на отдельные визиты/записи. Department остаётся
    // метаданными визита (первая услуга), как и для ресурсной оси.
    const resourceQueueTag = item.doctor_id == null
      ? getResourceQueueTagByService(item.service_id as string | number)
      : null;
    const ownerIdentity = resourceQueueTag
      ? ['resource', resourceQueueTag]
      : ['doctor', item.doctor_id || null];
    const key = JSON.stringify([
      ...ownerIdentity,
      item.visit_date || null,
      item.visit_time || null,
    ]);

    if (!visits[key]) {
      visits[key] = {
        doctor_id: (item.doctor_id as string | number) || null,
        services: [],
        visit_date: item.visit_date,
        visit_time: item.visit_time || null,
        department: finalDepartment,
        notes: null
      };
    }

    visits[key].services.push({
      service_id: item.service_id as string | number,
      quantity: item.quantity,
      original_queue_id: item.original_queue_id || null,
      service_code: item.service_code || null,
      service_name: item.service_name || item.name || null,
      _source: item._source || null
    });
  });

  return Object.values(visits);
};

// =====================================================================
// DEPARTMENT RESOLUTION (extracted from AppointmentWizardV2)
// =====================================================================

interface DeptServiceLike {
  id?: unknown;
  queue_tag?: unknown;
  category_code?: string;
  service_code?: unknown;
  name?: unknown;
  [key: string]: unknown;
}

const DEPARTMENT_CODE_MAPPING: Record<string, string> = {
  'K': 'cardiology', // Кардиология → вкладка cardio (БЕЗ ЭКГ!)
  'D': 'dermatology', // Дерматология → вкладка derma (только консультации)
  'S': 'dentistry', // Стоматология → вкладка dental
  'L': 'laboratory', // Лаборатория → вкладка lab
  'P': 'procedures', // Физиотерапия → вкладка procedures
  'C': 'procedures', // Косметология → вкладка procedures
  'D_PROC': 'procedures', // Дерматологические процедуры → вкладка procedures
  'O': 'procedures' // Прочие процедуры → вкладка procedures
};

// Позиции корзины, у которых сервер требует врача (DTO-флаг
// doctor_selection_required из GET /registrar/services), а врач не выбран.
// Чистая функция: извлечена из AppointmentWizardV2.validateStep — гейт
// шага 2 «выбор обязателен ровно там, где его требует сервер» (S-03).
// Паритет с прежним инлайн-гейтом: услуга, отсутствующая в каталоге
// (каталог ещё грузится / услуга удалена), фантомно шаг не блокирует.
export interface MissingDoctorItemLike {
  service_id?: string | number;
  doctor_id?: string | number | null;
  [key: string]: unknown;
}

export interface MissingDoctorServiceLike {
  id?: string | number;
  doctor_selection_required?: boolean;
  [key: string]: unknown;
}

export const findMissingDoctorItems = (
  items: MissingDoctorItemLike[],
  services: MissingDoctorServiceLike[]
): MissingDoctorItemLike[] => {
  if (!Array.isArray(items) || items.length === 0) return [];
  if (!Array.isArray(services) || services.length === 0) return [];

  return items.filter((item) => {
    const service = services.find((s) => String(s.id) === String(item.service_id));
    return Boolean(service?.doctor_selection_required) && !item.doctor_id;
  });
};

// RQ-05.b (codex P2 PR 3309): типизированная конверсия записи каталога
// GET /registrar/services в форму мастера. Флаг doctor_selection_required
// переносится ЯВНО — смена DTO-контракта ломает компиляцию, а не пропускает шаг 2
// без врача. Nullable-строки DTO нормализуются в undefined.
export interface WizardCatalogServiceData {
  id?: string | number;
  name: string;
  service_code?: string;
  queue_tag?: string;
  category_code?: string;
  department_key?: string;
  price?: number;
  is_consultation?: boolean;
  requires_doctor?: boolean;
  doctor_selection_required: boolean;
  doctor_booking_available: boolean;
  /**
   * RQ-08.a: ТРИ состояния серверной eligibility:
   * - string[] — серверный набор допустимых специальностей (гейт-паритет);
   * - null — сервер ЯВНО сказал «проверка неприменима» (пустое поле
   *   Service.department_key; гейт RQ-05.a тоже не проверяет — UI показывает
   *   всех врачей, не фильтруя по link-priority department_key);
   * - undefined — поле отсутствует (старый бэкенд) — легаси fallback
   *   на фронтовую alias-таблицу.
   */
  accepted_specialties?: string[] | null;
  [key: string]: unknown;
}

/**
 * RQ-08.a (codex P1 #3311, раунд 2): перенос ТРЁХ состояний БЕЗ коллапса.
 * Отсутствие поля (undefined, старый бэкенд) НЕ превращается в null:
 * null и undefined означают разное поведение фильтра (см. DTO-комментарий).
 */
export const transferAcceptedSpecialties = (
  raw: string[] | null | undefined,
): string[] | null | undefined => {
  if (Array.isArray(raw)) return raw;
  if (raw === undefined) return undefined;
  return null;
};

export const wizardServiceFromCatalogEntry = (
  entry: RegistrarCatalogService
): WizardCatalogServiceData => ({
  ...entry,
  requires_doctor: Boolean(entry.requires_doctor),
  is_consultation: Boolean(entry.is_consultation),
  doctor_selection_required: Boolean(entry.doctor_selection_required),
  doctor_booking_available: Boolean(entry.doctor_booking_available),
  service_code: entry.service_code ?? undefined,
  queue_tag: entry.queue_tag ?? undefined,
  category_code: entry.category_code ?? undefined,
  department_key: entry.department_key ?? undefined,
  // RQ-08.a: перенос ЯВНО — переименование/смена типа поля в DTO ломает
  // компиляцию, а не молча возвращает фильтр к фронтовой alias-таблице;
  // три состояния без коллапса (codex P1 #3311).
  accepted_specialties: transferAcceptedSpecialties(entry.accepted_specialties),
});

const DEPARTMENT_NORMALIZED_MAPPING: Record<string, string> = {
  'specialists': 'cardiology', // Консультации специалистов (только если не 'D' или 'S') -> cardiology
  'laboratory': 'lab', // ✅ Лаборатория -> lab (для соответствия вкладке)
  'procedures': 'procedures', // Процедуры -> procedures
  'other': 'general' // Прочее -> general
};

// Определяет отделение визита для услуги (ECG — отдельный кабинет).
// Чистая функция: извлечена из AppointmentWizardV2 (PR-45 LOC ceiling).
export const getWizardDepartmentForService = (
  serviceId: string | number,
  servicesData: DeptServiceLike[]
): string => {
  if (!serviceId || serviceId === null || serviceId === undefined) {
    return 'general';
  }

  const service = servicesData.find((s) => s.id === serviceId);

  if (!service) {
    return 'general';
  }

  // 🎯 СПЕЦИАЛЬНАЯ ОБРАБОТКА ДЛЯ ЭКГ: отдельный кабинет!
  if (service.queue_tag === 'ecg') {
    return 'echokg';
  }

  // Сначала точный маппинг оригинального category_code (Bug 2 fix),
  // затем нормализованный fallback.
  if (service.category_code && DEPARTMENT_CODE_MAPPING[service.category_code]) {
    return DEPARTMENT_CODE_MAPPING[service.category_code];
  }

  const normalizedCategoryCode = service.category_code
    ? normalizeCategoryCode(service.category_code)
    : '';

  return (
    DEPARTMENT_NORMALIZED_MAPPING[normalizedCategoryCode] ||
    DEPARTMENT_CODE_MAPPING[service.category_code as string] ||
    'general'
  );
};

// =====================================================================
// PATIENT ID RESOLUTION
// =====================================================================

interface InitialDataLike {
  patient_id?: unknown;
  patient?: { id?: unknown } | null;
  [key: string]: unknown;
}

export const resolveInitialPatientId = (initialData: InitialDataLike | null | undefined): unknown =>
  initialData?.patient_id ?? initialData?.patient?.id ?? null;

// =====================================================================
// DEPARTMENT / CATEGORY MAPPING
// =====================================================================

// PR-25: Legacy hardcoded filter map — kept as fallback.
// Primary path is now dynamic: getWizardDepartmentFilterKeys accepts
// an optional queueProfiles param and builds the filter from
// profile.queue_tags dynamically.
const WIZARD_DEPARTMENT_FILTER_KEYS_FALLBACK = {
  cardio: ['cardio'],
  cardiology: ['cardio', 'cardiology'],
  echokg: ['cardio', 'echokg', 'ecg'],
  ecg: ['cardio', 'echokg', 'ecg'],
  derma: ['derma', 'dermatology'],
  dermatology: ['derma', 'dermatology'],
  dental: ['dental', 'dentistry', 'stomatology'],
  dentistry: ['dental', 'dentistry', 'stomatology'],
  stomatology: ['dental', 'dentistry', 'stomatology'],
  lab: ['lab', 'laboratory'],
  laboratory: ['lab', 'laboratory'],
  procedures: ['procedures'],
  procedure: ['procedures'],
};

// PR-25: backward-compatible export (used by existing code)
export const WIZARD_DEPARTMENT_FILTER_KEYS = WIZARD_DEPARTMENT_FILTER_KEYS_FALLBACK;

/**
 * PR-25: Returns filter keys for a given department/tab.
 *
 * When queueProfiles is provided (array from /queues/profiles), uses
 * the profile's queue_tags dynamically — so new departments work
 * without code changes.
 *
 * When queueProfiles is not provided, falls back to the hardcoded map.
 *
 * @param {string} value - tab key (e.g. 'cardio', 'cosmetology')
 * @param {Array} [queueProfiles] - optional array of {key, queue_tags}
 * @returns {string[]} array of department_key strings to filter by
 */
interface QueueProfileLike {
  key?: unknown;
  queue_tags?: unknown;
  [key: string]: unknown;
}

export const getWizardDepartmentFilterKeys = (
  value: unknown,
  queueProfiles: QueueProfileLike[] | null = null
): string[] => {
  const normalized = String(value || '').trim().toLowerCase();

  // PR-25: dynamic path — use queue_profiles if available
  if (queueProfiles && Array.isArray(queueProfiles) && queueProfiles.length > 0) {
    const profile = queueProfiles.find(
      (p) => String(p.key || '').trim().toLowerCase() === normalized
    );
    if (profile && Array.isArray(profile.queue_tags) && profile.queue_tags.length > 0) {
      return (profile.queue_tags as unknown[]).map((t) => String(t).trim().toLowerCase());
    }
    // If profile exists but has no queue_tags, use the key itself
    if (profile) {
      return [normalized];
    }
  }

  // Fallback to hardcoded map
  return (WIZARD_DEPARTMENT_FILTER_KEYS_FALLBACK as Record<string, string[]>)[normalized] || [normalized];
};

// =====================================================================
// RQ-03 (F-02): tab filter for the wizard service catalog.
// =====================================================================

/**
 * RQ-03 (F-02): filter description for the wizard service catalog on a
 * registrar tab.
 *
 * `null` means "no restriction" — the «Все отделения» tab (null/''/'all')
 * must NOT limit the catalog. Previously an empty tab key produced
 * `['']`, which hid every service that has a department_key.
 *
 * When the tab matches a queue profile, the two real DTO axes are kept
 * separate — profile `queue_tags` are compared against the service's
 * `queue_tag`, and the profile's `department_key` against the service's
 * `department_key`. Profile tags are NEVER compared with a service
 * department key: that was the F-02 defect (an ECG service with
 * department_key='cardiology' disappeared from the ecg tab because the
 * tab tags ['ecg','echokg'] were matched against 'cardiology').
 */
export interface WizardServiceTabFilter {
  /** queue_tag values (lowercased) a service's queue_tag may match. */
  tags: string[];
  /** department_key values (lowercased) a service's department_key may match. */
  departmentKeys: string[];
}

const asLowercasedList = (values: unknown): string[] =>
  (Array.isArray(values) ? values : [])
    .map((t) => String(t ?? '').trim().toLowerCase())
    .filter(Boolean);

/**
 * RQ-03 (F-02): resolve how the wizard service catalog is restricted on
 * the given registrar tab.
 *
 * @param {unknown} value - tab key (queue profile key) or null for «Все отделения»
 * @param {Array} [queueProfiles] - profiles from /queues/profiles ({key, queue_tags, department_key})
 * @returns {WizardServiceTabFilter | null} null = show the full catalog
 */
export const getWizardServiceTabFilter = (
  value: unknown,
  queueProfiles: QueueProfileLike[] | null = null
): WizardServiceTabFilter | null => {
  const normalized = String(value || '').trim().toLowerCase();

  // «Все отделения» / no tab selected: do not restrict the catalog (S-02).
  if (!normalized || normalized === 'all') return null;

  // Dynamic path — a matched profile carries both real axes
  // (queue_tags + department_key); each is only ever compared with its
  // own counterpart on the service (tag↔tag, department↔department).
  if (queueProfiles && Array.isArray(queueProfiles) && queueProfiles.length > 0) {
    const profile = queueProfiles.find(
      (p) => String(p.key || '').trim().toLowerCase() === normalized
    );
    if (profile) {
      const tags = asLowercasedList(profile.queue_tags);
      const profileDepartment = String(profile.department_key ?? '').trim().toLowerCase();
      if (tags.length > 0 || profileDepartment) {
        return {
          tags,
          departmentKeys: profileDepartment ? [profileDepartment] : [],
        };
      }
      // Profile exists but carries neither tags nor department_key:
      // fall through to the legacy key-based behavior below.
    }
  }

  // Unknown tab, or profile without tags/department_key, or the degraded
  // mode when the profiles API failed: keep the legacy behavior — filter
  // by the key itself (E-000: 'neurology' → its department services are
  // expected). The hardcoded map stays as the degraded-mode fallback; its
  // entries are compared with service department_key only, as before.
  return {
    tags: [],
    departmentKeys:
      (WIZARD_DEPARTMENT_FILTER_KEYS_FALLBACK as Record<string, string[]>)[normalized] ||
      [normalized],
  };
};

/** Explicit catalog routing tags can be more specific than a legacy specialty category. */
const sharedDepartments = [
  { id: 'xray', labelKey: 'clinicWizard.xray', icon: Scan },
  { id: 'ultrasound', labelKey: 'clinicWizard.ultrasound', icon: Waves },
  { id: 'physiotherapy', labelKey: 'clinicWizard.physiotherapy', icon: Activity },
] as const;
type WizardCatalogTab = 'specialists' | 'laboratory' | 'procedures' | typeof sharedDepartments[number]['id'];

export const queueTagToWizardCategory = (value: unknown): Exclude<WizardCatalogTab, 'specialists'> | null => {
  const tag = String(value ?? '').trim().toLowerCase();
  if (tag === 'lab' || tag === 'laboratory') return 'laboratory';
  if (tag === 'procedures' || tag === 'procedure') return 'procedures';
  return sharedDepartments.find(entry => entry.id === tag)?.id ?? null;
};

export const serviceCodeToWizardCategory = (value: unknown): 'laboratory' | 'procedures' | 'specialists' | null => {
  const code = String(value || '').trim().toUpperCase();
  if (/^D_PROC\d+$/u.test(code)) return 'procedures';
  const prefix = code.charAt(0);
  if (prefix === 'L') return 'laboratory';
  if (prefix === 'P' || prefix === 'C') return 'procedures';
  if (prefix === 'K' || prefix === 'D' || prefix === 'S') return 'specialists';
  return null;
};

export const activeTabToWizardCategory = (value: unknown): WizardCatalogTab =>
  queueTagToWizardCategory(value) ?? 'specialists';

interface ServiceItemLike {
  service_code?: unknown;
  code?: unknown;
  _temp_name?: unknown;
  service_name?: unknown;
  [key: string]: unknown;
}

export const resolveInitialServiceCategory = (
  items: ServiceItemLike[] = [],
  activeTabValue: unknown = ''
): WizardCatalogTab => {
  const firstItem = (Array.isArray(items) ? items : []).find(Boolean) as ServiceItemLike | undefined;
  const itemCategory = queueTagToWizardCategory(firstItem?.queue_tag) ?? serviceCodeToWizardCategory(
    firstItem?.service_code || firstItem?.code || firstItem?._temp_name || firstItem?.service_name
  );
  return itemCategory || activeTabToWizardCategory(activeTabValue);
};

// Only offer extra tabs for queues present in this clinic's actual catalog.
export function bookingCategories(services: ReadonlyArray<{ queue_tag?: unknown }>, active: string) {
  const keys = new Set(services.map(s => queueTagToWizardCategory(s.queue_tag)));
  return [
    ...categories.slice(0, -1),
    ...sharedDepartments.filter(d => keys.has(d.id) || active === d.id),
    ...categories.slice(-1),
  ];
}

// =====================================================================
// CATEGORIES (for service tabs)
// =====================================================================

export const categories = [
  { id: 'specialists', labelKey: 'misc.aw_category_specialists', icon: Stethoscope },
  { id: 'laboratory', labelKey: 'misc.aw_category_laboratory', icon: FlaskConical },
  { id: 'procedures', labelKey: 'misc.aw_category_procedures', icon: Syringe },
  { id: 'other', labelKey: 'misc.aw_category_other', icon: ClipboardList },
];

// =====================================================================
// CSS KEYFRAMES (injected once into document head)
// =====================================================================

const wizardKeyframes = `
@keyframes slideIn {
  from {
    opacity: 0;
    transform: translateX(20px);
  }
  to {
    opacity: 1;
    transform: translateX(0);
  }
}

@keyframes spin {
  from {
    transform: rotate(0deg);
  }
  to {
    transform: rotate(360deg);
  }
}
`;

// Inject keyframes into the document (once, with id guard)
if (typeof document !== 'undefined' && !document.getElementById('wizard-keyframes')) {
  const style = document.createElement('style');
  style.id = 'wizard-keyframes';
  style.textContent = wizardKeyframes;
  document.head.appendChild(style);
}


// =====================================================================
// FIX D (Codex R1 #3095): ИСХОДНЫЕ УСЛУГИ EDIT-ЗАПИСИ (identity sets)
// =====================================================================

interface WizardServiceRecord {
  id?: string | number;
  name?: string;
  service_code?: string | null;
  [k: string]: unknown;
}

export interface EditOriginalServiceIdentity {
  hasQueueEntries: boolean;
  serviceIds: Set<unknown>;
  serviceCodes: Set<string>;
  serviceNames: Set<string>;
  queueIds: Set<string | number>;
  entryUpdatedAtMap: Record<string, string>;
  // W2-PR1: исходное количество позиции по service_id (из service_details —
  // read-модель отдаёт quantity с W2-PR1). Отсутствие ключа = исходное
  // количество неизвестно — такая позиция не включается в edit-дельту.
  originalQuantities: Map<string, number>;
  // REG-FE-084 (follow-up audit 2026-11-02): исходные (queue_entry_id,
  // service_id)-пары из service_details. Read-может нести ДВЕ услуги на
  // одной записи очереди; удаление одной из них в корзине НЕ отменяет
  // запись — прежде сабмит молча терял правку и рапортовал успех.
  originalEntryServices: Map<string, EditOriginalEntryService>;
}

/** REG-FE-084: исходная услуга внутри конкретной записи очереди. */
export interface EditOriginalEntryService {
  queueId: string | number;
  serviceId: string | number;
  name: string;
}

export interface RemovedWithinRetainedEntry {
  queueId: string | number;
  serviceId: string | number;
  name: string;
}

// Собирает множества «исходных» услуг edit-записи (service_details →
// service_codes → services-коды → queue_numbers → services-строки) — ТОТ ЖЕ
// порядок приоритетов и те же нормализации, что были в handleComplete.
// Используется и сабмитом (edit-delta payload), и edit-квотой (Fix D), чтобы
// подтверждение показывало ровно то, что edit-delta выставит в invoice.
export const buildEditOriginalServiceIdentity = (
  editMode: boolean,
  initialData: Record<string, unknown> | null | undefined,
  servicesData: WizardServiceRecord[],
): EditOriginalServiceIdentity => {
  const identity: EditOriginalServiceIdentity = {
    hasQueueEntries: false,
    serviceIds: new Set(),
    serviceCodes: new Set<string>(),
    serviceNames: new Set<string>(),
    queueIds: new Set<string | number>(),
    entryUpdatedAtMap: {},
    originalQuantities: new Map<string, number>(),
    originalEntryServices: new Map<string, EditOriginalEntryService>(),
  };
  if (!editMode || !initialData) return identity;

  const initialRecordKind = getWizardRecordKind(initialData);
  const initialSourceKind = getWizardSourceKind(initialData);
  const hasQueueEntries = Boolean(initialData) && (
    (Array.isArray(initialData.queue_numbers) && initialData.queue_numbers.length > 0) ||
    initialSourceKind === 'online' ||
    initialSourceKind === 'desk' ||
    initialRecordKind === 'online_queue' ||
    initialRecordKind === 'visit' ||
    initialRecordKind === 'appointment');
  identity.hasQueueEntries = Boolean(hasQueueEntries);
  if (!hasQueueEntries) return identity;

  const originalServiceIds = identity.serviceIds;
  const originalQueueIds = identity.queueIds; // PR-14: optimistic locking map lives here too
  const entryUpdatedAtMap = identity.entryUpdatedAtMap;
  const originalQuantities = identity.originalQuantities;
  const originalEntryServices = identity.originalEntryServices;
  const originalServiceCodes = identity.serviceCodes;
  const originalServiceNames = identity.serviceNames;
  // Group-level updated_at is a presentation maximum across several entries.
  // Only an ungrouped row explicitly identifying this entry can supply a fallback.
  const ownRowVersion = (queueId: string | number) => {
    if (Array.isArray(initialData.grouped_records)) return null;
    const rowEntryId = initialData.original_queue_id ?? initialData.queue_entry_id;
    return rowEntryId != null && String(rowEntryId) === String(queueId)
      ? initialData.updated_at || initialData.last_changed_at
      : null;
  };

    // Определяем исходные услуги из initialData
    const serviceDetailOccurrences = new Map<string, number>();

    if (Array.isArray(initialData.service_details) && initialData.service_details.length > 0) {
      logger.log('📋 Извлечение исходных услуг из service_details:', initialData.service_details);
      initialData.service_details.forEach((serviceDetail) => {
        if (!serviceDetail) return;

        const serviceId = serviceDetail.service_id || serviceDetail.id || null;
        const serviceCode = serviceDetail.service_code || serviceDetail.code || null;
        const serviceName = serviceDetail.service_name || serviceDetail.name || null;
        const queueId = resolveExplicitQueueEntryId(serviceDetail, { allowLegacyId: false });

        if (serviceId) originalServiceIds.add(serviceId);
        if (queueId) originalQueueIds.add(queueId);
        // REG-FE-084: пара (запись, услуга) с исходной позиции — по ней
        // сабмит отличает «удалена одна услуга из сохраняемой записи»
        // (не поддерживается edit-контрактом) от отмены записи целиком.
        if (serviceId && queueId) {
          const pairKey = `${String(queueId)}:${String(serviceId)}`;
          originalEntryServices.set(pairKey, {
            queueId,
            serviceId,
            name: String(
              serviceName ?? serviceCode ?? serviceId
            ),
          });
        }
        // W2-PR1: исходное количество позиции (read-модель service_details)
        const originalQty = Number(serviceDetail.quantity ?? serviceDetail.qty);
        if (serviceId && Number.isFinite(originalQty) && originalQty > 0) {
          // Codex R15 #3115 (P1): ключ — (queue_entry_id, service_id): одна
          // услуга в ДВУХ записях с разными количествами не должна
          // перезаписывать друг друга в карте исходных количеств, иначе
          // правка первой позиции классифицируется no-op по количеству
          // второй. Bare-ключ услуги хранится, пока позиция одна
          // (легаси-потоки без идентичности записи), и снимается при
          // неоднозначности — остаются только точные ключи.
          const bareServiceKey = String(serviceId);
          const detailCount = (serviceDetailOccurrences.get(bareServiceKey) ?? 0) + 1;
          serviceDetailOccurrences.set(bareServiceKey, detailCount);
          originalQuantities.set(`${queueId ?? ''}:${bareServiceKey}`, originalQty);
          if (detailCount === 1) {
            originalQuantities.set(bareServiceKey, originalQty);
          } else {
            originalQuantities.delete(bareServiceKey);
          }
        }
        // PR-14: collect updated_at for optimistic locking
        if (queueId) {
          const ts = serviceDetail.updated_at || serviceDetail.last_changed_at || ownRowVersion(queueId);
          if (ts) entryUpdatedAtMap[queueId] = ts;
        }
        if (serviceCode) originalServiceCodes.add(String(serviceCode).toUpperCase().trim());
        if (serviceName) originalServiceNames.add(String(serviceName).toLowerCase().trim());
      });
    }

    // ✅ ПРИОРИТЕТ 1: service_codes - наиболее надежный источник для записей типа visit
    if (Array.isArray(initialData.service_codes) && initialData.service_codes.length > 0) {
      logger.log('📋 Извлечение услуг из service_codes:', initialData.service_codes);
      initialData.service_codes.forEach((code) => {
        if (code) {
          const normalizedCode = code.toUpperCase().trim();
          originalServiceCodes.add(normalizedCode);
          // Находим service_id по service_code
          const service = servicesData.find((s) => {
            if (!s.service_code) return false;
            const serviceCodeUpper = String(s.service_code).toUpperCase().trim();
            const serviceCodeNoZero = serviceCodeUpper.replace(/^([A-Z])0+(\d+)$/, '$1$2');
            const codeNoZero = normalizedCode.replace(/^([A-Z])0+(\d+)$/, '$1$2');
            return serviceCodeUpper === normalizedCode || serviceCodeNoZero === codeNoZero;
          });
          if (service) {
            originalServiceIds.add(service.id);
            originalServiceNames.add(String(service.name ?? '').toLowerCase().trim());
            logger.log(`  ✅ Найден service_id=${service.id} для кода "${code}"`);
          } else {
            logger.warn(`  ⚠️ Услуга с кодом "${code}" не найдена в servicesData`);
          }
        }
      });
    }

    // ✅ ПРИОРИТЕТ 1.5: services (если service_codes пуст) - может быть кодами
    // ⚠️ ВАЖНО: services может содержать коды (k01, d05) или имена
    if (originalServiceIds.size === 0 && Array.isArray(initialData.services) && initialData.services.length > 0) {
      logger.log('📋 service_codes пуст, используем services как коды:', initialData.services);
      initialData.services.forEach((serviceValue) => {
        const normalizedRawValue = normalizeServiceSelectionValue(serviceValue);
        const normalizedRawName = normalizeServiceSelectionName(serviceValue);

        if (normalizedRawValue || normalizedRawName) {
          const normalizedValue = normalizedRawValue.toUpperCase().trim();

          // ✅ Сначала пробуем найти по service_code (коды типа 'k01', 'd05')
          // ⚠️ ВАЖНО: Коды могут быть в формате 'K01', 'k01', 'K01: Название' и т.д.
          let service = servicesData.find((s) => {
            if (!s.service_code) return false;
            const serviceCodeUpper = String(s.service_code).toUpperCase().trim();
            // Убираем ведущие нули для сравнения (k01 = k1)
            const serviceCodeNoZero = serviceCodeUpper.replace(/^([A-Z])0+(\d+)$/, '$1$2');
            const valueNoZero = normalizedValue.replace(/^([A-Z])0+(\d+)$/, '$1$2');

            // Прямое сравнение
            if (serviceCodeUpper === normalizedValue) return true;
            // Сравнение без ведущих нулей
            if (serviceCodeNoZero === valueNoZero) return true;
            // Сравнение с учетом возможного формата 'K01: Название'
            const serviceCodeBase = serviceCodeUpper.split(':')[0].trim();
            const valueBase = normalizedValue.split(':')[0].trim();
            if (serviceCodeBase === valueBase) return true;

            return false;
          });

          // Если не нашли по коду, пробуем по имени (fallback)
          if (!service) {
            const normalizedName = normalizedRawName.toLowerCase().trim();
            service = servicesData.find((s) =>
            s.name && s.name.toLowerCase().trim() === normalizedName
            );
          }

          if (service) {
            originalServiceIds.add(service.id);
            if (service.service_code) {
              originalServiceCodes.add(service.service_code.toUpperCase().trim());
            }
            originalServiceNames.add(String(service.name ?? '').toLowerCase().trim());
            logger.log(`  ✅ Найден service_id=${service.id} для "${normalizedRawValue || normalizedRawName}" (код: ${service.service_code || 'нет'}, имя: ${service.name})`);
          } else {
            // ✅ УЛУЧШЕНО: Показываем примеры кодов из servicesData для отладки
            const exampleCodes = servicesData.
            filter((s) => s.service_code).
            slice(0, 10).
            map((s) => `${s.service_code}: ${s.name}`).
            join(', ');
            logger.warn(`  ⚠️ Услуга "${normalizedRawValue || normalizedRawName || '[empty]'}" не найдена в servicesData. Примеры кодов: ${exampleCodes}`);
          }
        }
      });
    }

    // ✅ ПРИОРИТЕТ 2: queue_numbers - основной источник для всех типов записей
    if (Array.isArray(initialData.queue_numbers) && initialData.queue_numbers.length > 0) {
      logger.log('📋 Извлечение услуг из queue_numbers:', initialData.queue_numbers);
      initialData.queue_numbers.forEach((q) => {
        if (q && q.service_id) {
          originalServiceIds.add(q.service_id);
          const queueId = resolveExplicitQueueEntryId(q);
          if (queueId) originalQueueIds.add(queueId); // ✅ Сохраняем ID записи очереди
          // PR-14: collect updated_at for optimistic locking
          if (queueId) {
            const ts = q.updated_at || q.last_changed_at || ownRowVersion(queueId);
            if (ts) entryUpdatedAtMap[queueId] = ts;
          }
          // Находим service_code и name по service_id
          const service = servicesData.find((s) => s.id === q.service_id);
          if (service) {
            if (service.service_code) {
              originalServiceCodes.add(service.service_code.toUpperCase().trim());
            }
            originalServiceNames.add(String(service.name ?? '').toLowerCase().trim());
          }
        }
        if (q && q.service_code) {
          const normalizedCode = q.service_code.toUpperCase().trim();
          originalServiceCodes.add(normalizedCode);
          const service = servicesData.find((s) =>
          s.service_code && s.service_code.toUpperCase().trim() === normalizedCode
          );
          if (service) {
            originalServiceIds.add(service.id);
            originalServiceNames.add(String(service.name ?? '').toLowerCase().trim());
          }
        }
        if (q && q.service_name) {
          const normalizedName = q.service_name.toLowerCase().trim();
          originalServiceNames.add(normalizedName);
          const service = servicesData.find((s) =>
          s.name && s.name.toLowerCase().trim() === normalizedName
          );
          if (service) {
            originalServiceIds.add(service.id);
            if (service.service_code) {
              originalServiceCodes.add(service.service_code.toUpperCase().trim());
            }
          }
        }
      });
    }

    // ✅ ПРИОРИТЕТ 3: services (массив строк) - может быть кодами или именами
    if (Array.isArray(initialData.services) && initialData.services.length > 0) {
      logger.log('📋 Извлечение услуг из services:', initialData.services);
      initialData.services.forEach((serviceValue) => {
        const normalizedRawValue = normalizeServiceSelectionValue(serviceValue);
        const normalizedRawName = normalizeServiceSelectionName(serviceValue);

        if (normalizedRawValue || normalizedRawName) {
          const normalizedValue = normalizedRawValue.toUpperCase().trim();
          const normalizedName = normalizedRawName.toLowerCase().trim();

          // ✅ Сначала пробуем найти по service_code (коды типа 'k01', 'd05')
          let service = servicesData.find((s) => {
            if (!s.service_code) return false;
            const serviceCodeUpper = String(s.service_code).toUpperCase().trim();
            // Убираем ведущие нули для сравнения (k01 = k1)
            const serviceCodeNoZero = serviceCodeUpper.replace(/^([A-Z])0+(\d+)$/, '$1$2');
            const valueNoZero = normalizedValue.replace(/^([A-Z])0+(\d+)$/, '$1$2');
            return serviceCodeUpper === normalizedValue || serviceCodeNoZero === valueNoZero;
          });

          // Если не нашли по коду, пробуем по имени
          if (!service) {
            service = servicesData.find((s) =>
            s.name && s.name.toLowerCase().trim() === normalizedName
            );
          }

          if (service) {
            originalServiceIds.add(service.id);
            if (service.service_code) {
              originalServiceCodes.add(service.service_code.toUpperCase().trim());
            }
            originalServiceNames.add(String(service.name ?? '').toLowerCase().trim());
            logger.log(`  ✅ Найден service_id=${service.id} для "${normalizedRawValue || normalizedRawName}" (код: ${service.service_code || 'нет'}, имя: ${service.name})`);
          } else {
            logger.warn(`  ⚠️ Услуга "${normalizedRawValue || normalizedRawName || '[empty]'}" не найдена в servicesData (ни по коду, ни по имени)`);
          }
        }
      });
    }

    logger.log('📋 Исходные услуги определены:', {
      serviceIds: Array.from(originalServiceIds),
      serviceCodes: Array.from(originalServiceCodes),
      serviceNames: Array.from(originalServiceNames)
    });

  return identity;
};

// Предикат «новая услуга» для edit-дельты — ТОТ ЖЕ, что в сабмите
// handleComplete (original_queue_id + serviceIds/Codes/Names).
export const isEditDeltaNewItem = (
  item: { original_queue_id?: unknown; service_id?: unknown; _new_for_wizard?: unknown },
  service: WizardServiceRecord | undefined,
  identity: EditOriginalServiceIdentity,
): boolean => {
  if (item._new_for_wizard === true) return true;
  const hasExistingQueueIdentity = Boolean(item.original_queue_id);
  const inIds = identity.serviceIds.has(item.service_id);
  const inCodes = service?.service_code
    ? identity.serviceCodes.has(String(service.service_code).toUpperCase().trim())
    : false;
  const inNames = service?.name
    ? identity.serviceNames.has(String(service.name).toLowerCase().trim())
    : false;
  return !hasExistingQueueIdentity && !inIds && !inCodes && !inNames;
};

// =====================================================================
// W2-PR1: ЦЕЛЕВОЕ СОСТОЯНИЕ edit-дельты (полная корзина, а не только новые)
// =====================================================================

export interface EditDeltaTargetItem {
  service_id: string | number;
  quantity: number;
  specialist_id: string | number | null;
  /** Идентичность исходной записи позиции (Codex R8 PR 3115). */
  queue_entry_id?: number;
}

export interface EditDeltaTargetBuild {
  items: EditDeltaTargetItem[];
  hasNew: boolean;
  hasQuantityChange: boolean;
  /**
   * Codex R9 PR 3118 (P1): изменившиеся позиции БЕЗ идентичности записи
   * очереди (visit-only строки /registrar/queues/today — visit есть,
   * OnlineQueueEntry отсутствует). edit-delta не может их мутировать:
   * backend не нашёл бы активную запись и создал бы ВТОРОЙ визит с целевым
   * количеством, оставив исходный VisitService прежним. Такие позиции
   * НЕ попадают в payload — вызывающий код обязан громко отказать в сабмите
   * (визит-команда — отдельный контракт), молча пропустить = ложный «успех».
   */
  unroutable: Array<{ service_id: string | number; name: string }>;
}

// Собирает edit-delta payload из ВСЕЙ корзины (целевое состояние позиции),
// а не только из новых услуг. Новые услуги — как раньше (specialist_id из
// корзины). Существующая позиция включается ТОЛЬКО когда исходное количество
// известно (service_details после W2-PR1) и пользователь его изменил:
// неизвестное исходное количество нельзя молча превращать в снижение —
// backend применил бы его как negative delta (записал бы целевое количество
// поверх реального). Позиция без изменения количества не отправляется —
// настоящий no-op. Смена врача существующей позиции в payload не передаётся
// (specialist_id=null): контракт переноса — отдельная операция (wave2 PR2).
export const buildEditDeltaTargetItems = (
  cartItems: Array<Record<string, unknown>>,
  servicesData: WizardServiceRecord[],
  identity: EditOriginalServiceIdentity,
): EditDeltaTargetBuild => {
  const build: EditDeltaTargetBuild = { items: [], hasNew: false, hasQuantityChange: false, unroutable: [] };
  (cartItems || []).forEach((item) => {
    if (!item || item.service_id == null) return;
    const service = servicesData.find((s) => String(s.id) === String(item.service_id));
    if (!service) return; // зеркало сабмита: услуга вне справочника не сабмитится
    const quantity = Math.max(1, Number(item.quantity || 1));
    if (isEditDeltaNewItem(item, service, identity)) {
      build.hasNew = true;
      build.items.push({
        service_id: item.service_id as string | number,
        quantity,
        specialist_id: (item.doctor_id as string | number | undefined) ?? null,
      });
      return;
    }
    // Codex R15 #3115 (P1): сравнение по ИДЕНТИЧНОСТИ (запись, услуга) —
    // той же, по которой записывались исходные количества из service_details;
    // оригинальная запись берётся из самой корзинной позиции. Bare-ключ —
    // фолбэк для однозначных легаси-потоков без идентичности записи.
    const originalQueueId = item.original_queue_id ?? item.queue_entry_id ?? null;
    const serviceKey = String(item.service_id);
    const originalQty =
      identity.originalQuantities.get(`${originalQueueId ?? ''}:${serviceKey}`) ??
      identity.originalQuantities.get(serviceKey);
    if (originalQty === undefined) return;
    if (quantity === originalQty) return; // без изменений — no-op
    // Codex R9 PR 3118 (P1): правка количества существующей позиции возможна
    // ТОЛЬКО когда известна её запись очереди. visit-only строка (без
    // OnlineQueueEntry) не маршрутизируется: включение в edit-delta создало
    // бы дублирующий визит на backend. Позиция уходит в unroutable —
    // сабмит блокируется с явной причиной. (originalQueueId вычислен выше —
    // Codex R15: сравнение количеств идёт по той же идентичности записи.)
    if (originalQueueId == null || !Number.isFinite(Number(originalQueueId))) {
      build.unroutable.push({ service_id: item.service_id as string | number, name: String(service.name ?? item.service_id) });
      return;
    }
    build.hasQuantityChange = true;
    // Codex R8 PR 3115 (P1): существующая позиция сохраняет идентичность своей
    // записи (original_queue_id из service_details). При одном service_id под
    // разными врачами/записями правится ИМЕННО названная запись, а не
    // ближайшая по глобальному preferred-набору.
    build.items.push({
      service_id: item.service_id as string | number,
      quantity,
      specialist_id: null,
      queue_entry_id: Number(originalQueueId),
    });
  });
  for (const removed of detectRemovedServicesWithinRetainedEntries(identity, cartItems)) {
    const entryId = Number(removed.queueId);
    if (!Number.isInteger(entryId) || entryId <= 0) {
      build.unroutable.push({ service_id: removed.serviceId, name: removed.name });
      continue;
    }
    build.hasQuantityChange = true;
    build.items.push({
      service_id: removed.serviceId,
      quantity: 0,
      specialist_id: null,
      queue_entry_id: entryId,
    });
  }
  return build;
};

// Codex R9 PR 3118 (P1): громкий отказ для visit-only позиций (визит без
// записи очереди) — изменение количества через edit-delta невозможно, пока
// не существует визит-команда. Молчаливый пропуск позиции = ложный «успех».
export const describeUnroutableEditDeltaRows = (
  rows: Array<{ name: string }>,
): string =>
  `Изменение количества для «${rows.map((r) => r.name).join('», «')}» недоступно: у позиции нет номера очереди. ` +
  'Используйте отмену/корректировку визита или обратитесь к администратору.';
// =====================================================================
// FIX F: СНИМОК СОДЕРЖИМОГО МАСТЕРА (diff «есть ли несохранённые правки»)
// =====================================================================

interface WizardContentShape {
  patient: {
    id: string | number | null;
    fio: string;
    phone: string;
    address: string;
    birth_date: string;
    gender: string;
  };
  cart: {
    items: Array<Record<string, unknown>>;
    discount_mode: string;
    all_free: boolean;
  };
}

// Детерминированная строка-подпись содержимого мастера. Используется для
// сравнения текущего состояния с исходным снимком (Codex R1 #3097: p.id
// больше не считается «контентом» сам по себе — edit-запись без правок
// закрывается без предупреждения о потере данных). Порядок ключей фиксирован,
// строки нормализуются (trim), позиция корзины сводится к значимым полям.
export const wizardContentSignature = (content: WizardContentShape): string => {
  const patient = {
    id: content.patient.id ?? null,
    fio: String(content.patient.fio || '').trim(),
    phone: String(content.patient.phone || '').trim(),
    address: String(content.patient.address || '').trim(),
    birth_date: String(content.patient.birth_date || '').trim(),
    gender: String(content.patient.gender || '').trim(),
  };
  const items = Array.isArray(content.cart.items) ? content.cart.items : [];
  const cart = {
    items: items.map((item) => ({
      service_id: (item as { service_id?: unknown }).service_id ?? null,
      doctor_id: (item as { doctor_id?: unknown }).doctor_id ?? null,
      quantity: (item as { quantity?: unknown }).quantity ?? 1,
      // Codex R12 PR 3097 (P2): идентичность строки в снимке. Без неё
      // позиционный патч гидрации не отличает «гидрация той же услуги»
      // от «пользователь заменил позицию, пока шёл запрос справочника»:
      // замена копировала service_id подмены в снимок, подписи совпадали,
      // и закрытие молча теряло замену.
      service_code: String((item as { service_code?: unknown }).service_code ?? '').trim() || null,
      service_name: String((item as { service_name?: unknown }).service_name ?? '').trim() || null,
    })),
    discount_mode: String(content.cart.discount_mode || 'none'),
    all_free: Boolean(content.cart.all_free),
  };
  return JSON.stringify({ patient, cart });
};

// Codex R3 PR 3097 (P2): парсинг JSON-снимка исходного содержимого мастера.
// null — снимок повреждён/пуст (вызывающий код обязан оставить снимок как был).
export const parseWizardBaseline = (baseline: string): WizardContentShape | null => {
  try {
    const parsed = JSON.parse(baseline) as WizardContentShape | null;
    if (!parsed || typeof parsed !== 'object') return null;
    if (!parsed.patient || !parsed.cart || !Array.isArray(parsed.cart.items)) return null;
    return parsed;
  } catch {
    return null;
  }
};

// Codex R3 PR 3097 (P2): вносит в ИСХОДНЫЙ снимок ТОЛЬКО автогидрированные
// service_id. Полный переснимок живого состояния копировал бы в снимок правки
// пользователя (ФИО/телефон/врач/количество), сделанные, пока шёл запрос
// /registrar/services, — и wizardHasUserContent() возвращал бы false, а
// закрытие молча теряло бы эти правки. Расхождение длины (пользователь
// добавил/удалил позицию, пока шёл запрос) оставляет снимок нетронутым —
// закрытие в этом случае честно предупредит о несохранённых данных.
// Codex R12 PR 3097 (P2): патч ПОЗИЦИОНЕН, поэтому обязан проверять
// идентичность строки (код/имя): замена услуги в строке при той же длине
// корзины больше не копирует service_id подмены в снимок — подпись
// фиксирует замену, и закрытие предупреждает вместо молчаливой потери.
const rowCodeTokens = (item: Record<string, unknown> | null | undefined): Set<string> => {
  const tokens = new Set<string>();
  if (!item) return tokens;
  const code = String(item.service_code ?? item.code ?? '').toLowerCase().trim();
  if (code) {
    tokens.add(code);
    tokens.add(code.replace(/^([a-z])0+(\d+)$/, '$1$2'));
  }
  return tokens;
};

const rowNameToken = (item: Record<string, unknown> | null | undefined): string =>
  String(item?.service_name ?? item?.name ?? '').toLowerCase().trim();

const rowIdentityMatches = (baselineItem: Record<string, unknown>, resolvedItem: Record<string, unknown>): boolean => {
  // Codex R13 PR 3097 (P2): когда код есть у ОБОИХ строк — идентичность
  // решает только код (с паритетом ведущих нулей). Совпадающее отображаемое
  // имя идентичностью не является: Service.name не уникален
  // (backend/app/models/service.py), две одноимённые услуги с разными кодами
  // не должны матчиться — иначе подмена строки гидрацией копирует service_id
  // замены в снимок, и закрытие молча теряло бы правку.
  const baselineCodes = rowCodeTokens(baselineItem);
  const resolvedCodes = rowCodeTokens(resolvedItem);
  if (baselineCodes.size > 0 && resolvedCodes.size > 0) {
    for (const token of baselineCodes) {
      if (resolvedCodes.has(token)) return true;
    }
    return false;
  }
  // Код недоступен хотя бы у одной строки: легаси-данные несут код услуга
  // В КАЧЕСТВЕ имени (k01), поэтому имя сравнивается с именем И кодовыми
  // токенами другой строки — иначе гидрация легаси-строк ломается.
  const baselineName = rowNameToken(baselineItem);
  const resolvedName = rowNameToken(resolvedItem);
  if (!baselineName || !resolvedName) return false;
  if (baselineName === resolvedName) return true;
  return resolvedCodes.has(baselineName) || baselineCodes.has(resolvedName);
};

export const patchBaselineWithResolvedServiceIds = (
  baselineItems: Array<Record<string, unknown>>,
  resolvedItems: Array<Record<string, unknown>>
): Array<Record<string, unknown>> => {
  if (!Array.isArray(baselineItems) || !Array.isArray(resolvedItems)) return baselineItems;
  if (baselineItems.length !== resolvedItems.length) return baselineItems;
  return baselineItems.map((item, index) => {
    const resolved = resolvedItems[index] as Record<string, unknown> | null | undefined;
    const resolvedId = resolved?.service_id;
    if (resolvedId == null) return item;
    const baselineId = (item as { service_id?: unknown }).service_id;
    if (baselineId != null) {
      // позиция уже была идентифицирована в снимке; имя/код синхронизируем
      // ТОЛЬКО для той же услуги (справочник канонизировал название) —
      // иначе подпись ошибочно считала бы замену гидрацией.
      if (String(baselineId) !== String(resolvedId)) return item;
      return {
        ...item,
        service_code: (resolved?.service_code ?? resolved?.code ?? null) as unknown,
        service_name: (resolved?.service_name ?? resolved?.name ?? null) as unknown,
      };
    }
    if (!rowIdentityMatches(item, resolved as Record<string, unknown>)) return item;
    return {
      ...item,
      service_id: resolvedId,
      service_code: (resolved?.service_code ?? resolved?.code ?? null) as unknown,
      service_name: (resolved?.service_name ?? resolved?.name ?? null) as unknown,
    };
  });
};

// Готовые обновления снимка (потолок LOC PR-45): вызываются из эффектов
// гидрации. Возвращают НОВУЮ подпись снимка или null (снимок повреждён —
// вызывающий код обязан оставить его как был).
export const refreshBaselineAfterServiceResolution = (
  baseline: string,
  resolvedItems: Array<Record<string, unknown>>
): string | null => {
  const parsed = parseWizardBaseline(baseline);
  if (!parsed) return null;
  return wizardContentSignature({
    patient: parsed.patient,
    cart: {
      items: patchBaselineWithResolvedServiceIds(parsed.cart.items, resolvedItems),
      discount_mode: parsed.cart.discount_mode,
      all_free: parsed.cart.all_free,
    },
  });
};

export const refreshBaselineAfterGenderHydration = (baseline: string, gender: string): string | null => {
  const parsed = parseWizardBaseline(baseline);
  if (!parsed) return null;
  return wizardContentSignature({
    patient: { ...parsed.patient, gender },
    cart: parsed.cart,
  });
};

// =====================================================================
// CART SERVICE RESOLUTION (SSOT)
// =====================================================================

export interface CartServiceResolution {
  items: Array<Record<string, unknown>>;
  changed: boolean;
}

// Codex R2 #3097: резолвинг ссылок на услуги корзины по справочнику (SSOT).
// Чистая функция, вынесенная из AppointmentWizardV2 (эффект гидрации
// edit-записи): основной файл удержан в пределах потолка LOC PR-45,
// логика резолвинга покрыта unit-тестами напрямую.
//
// Возвращает null, когда делать нечего: нет элементов без service_id,
// нет расхождений имён с SSOT, либо маппинг ничего не изменил.
export const resolveCartServiceReferences = (
  items: Array<Record<string, unknown>>,
  services: Array<Record<string, unknown>>
): CartServiceResolution | null => {
  type _SvcView = { id?: string | number; name?: string | null; service_code?: string | null; price?: number | null };
  type _ItemView = {
    service_id?: string | number;
    service_name?: string;
    service_price?: number;
    doctor_id?: string | number | null;
    _temp_name?: string;
    [k: string]: unknown;
  };

  if (!Array.isArray(items) || items.length === 0 || !Array.isArray(services) || services.length === 0) return null;
  const svcList = services as _SvcView[];

  const unresolvedCount = items.filter((i) => !(i as _ItemView).service_id).length;
  const hasNameMismatches = items.some((item) => {
    if (!(item as _ItemView).service_id) return false;
    const service = svcList.find((s) => s.id === (item as _ItemView).service_id);
    return Boolean(service && service.name && service.name !== (item as _ItemView).service_name);
  });

  // Если нет ни нерешённых услуг, ни несоответствий имён — делать нечего
  if (unresolvedCount === 0 && !hasNameMismatches) return null;

  const updatedItems = items.map((rawItem) => {
    const item = rawItem as _ItemView;

    // Сначала синхронизируем элементы, у которых уже есть service_id, с SSOT
    if (item.service_id) {
      const service = svcList.find((s) => s.id === item.service_id);
      if (service) {
        const nextName = service.name || item.service_name;
        const nextPrice = service.price != null ? service.price : item.service_price || 0;
        if (nextName !== item.service_name || nextPrice !== item.service_price) {
          return { ...rawItem, service_name: nextName, service_price: nextPrice, doctor_id: item.doctor_id || null };
        }
      }
      // service_id есть и изменений нет (или услуга не найдена) — без изменений
      return { ...rawItem, doctor_id: item.doctor_id || null };
    }

    // Ищем услугу по коду (приоритет) или имени
    const searchName = item._temp_name || item.service_name;
    if (!searchName) {
      logger.warn('[resolveCartServiceReferences] item has no searchable name', { item });
      return rawItem;
    }

    // Приводим к верхнему регистру и убираем ведущие нули для сравнения (p09 = p9)
    const searchNameUpper = String(searchName).toUpperCase().trim();
    const searchNameNoZero = searchNameUpper.replace(/^([A-Z])0+(\d+)$/, '$1$2');

    const foundService = svcList.find((s) => {
      // Паритет с прежней логикой: услуги без service_code не участвуют в поиске
      if (!s.service_code) return false;
      const codeUpper = String(s.service_code).toUpperCase().trim();
      const codeNoZero = codeUpper.replace(/^([A-Z])0+(\d+)$/, '$1$2');
      if (codeUpper === searchNameUpper) return true;
      if (codeNoZero === searchNameNoZero) return true;
      return s.name === searchName || s.name === searchNameUpper;
    });

    if (foundService) {
      return {
        ...rawItem,
        service_id: foundService.id,
        service_name: foundService.name, // SSOT: полное название из справочника
        service_price: foundService.price || 0,
        _temp_name: searchName, // исходный код для отладки
        doctor_id: item.doctor_id || null
      };
    }

    logger.warn('[resolveCartServiceReferences] service not found in catalog', { searchName });
    return rawItem;
  });

  const changed = updatedItems.some((rawItem, index) => {
    const item = rawItem as _ItemView;
    const prev = items[index] as _ItemView;
    return item.service_id !== prev.service_id ||
      item.service_price !== prev.service_price ||
      item.service_name !== prev.service_name;
  });

  return changed ? { items: updatedItems, changed } : null;
};

export default {
  PATIENT_NAME_PATTERN,
  MIXED_REPEAT_WARNING,
  STEP_PATIENT,
  STEP_CART,
  TOTAL_STEPS,
  wizardContentSignature,
  getLocalISODate,
  normalizeWizardContractValue,
  getWizardRecordKind,
  getWizardSourceKind,
  hasQueueIdentityValue,
  resolveExplicitQueueEntryId,
  getFirstQueueNumberId,
  resolveOnlineQueueEntryId,
  getRemovedQueueEntryIds,
  cancelRemovedQueueEntries,
  QueueEntryCancelError,
  normalizeServiceSelectionValue,
  normalizeServiceSelectionName,
  normalizeGenderForForm,
  firstNonEmpty,
  resolvePatientGenderValue,
  genderToPatientSexForApi,
  buildCartQuoteRequest,
  buildEditDeltaTargetItems,
  formatBirthDateInput,
  convertDateToISO,
  convertDateFromISO,
  getBirthDateValidationError,
  PATIENT_SELECTED_FROM_CARD_FLAG,
  isPatientSelectedFromCard,
  buildInheritedPatientClearPatch,
  isPhoneDuplicateErrorMessage,
  createIdempotencyKey,
  getWizardDepartmentForService,
  resolveInitialPatientId,
  WIZARD_DEPARTMENT_FILTER_KEYS,
  getWizardDepartmentFilterKeys,
  getWizardServiceTabFilter,
  serviceCodeToWizardCategory,
  activeTabToWizardCategory,
  resolveInitialServiceCategory,
  categories,
  resolveCartServiceReferences
};

// Codex R5 PR 3097 (P2): при условном размонтировании мастера (EditPatientModal
// снимает его с дерева сразу при закрытии) isOpen-эффект не срабатывает, и
// активные дебаунсы уходили в сеть после исчезновения диалога. Хук гасит
// переданные таймеры на unmount. Codex R7 (P2): clearTimeout только на unmount
// — замыкание обновляется через ref на каждом рендере, чтобы любой ререндер
// (загрузка услуг/врачей) не погасил валидный отложенный поиск/проверку телефона.
export const useWizardSearchUnmountCleanup = (
  getTimers: () => Array<ReturnType<typeof setTimeout> | null>
): void => {
  const getTimersRef = useRef(getTimers);
  useEffect(() => {
    getTimersRef.current = getTimers;
  });
  useEffect(
    () => () => { getTimersRef.current().forEach((t) => { if (t) clearTimeout(t); }); },
    [],
  );
};
