import { parseRegistrarTimestamp } from './dateUtils';

export const PAYMENT_RECONCILIATION_REQUIRED = 'reconciliation_required';

export const isAllFreeApprovalPending = (discountMode: unknown, approvalStatus: unknown) =>
  discountMode === 'all_free' && approvalStatus !== 'approved' && approvalStatus !== 'rejected';

export const normalizeRegistrationMode = (value: unknown) => {
  const normalized = String(value || 'none').toLowerCase();
  return ['none', 'repeat', 'benefit', 'all_free'].includes(normalized) ? normalized : 'none';
};

export const normalizePaymentStatus = (value: unknown) => {
  const status = String(value || 'pending').toLowerCase();
  if (status === PAYMENT_RECONCILIATION_REQUIRED) return status;
  return status === 'paid' || status === 'partial' ? status : 'pending';
};

export const getRecordAmount = (appointment: Record<string, unknown>) => {
  const amount = Number(appointment?.cost ?? 0);
  return Number.isFinite(amount) ? amount : 0;
};

/**
 * PR-11: Unified time-field adaptation for registrar/doctor/specialty panels.
 *
 * Extracts the 6 time-related fields that EnhancedAppointmentsTable's
 * getRegistrarTimestampDisplay() needs to render "Очередь" / "Создано" +
 * "Изменено" indicator correctly.
 *
 * Before PR-11, only RegistrarPanel.adaptEntry passed these through.
 * Cardio/Derma/Dental panels dropped them, causing:
 *   - "Очередь" label never showed (fell back to "Создано")
 *   - "Изменено" indicator never rendered after services added
 *
 * Usage:
 *   import { adaptTimeFields } from '../utils/registrarAggregation';
 *   const row = { ...otherFields, ...adaptTimeFields(entry: Record<string, unknown>, data: Record<string, unknown>) };
 *
 * @param {Object} entry - backend queue entry (from /registrar/queues/today)
 * @param {Object} [data] - top-level response (for timezone fallback)
 * @returns {Object} { created_at, queue_time, updated_at, last_changed_at, display_time_kind, timezone }
 */
export const adaptTimeFields = (entry: Record<string, unknown>, data: Record<string, unknown>): Record<string, unknown> => {
  const fullEntry: Record<string, unknown> = (entry?.data as Record<string, unknown>) || entry || {};
  const sourceEntry: Record<string, unknown> = entry || {};

  const createdAt = fullEntry.created_at || sourceEntry.created_at || null;
  const hasQueueTime = Boolean(fullEntry.queue_time || sourceEntry.queue_time);
  const queueTime = fullEntry.queue_time || sourceEntry.queue_time || createdAt;

  return {
    created_at: createdAt,
    queue_time: queueTime,
    updated_at: fullEntry.updated_at || fullEntry.last_changed_at || sourceEntry.updated_at || sourceEntry.last_changed_at || null,
    last_changed_at: fullEntry.last_changed_at || fullEntry.updated_at || sourceEntry.last_changed_at || sourceEntry.updated_at || null,
    display_time_kind: fullEntry.display_time_kind || sourceEntry.display_time_kind || (hasQueueTime ? 'queue_time' : 'created_at'),
    timezone: fullEntry.timezone || sourceEntry.timezone || data?.timezone || 'Asia/Tashkent',
  };
};

export const getRegistrarPresentationSortTime = (record: Record<string, unknown>) => {
  const value = record?.queue_time || record?.created_at || null;
  if (!value) return 0;
  const date = parseRegistrarTimestamp(value);
  return !date || Number.isNaN(date.getTime()) ? 0 : date.getTime();
};

export const compareRegistrarPresentationOrder = (a: Record<string, unknown>, b: Record<string, unknown>) => {
  const aTime = getRegistrarPresentationSortTime(a);
  const bTime = getRegistrarPresentationSortTime(b);
  if (aTime === bTime) {
    return Number(a?.id || 0) - Number(b?.id || 0);
  }
  return aTime - bTime;
};

export const sortRegistrarRowsForPresentation = (records: Record<string, unknown>[] = []) => (
  [...records].sort(compareRegistrarPresentationOrder)
);

const normalizeRecordKind = (appointment: Record<string, unknown>): string => String(
  appointment?.record_kind ?? appointment?.source_kind ?? appointment?.record_type ?? appointment?.type ?? ''
).trim().toLowerCase();

const pickCanonicalVisitId = (appointment: Record<string, unknown>): unknown => appointment?.visit_id ?? appointment?.visitId ?? null;

const pickCanonicalAppointmentId = (appointment: Record<string, unknown>): unknown => appointment?.appointment_id ?? null;

const hasQueueIdentityValue = (value: unknown) => value !== null && value !== undefined && value !== '';

// Codex R12 PR 3118 (P1): ЯВНАЯ identity записи-источника. Без
// queue_numbers-фолбэка: сгенерированные номера не являются entry id
// (паритет с резолвером: queue_id — DailyQueue.id, а не запись).
const pickExplicitSourceQueueEntryId = (appointment: Record<string, unknown>): string | number | null => {
  const explicit = appointment?.queue_entry_id ??
    appointment?.original_queue_id ??
    appointment?.doctor_queue_entry_id ??
    null;
  return hasQueueIdentityValue(explicit) ? (explicit as string | number) : null;
};

// Codex R12 PR 3118 (P1): каждая service_detail унаследует entry id СВОЕЙ
// записи-источника. Путь All Departments сливает несколько записей очереди
// в одну строку пациента, сохраняя только ПЕРВЫЙ верхнеуровневый
// queue_entry_id; без штампа резолвер падал в top-level фолбэк и вешал
// ПЕРВЫЙ id на ВСЕ услуги: правка услуги из другой записи отправляла чужой
// строгий queue_entry_id — 400 при разных тегах или мутация чужой записи
// при совпадающих. Явный per-detail id (если появится в read-модели)
// приоритетен; visit-строки без явного id не штампуются (отказ сохранён).
const stampServiceDetailEntryId = (
  serviceDetail: Record<string, unknown>,
  appointment: Record<string, unknown>
): Record<string, unknown> => {
  if (!serviceDetail || typeof serviceDetail !== 'object') return serviceDetail;
  const sourceEntryId = pickExplicitSourceQueueEntryId(appointment);
  const detailEntryId = serviceDetail.original_queue_id ?? serviceDetail.queue_entry_id ?? sourceEntryId;
  if (!hasQueueIdentityValue(detailEntryId)) return serviceDetail;
  // Preserve the version of the source entry before the patient group combines
  // timestamps. A detail identifying another entry must supply its own version.
  const sourceVersion = String(detailEntryId) === String(sourceEntryId)
    ? appointment.updated_at ?? appointment.last_changed_at ?? null
    : null;
  const identifiedDetail = hasQueueIdentityValue(serviceDetail.original_queue_id) || hasQueueIdentityValue(serviceDetail.queue_entry_id)
    ? serviceDetail
    : { ...serviceDetail, original_queue_id: detailEntryId };
  const version = serviceDetail.updated_at ?? serviceDetail.last_changed_at ?? sourceVersion;
  return version ? { ...identifiedDetail, updated_at: version } : identifiedDetail;
};

const pickQueueNumberEntryId = (queueNumber: unknown): string | number | null => {
  if (!queueNumber || typeof queueNumber !== 'object') return null;
  const qn = queueNumber as Record<string, unknown>;

  const explicitQueueEntryId = qn.original_queue_id ??
    qn.queue_entry_id ??
    qn.doctor_queue_entry_id ??
    null;
  if (hasQueueIdentityValue(explicitQueueEntryId)) {
    return explicitQueueEntryId as string | number;
  }

  if (hasQueueIdentityValue(qn.queue_id)) {
    return null;
  }

  return hasQueueIdentityValue(qn.id) ? (qn.id as string | number) : null;
};

// REG-FE-063 (registrar audit #3803, P1): a bare queue_tag is NOT a ticket
// identity. The queue adapter used to emit queue_numbers elements without
// any identity, so the all-departments merge key degenerated to
// `<queue_tag>_undefined` and silently dropped a patient's second standalone
// ticket of the same specialty (№7 of one cardiologist hid №12 of another).
//
// Merge priority (element-derived only — the key must stay recomputable for
// elements accumulated from earlier rows):
// 1. proven queue-entry identity (queue_entry_id / original_queue_id /
//    doctor_queue_entry_id; legacy `id` only without the DailyQueue marker);
// 2. owning daily queue + ticket number — numbers are per-queue, so the pair
//    identifies the ticket even when the entry id is unknown. The legacy
//    `queue_id` field carries the same DailyQueue ownership (resolver parity,
//    see pickQueueNumberEntryId), so it scopes the key exactly like
//    daily_queue_id instead of falling through to the opaque branch;
// 3. legacy (queue_tag + service_id) scoping for elements that carry one —
//    keyed WITH the ticket number when known: two live tickets of one
//    service differ by number and must never merge (PR #3829 review);
// 4. fully identical opaque content — never merges different numbers.
const queueNumbersMergeKey = (queueNumber: Record<string, unknown>): string => {
  const entryIdentity = pickQueueNumberEntryId(queueNumber);
  if (hasQueueIdentityValue(entryIdentity)) {
    return `queue-entry:${String(entryIdentity)}`;
  }
  const owningDailyQueueId = hasQueueIdentityValue(queueNumber.daily_queue_id)
    ? queueNumber.daily_queue_id
    : queueNumber.queue_id;
  if (hasQueueIdentityValue(owningDailyQueueId) && hasQueueIdentityValue(queueNumber.number)) {
    return `daily-queue:${String(owningDailyQueueId)}#${String(queueNumber.number)}`;
  }
  if (hasQueueIdentityValue(queueNumber.service_id)) {
    const serviceScope = `${String(queueNumber.queue_tag ?? '')}_${String(queueNumber.service_id)}`;
    return hasQueueIdentityValue(queueNumber.number)
      ? `${serviceScope}#${String(queueNumber.number)}`
      : serviceScope;
  }
  return `opaque:${String(queueNumber.queue_tag ?? '')}:${String(queueNumber.number ?? '')}:${String(queueNumber.created_at ?? queueNumber.queue_time ?? '')}`;
};

const pickCanonicalQueueEntryId = (appointment: Record<string, unknown>) => {
  const explicitQueueEntryId = appointment?.queue_entry_id ??
    appointment?.original_queue_id ??
    appointment?.doctor_queue_entry_id ??
    null;
  if (hasQueueIdentityValue(explicitQueueEntryId)) {
    return explicitQueueEntryId as string | number;
  }

  return pickQueueNumberEntryId((appointment?.queue_numbers as unknown[])?.[0]);
};

const pickOnlineQueueRecordId = (appointment: Record<string, unknown>) => {
  const queueEntryId = pickCanonicalQueueEntryId(appointment);
  if (hasQueueIdentityValue(queueEntryId)) {
    return queueEntryId;
  }
  if (
    hasQueueIdentityValue(appointment?.queue_id) ||
    hasQueueIdentityValue((appointment?.queue_numbers as unknown[])?.[0] && ((appointment?.queue_numbers as unknown[])[0] as Record<string, unknown>)?.queue_id)
  ) {
    return null;
  }
  return appointment?.id;
};

const buildRecordRef = (appointment: Record<string, unknown>) => {
  const recordKind = normalizeRecordKind(appointment);
  const recordId = appointment?.canonical_record_id
    ?? (recordKind === 'visit' ? appointment?.visit_id : null)
    ?? (recordKind === 'online_queue' ? pickOnlineQueueRecordId(appointment) : null)
    ?? (recordKind === 'appointment' ? appointment?.appointment_id : null)
    ?? (recordKind === 'online_queue' ? null : appointment?.id);

  if (!['visit', 'online_queue', 'appointment'].includes(recordKind)) return null;
  const numericId = Number(recordId);
  if (!Number.isFinite(numericId) || numericId <= 0) return null;
  return { record_kind: recordKind, record_id: numericId };
};

const buildPatientGroupKey = (appointment: Record<string, unknown>, index: number = 0): string => {
  const patientId = appointment?.patient_id;
  if (isLinkedPatientId(patientId)) {
    const day = appointment.record_date ?? appointment.date ?? appointment.appointment_date;
    return day ? `patient:${patientId}:${day}` : `patient:${patientId}`;
  }

  const fio = String(appointment?.patient_fio || '').trim().toLowerCase();
  const phone = String(appointment?.patient_phone || appointment?.phone || '').replace(/\D/g, '');
  const birth = String(
    appointment?.patient_birth_date ||
    appointment?.birth_date ||
    appointment?.patient_birth_year ||
    ''
  ).trim();
  void fio; void phone; void birth;
  // REGAGG-FE-001 (owner group100, 2026-11-16): демографическая эвристика
  // identity:{fio}|{phone}|{birth} удалена. Без канонического backend
  // patient_id два РАЗНЫХ пациента с одинаковыми unknown/fallback-полями
  // («Неизвестный пациент» + «Не указан» или совпадающие ФИО/телефон без
  // карты) слипались в одну карточку и получали общий grouped command
  // selection — недоказуемая ссылка на пациента. Записи без patient_id
  // всегда живут в своей per-record карточке; один verified patient_id
  // по-прежнему агрегируется в одну.

  const recordRef = buildRecordRef(appointment);
  if (recordRef) {
    return `record:${recordRef.record_kind}:${recordRef.record_id}`;
  }

  return `row:${appointment?.id ?? index}`;
};

const isLinkedPatientId = (value: unknown): boolean => (
  (typeof value === 'number' || (typeof value === 'string' && /^[1-9]\d*$/.test(value)))
  && Number.isSafeInteger(Number(value)) && Number(value) > 0
);

const hasBirthYear = (value: unknown): boolean => (
  (typeof value === 'number' && Number.isInteger(value) && value > 0)
  || (typeof value === 'string' && /^[1-9]\d{3}$/.test(value.trim()))
);

const hasAddress = (value: unknown): value is string => (
  typeof value === 'string' && !['', '—', 'Не указан'].includes(value.trim())
);

const pickPatientGender = (appointment: Record<string, unknown>): string => {
  const gender = appointment?.patient_gender ??
    appointment?.patient_sex ??
    appointment?.gender ??
    appointment?.sex ??
    null;
  return gender != null ? String(gender) : '';
};

export const aggregatePatientsForAllDepartments = (appointments: Record<string, unknown>[] = []) => {
  const patientGroups: Record<string, any> = {};

  const toTime = (value: unknown) => {
    if (!value) return null;
    const date = parseRegistrarTimestamp(value);
    return !date || Number.isNaN(date.getTime()) ? null : date.getTime();
  };

  const pickEarlierTimestamp = (currentValue: unknown, nextValue: unknown) => {
    if (!currentValue) return nextValue || currentValue;
    if (!nextValue) return currentValue;

    const currentTime = toTime(currentValue);
    const nextTime = toTime(nextValue);

    if (currentTime === null) return nextValue;
    if (nextTime === null) return currentValue;

    return nextTime < currentTime ? nextValue : currentValue;
  };

  const pickLaterTimestamp = (currentValue: unknown, nextValue: unknown) => {
    if (!currentValue) return nextValue || currentValue;
    if (!nextValue) return currentValue;

    const currentTime = toTime(currentValue);
    const nextTime = toTime(nextValue);

    if (currentTime === null) return nextValue;
    if (nextTime === null) return currentValue;

    return nextTime > currentTime ? nextValue : currentValue;
  };

  appointments.forEach((appointment: Record<string, unknown>, index: number) => {
    const patientKey = buildPatientGroupKey(appointment, index);
    const normalizedDiscountMode = normalizeRegistrationMode(appointment.discount_mode);
    const normalizedPayment = normalizePaymentStatus(appointment.payment_status);
    const appointmentCost = getRecordAmount(appointment);
    const recordRef = buildRecordRef(appointment);
    const patientGender: string = String(pickPatientGender(appointment) || '');

    if (!patientGroups[patientKey]) {
      const initialVisitId = pickCanonicalVisitId(appointment);
      const initialAppointmentId = pickCanonicalAppointmentId(appointment);
      const initialQueueEntryId = pickCanonicalQueueEntryId(appointment);

      patientGroups[patientKey] = {
        id: appointment.id,
        visit_id: initialVisitId,
        appointment_id: initialAppointmentId,
        queue_entry_id: initialQueueEntryId,
        // audit/phase-6, BS-60: use Sets for deduplication throughout the loop,
        // materialize to arrays only at the finalization step (line 440+).
        // Previously each push was followed by [...new Set(array)] which is
        // O(k) per appointment -> O(k^2) per patient for k appointments.
        // External consumers expect arrays, so we keep the array fields as
        // the canonical source and maintain Sets as a fast dedup index.
        visit_ids: initialVisitId !== null && initialVisitId !== undefined ? [initialVisitId] : [],
        appointment_ids: initialAppointmentId !== null && initialAppointmentId !== undefined ? [initialAppointmentId] : [],
        queue_entry_ids: initialQueueEntryId !== null && initialQueueEntryId !== undefined ? [initialQueueEntryId] : [],
        visit_ids_set: new Set(initialVisitId !== null && initialVisitId !== undefined ? [initialVisitId] : []),
        appointment_ids_set: new Set(initialAppointmentId !== null && initialAppointmentId !== undefined ? [initialAppointmentId] : []),
        queue_entry_ids_set: new Set(initialQueueEntryId !== null && initialQueueEntryId !== undefined ? [initialQueueEntryId] : []),
        aggregated_ids_set: new Set((appointment.aggregated_ids as unknown[]) ? [...(appointment.aggregated_ids as unknown[])] : [appointment.id]),
        patient_id: appointment.patient_id,
        patient_fio: appointment.patient_fio,
        patient_birth_year: appointment.patient_birth_year,
        patient_gender: patientGender,
        gender: patientGender,
        sex: patientGender,
        patient_phone: appointment.patient_phone,
        address: appointment.address,
        visit_type: appointment.visit_type ?? null,
        payment_type: appointment.payment_type ?? null,
        payment_status: normalizedPayment,
        cost: 0,
        status: appointment.status,
        date: appointment.date,
        appointment_date: appointment.appointment_date,
        created_at: appointment.created_at,
        queue_time: appointment.queue_time,
        updated_at: appointment.updated_at || appointment.last_changed_at || appointment.created_at,
        last_changed_at: appointment.last_changed_at || appointment.updated_at || appointment.created_at,
        display_time_kind: appointment.display_time_kind || (appointment.queue_time ? 'queue_time' : 'created_at'),
        timezone: appointment.timezone || 'Asia/Tashkent',
        services: [],
        // Codex R12 PR 3118 (P1): детали первой записи-источника тоже несут её entry id.
        service_details: Array.isArray(appointment.service_details)
          ? appointment.service_details.map((serviceDetail: Record<string, unknown>) => stampServiceDetailEntryId(serviceDetail, appointment))
          : [],
        departments: new Set(),
        doctors: new Set(),
        department: appointment.department,
        doctor_specialty: appointment.doctor_specialty,
        queue_numbers: Array.isArray(appointment.queue_numbers) ? [...appointment.queue_numbers] : [],
        confirmation_status: appointment.confirmation_status,
        confirmed_at: appointment.confirmed_at,
        confirmed_by: appointment.confirmed_by,
        record_type: appointment.record_type,
        source: appointment.source,
        discount_mode: normalizedDiscountMode,
        approval_status: appointment.approval_status,
        grouped_discount_modes: [],
        grouped_payment_statuses: [],
        grouped_payment_types: [],
        // REGAGG-FE-002 (owner group100, 2026-11-16): per-record статусы
        // собираются для честного агрегата — push ниже кладёт по одному
        // статусу на каждую входную запись (конвенция как у grouped_payment_statuses).
        grouped_record_statuses: [],
        grouped_records: [],
        grouped_record_refs: [],
        // audit/phase-6, BS-60: arrays kept in sync with Sets for backward
        // compat (some consumers read array.length / array[0]); Sets are the
        // dedup source of truth.
        aggregated_ids: (appointment.aggregated_ids as unknown[]) ? [...(appointment.aggregated_ids as unknown[])] : [appointment.id],
        // (old field retained for shape compat; the Set above is the SSOT)
      };
    } else {
      // audit/phase-6, BS-60: dedup via Set.add (O(1) per id) instead of
      // [...new Set(array)] (O(k) per appointment). The array field is
      // rebuilt from the Set at the finalization step (line 440+).
      const newIds = (appointment.aggregated_ids as unknown[]) || [appointment.id];
      const aggregatedSet = patientGroups[patientKey].aggregated_ids_set as Set<unknown>;
      for (const id of newIds as unknown[]) {
        aggregatedSet.add(id);
      }
      patientGroups[patientKey].aggregated_ids = [...aggregatedSet];

      const nextVisitId = pickCanonicalVisitId(appointment);
      const nextAppointmentId = pickCanonicalAppointmentId(appointment);
      const nextQueueEntryId = pickCanonicalQueueEntryId(appointment);

      if (nextVisitId !== null && nextVisitId !== undefined) {
        const visitSet = patientGroups[patientKey].visit_ids_set as Set<unknown>;
        visitSet.add(nextVisitId);
        patientGroups[patientKey].visit_ids = [...visitSet];
        if (!patientGroups[patientKey].visit_id) {
          patientGroups[patientKey].visit_id = nextVisitId;
        }
      }

      if (nextAppointmentId !== null && nextAppointmentId !== undefined) {
        const apptSet = patientGroups[patientKey].appointment_ids_set as Set<unknown>;
        apptSet.add(nextAppointmentId);
        patientGroups[patientKey].appointment_ids = [...apptSet];
        if (!patientGroups[patientKey].appointment_id) {
          patientGroups[patientKey].appointment_id = nextAppointmentId;
        }
      }

      if (nextQueueEntryId !== null && nextQueueEntryId !== undefined) {
        const queueSet = patientGroups[patientKey].queue_entry_ids_set as Set<unknown>;
        queueSet.add(nextQueueEntryId);
        patientGroups[patientKey].queue_entry_ids = [...queueSet];
        if (!patientGroups[patientKey].queue_entry_id) {
          patientGroups[patientKey].queue_entry_id = nextQueueEntryId;
        }
      }

      // Fill missing display facts only in an explicitly linked patient
      // group, never from rows grouped by a matching name/phone snapshot.
      const group = patientGroups[patientKey];
      if (isLinkedPatientId(appointment.patient_id)) {
        if (!hasBirthYear(group.patient_birth_year) && hasBirthYear(appointment.patient_birth_year)) {
          group.patient_birth_year = appointment.patient_birth_year;
        }
        if (!hasAddress(group.address) && hasAddress(appointment.address)) {
          group.address = appointment.address;
        }
      }

      if (!patientGroups[patientKey].patient_gender && patientGender) {
        patientGroups[patientKey].patient_gender = patientGender;
        patientGroups[patientKey].gender = patientGender;
        patientGroups[patientKey].sex = patientGender;
      }

      patientGroups[patientKey].queue_time = pickEarlierTimestamp(
        patientGroups[patientKey].queue_time,
        appointment.queue_time,
      );
      patientGroups[patientKey].updated_at = pickLaterTimestamp(
        patientGroups[patientKey].updated_at,
        appointment.updated_at || appointment.last_changed_at,
      );
      patientGroups[patientKey].last_changed_at = pickLaterTimestamp(
        patientGroups[patientKey].last_changed_at,
        appointment.last_changed_at || appointment.updated_at,
      );

      if (Array.isArray(appointment.queue_numbers)) {
        const existingQueueIds = new Set(
          (patientGroups[patientKey].queue_numbers || []).map((qn: Record<string, unknown>) => queueNumbersMergeKey(qn)),
        );

        appointment.queue_numbers.forEach((qn: Record<string, unknown>) => {
          const queueId = queueNumbersMergeKey(qn);
          if (!existingQueueIds.has(queueId)) {
            patientGroups[patientKey].queue_numbers.push(qn);
            existingQueueIds.add(queueId);
          }
        });
      }

      const isQRSource = (src: unknown): boolean => src === 'online';
      const currentIsQR = isQRSource(appointment.source);
      const aggregatedIsQR = isQRSource(patientGroups[patientKey].source);

      if (currentIsQR && !aggregatedIsQR) {
        patientGroups[patientKey].source = appointment.source;
        patientGroups[patientKey].record_type = appointment.record_type || patientGroups[patientKey].record_type;
      }
    }

    patientGroups[patientKey].cost += appointmentCost;
    patientGroups[patientKey].grouped_discount_modes.push(normalizedDiscountMode);
    patientGroups[patientKey].grouped_payment_statuses.push(normalizedPayment);
    // REGAGG-FE-002: статус каждой записи попадает в группу (init кладёт
    // первый, merge — последующие) независимо от порядка ввода.
    patientGroups[patientKey].grouped_record_statuses.push(String(appointment.status ?? ''));
    if (appointment.payment_type) {
      patientGroups[patientKey].grouped_payment_types.push(appointment.payment_type);
    }
    if (recordRef) {
      const refKey = `${recordRef.record_kind}:${recordRef.record_id}`;
      const existingRefKeys = new Set(
        patientGroups[patientKey].grouped_record_refs.map((ref: Record<string, unknown>) => `${ref.record_kind}:${ref.record_id}`),
      );
      if (!existingRefKeys.has(refKey)) {
        patientGroups[patientKey].grouped_record_refs.push(recordRef);
      }
    }
    patientGroups[patientKey].grouped_records.push({
      record_ref: recordRef,
      source_kind: appointment.source_kind ?? appointment.source,
      // REG-FE-069 (audit ledger 3803): канонический id визита этой записи.
      // record_ref.record_id — НЕ он: у online_queue это id записи очереди,
      // у appointment — appointment_id. Потребители, матчащие запись против
      // visit_ids строки (выбор целевого визита при переносе), обязаны
      // использовать это поле, а не record_id.
      visit_id: pickCanonicalVisitId(appointment),
      queue_entry_id: appointment.queue_entry_id ?? null,
      daily_queue_id: appointment.daily_queue_id ?? null,
      queue_doctor_name: appointment.queue_doctor_name ?? appointment.doctor_name ?? null,
      available_actions: Array.isArray(appointment.available_actions) ? [...appointment.available_actions] : undefined,
      can_mark_paid: Boolean(appointment.can_mark_paid),
      blocks_group_payment: appointment.blocks_group_payment === true,
      can_start_visit: Boolean(appointment.can_start_visit),
      can_cancel: appointment.can_cancel,
      can_reschedule: appointment.can_reschedule,
      can_print_ticket: Boolean(appointment.can_print_ticket),
      can_complete: Boolean(appointment.can_complete),
      discount_mode: normalizedDiscountMode,
      approval_status: appointment.approval_status,
      payment_status: normalizedPayment,
      // REGAGG-FE-002: per-record статус для honest breakdown карточки.
      status: appointment.status ?? null,
      payment_type: appointment.payment_type || null,
      balance_visit_id: appointment.balance_visit_id,
      currency: appointment.currency,
      total_amount: appointment.total_amount,
      paid_amount: appointment.paid_amount,
      remaining_amount: appointment.remaining_amount,
      cost: appointmentCost,
      // Per-record queue facts support the registrar's expandable
      // all-departments row without guessing which ticket belongs to which
      // service, owner, cabinet, or visit status.
      queue_number: appointment.queue_number ?? null,
      queue_name: appointment.queue_name ?? null,
      queue_tag: appointment.queue_tag ?? appointment.specialty ?? null,
      queue_cabinet: appointment.queue_cabinet ?? null,
      queue_owner_kind: appointment.queue_owner_kind ?? null,
      queue_owner_id: appointment.queue_owner_id ?? null,
      queue_time: appointment.queue_time ?? null,
      // REG-FE-064 (audit ledger 3803): per-record факты для честного
      // выбора визита при переносе групповой записи — врач, услуги и
      // исходные дата/время конкретного визита, а не только его числовой id.
      doctor_name: appointment.queue_doctor_name || appointment.doctor_name || appointment.specialist_name || null,
      services: Array.isArray(appointment.services) ? [...appointment.services] : [],
      record_date: appointment.record_date ?? appointment.date ?? null,
      appointment_time: appointment.appointment_time ?? appointment.time ?? null,
    });

    if (Array.isArray(appointment.services)) {
      appointment.services.forEach((service) => {
        if (!patientGroups[patientKey].services.includes(service)) {
          patientGroups[patientKey].services.push(service);
        }
      });
    }

    if (Array.isArray(appointment.service_codes)) {
      if (!patientGroups[patientKey].service_codes) {
        patientGroups[patientKey].service_codes = [];
      }
      appointment.service_codes.forEach((code) => {
        if (!patientGroups[patientKey].service_codes.includes(code)) {
          patientGroups[patientKey].service_codes.push(code);
        }
      });
    }

    if (Array.isArray(appointment.service_details)) {
      if (!patientGroups[patientKey].service_details) {
        patientGroups[patientKey].service_details = [];
      }
      const serviceDetailDedupKey = (serviceDetail: Record<string, unknown>): string | null => {
        const serviceKey = serviceDetail.service_id ??
          serviceDetail.id ??
          serviceDetail.service_code ??
          serviceDetail.code ??
          serviceDetail.service_name ??
          serviceDetail.name;
        if (serviceKey === null || serviceKey === undefined) return null;
        // Codex R13 PR 3118 (P1): одна и та же услуга в ДВУХ записях врача —
        // две независимые редактируемые позиции: ключ дедупликации несёт
        // идентичность записи-источника. Прежний ключ только по услуге
        // (id/код/имя) выбрасывал вторую деталь — нормализация показывала
        // лишь первую позицию, и registrar не мог independently править
        // вторую запись. Детали без идентичности записи (visit-only, отказ
        // штампа R12 сохранён) дедуплицируются как прежде — по услуге.
        const entryIdentity = serviceDetail.queue_entry_id ??
          serviceDetail.original_queue_id ??
          null;
        return hasQueueIdentityValue(entryIdentity)
          ? `${String(entryIdentity)}:${String(serviceKey)}`
          : String(serviceKey);
      };
      const existingServiceDetailKeys = new Set(
        patientGroups[patientKey].service_details
          .map((serviceDetail: Record<string, unknown>) => serviceDetailDedupKey(serviceDetail))
          .filter((value: string | null) => value !== null),
      );

      appointment.service_details.forEach((serviceDetail: Record<string, unknown>) => {
        if (!serviceDetail) return;
        const stampedDetail = stampServiceDetailEntryId(serviceDetail, appointment);
        const serviceDetailKey = serviceDetailDedupKey(stampedDetail);
        if (serviceDetailKey === null || existingServiceDetailKeys.has(serviceDetailKey)) {
          return;
        }
        // Codex R12 PR 3118 (P1): id записи-источника этой детали.
        patientGroups[patientKey].service_details.push(stampedDetail);
        existingServiceDetailKeys.add(serviceDetailKey);
      });
    }

    if (appointment.department) {
      patientGroups[patientKey].departments.add(appointment.department);
    }

    if (appointment.doctor_specialty) {
      patientGroups[patientKey].doctors.add(appointment.doctor_specialty);
    }
  });

  return Object.values(patientGroups).map((group): Record<string, unknown> => {
    // audit/phase-6, BS-60: strip the Set index fields before returning —
    // external consumers expect the array shape, not the Sets.
    const groupRecord = group as Record<string, unknown>;
    const {
      visit_ids_set: _visitIdsSet,
      appointment_ids_set: _apptIdsSet,
      queue_entry_ids_set: _queueIdsSet,
      aggregated_ids_set: _aggIdsSet,
      ...groupPublic
    } = groupRecord;
    void _visitIdsSet; void _apptIdsSet; void _queueIdsSet; void _aggIdsSet;

    const records: unknown[] = Array.isArray(group.grouped_records) ? group.grouped_records as unknown[] : [];
    const groupedDiscountModes: unknown[] = Array.isArray(group.grouped_discount_modes) ? group.grouped_discount_modes as unknown[] : [];
    const uniqueRegistrationModes = [...new Set(groupedDiscountModes.filter(Boolean))];
    const groupedPaymentStatuses: unknown[] = Array.isArray(group.grouped_payment_statuses) ? group.grouped_payment_statuses as unknown[] : [];
    const uniquePaymentStatuses = [...new Set(groupedPaymentStatuses.filter(Boolean))];
    const needsPaymentReconciliation = uniquePaymentStatuses.includes(PAYMENT_RECONCILIATION_REQUIRED);
    const groupedPaymentTypes: unknown[] = Array.isArray(group.grouped_payment_types) ? group.grouped_payment_types as unknown[] : [];
    const uniquePaymentTypes = [...new Set(groupedPaymentTypes.filter(Boolean))];
    // REGAGG-FE-002 (owner group100, 2026-11-16): агрегатный статус больше
    // НЕ «статус первой записи». Единственный per-record статус остаётся
    // каноническим; разные статусы дают честную mixed-пометку (рендерится
    // бейджем в appointmentsTableColumns), полный per-record breakdown —
    // в grouped_records[].status и grouped_record_statuses.
    const groupedRecordStatuses: string[] = Array.isArray(group.grouped_record_statuses)
      ? (group.grouped_record_statuses as unknown[]).map((s) => String(s ?? ''))
      : [String(group.status ?? '')];
    const uniqueRecordStatuses = [...new Set(groupedRecordStatuses.filter((s) => s !== ''))];

    const allApprovedZeroCostRegistrations = records.length > 0 && (records as Record<string, unknown>[]).every((record: Record<string, unknown>) => (
      Number(record.cost) <= 0 &&
      (
        record.discount_mode === 'repeat' ||
        record.discount_mode === 'benefit' ||
        (record.discount_mode === 'all_free' && record.approval_status === 'approved')
      )
    ));

    const allPendingAllFree = records.length > 0 && (records as Record<string, unknown>[]).every(
      (record: Record<string, unknown>) => isAllFreeApprovalPending(record.discount_mode, record.approval_status),
    );
    const allPaid = records.length > 0 && (records as Record<string, unknown>[]).every((record: Record<string, unknown>) => record.payment_status === 'paid');
    const allUnpaidMonetary = records.length > 0 && (records as Record<string, unknown>[]).every((record: Record<string, unknown>) => (
      Number(record.cost) > 0 &&
      record.payment_status !== 'paid' &&
      (record.discount_mode !== 'all_free' || record.approval_status === 'rejected')
    ));
    const hasMixedPaymentState = uniquePaymentStatuses.length > 1;
    const hasMixedPaymentMethod = uniquePaymentTypes.length > 1;

    let aggregatePaymentType: string | null = null;
    if (allPendingAllFree) {
      aggregatePaymentType = 'approval_pending';
    } else if (allApprovedZeroCostRegistrations && Number(group.cost as number | string) <= 0) {
      aggregatePaymentType = 'free';
    } else if (hasMixedPaymentState || hasMixedPaymentMethod) {
      aggregatePaymentType = 'mixed_payment';
    } else if (allPaid && uniquePaymentTypes.length === 1) {
      aggregatePaymentType = String(uniquePaymentTypes[0] ?? 'unknown');
    } else if (allPaid) {
      aggregatePaymentType = 'unknown_payment';
    } else if (allUnpaidMonetary) {
      aggregatePaymentType = 'pending_payment';
    } else {
      aggregatePaymentType = 'mixed_payment';
    }

    const single = records.length === 1 ? group.grouped_records[0] : null;

    // One visit can issue several tickets. Sum its receipt only once.
    const balances = new Map<number, Record<string, unknown>>();
    const money = ['total_amount', 'paid_amount', 'remaining_amount'] as const;
    const sameCurrency = new Set((records as Record<string, unknown>[]).map(row => row.currency)).size === 1;
    const verified = sameCurrency && !needsPaymentReconciliation && (records as Record<string, unknown>[]).every(row => {
      const id = Number(row.balance_visit_id);
      if (!Number.isSafeInteger(id) || id <= 0 || !row.currency || money.some(key =>
        row[key] == null || String(row[key]).trim() === '' || !Number.isFinite(Number(row[key])))) return false;
      const previous = balances.get(id);
      if (previous && money.some(key => previous[key] !== row[key])) return false;
      balances.set(id, row);
      return true;
    });
    const sum = (key: typeof money[number]) => verified
      ? Array.from(balances.values()).reduce((n, row) => n + Math.round(Number(row[key]) * 100), 0) / 100
      : null;
    return {
      ...groupPublic,
      // Only a single-record summary can carry an actionable record identity.
      ...(single?.record_ref ? {
        record_kind: single.record_ref.record_kind,
        canonical_record_id: single.record_ref.record_id,
        source_kind: single.source_kind,
        record_date: single.record_date,
        queue_doctor_name: single.queue_doctor_name,
        queue_cabinet: single.queue_cabinet,
        queue_name: single.queue_name,
        queue_owner_kind: single.queue_owner_kind,
        queue_owner_id: single.queue_owner_id,
        daily_queue_id: single.daily_queue_id,
      } : {}),
      total_amount: sum('total_amount'),
      paid_amount: sum('paid_amount'),
      remaining_amount: sum('remaining_amount'),
      currency: verified ? balances.values().next().value?.currency : null,
      visit_type: uniqueRegistrationModes.length === 1 ? group.visit_type : 'mixed',
      discount_mode: uniqueRegistrationModes.length === 1 ? uniqueRegistrationModes[0] : 'mixed',
      payment_type: needsPaymentReconciliation ? null : aggregatePaymentType,
      payment_status: needsPaymentReconciliation
        ? PAYMENT_RECONCILIATION_REQUIRED
        : (uniquePaymentStatuses.length === 1 ? uniquePaymentStatuses[0] : 'mixed'),
      // REGAGG-FE-002: единственный per-record статус — канонический; разные
      // — 'mixed' (не клиническое состояние, а честная агрегатная пометка,
      // как payment_status='mixed'); пустой список — legacy first-status.
      status: uniqueRecordStatuses.length === 1
        ? uniqueRecordStatuses[0]
        : (uniqueRecordStatuses.length === 0 ? group.status : 'mixed'),
      grouped_record_statuses: groupedRecordStatuses,
      cost: sum('total_amount') ?? Number(group.cost as number | string | undefined || 0),
      cost_display: Number(group.cost as number | string | undefined || 0) <= 0 && !allPendingAllFree ? 'free' : null,
    };
  });
};
