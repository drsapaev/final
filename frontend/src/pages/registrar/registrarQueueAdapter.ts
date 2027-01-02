/**
 * Registrar worklist — backend queue entry → worklist row adapter (pure).
 *
 * PR-UI-13-1: extracted verbatim from RegistrarPanel.tsx loadAppointments
 * (Decomp step: the SSOT field-adaptation layer becomes an independently
 * unit-testable pure function).
 *
 * Contract (pinned by RegistrarPanel.contract.test.tsx):
 * - Each backend queue entry maps to exactly ONE frontend row (no dedup,
 *   no aggregation — SSOT: backend owns queue facts).
 * - Entries without an ID are skipped (null).
 * - Patient display fields pass through backend contract first
 *   (fullEntry.* ?? entry.* fallbacks). Explicit nullable patient_gender is
 *   authoritative; older gender aliases fall back via normalizePatientGender.
 *
 * @param entry   one queue entry (may wrap payload in entry.data)
 * @param queue   the owning queue object (queue_tag/specialty/specialist_name)
 * @param data    the full GET /registrar/queues/today response
 * @param dateParam target_date requested for this load
 * @param fallbackPatientLabel localized "unknown patient" label
 */
import { adaptTimeFields } from '../../utils/registrarAggregation';
import { normalizeIssuedQueueTicket, normalizePatientGender } from './registrarHelpers';

export const adaptQueueEntry = (
  entry: Record<string, unknown>,
  queue: Record<string, unknown>,
  data: Record<string, unknown>,
  dateParam: string,
  fallbackPatientLabel: string,
): Record<string, unknown> | null => {
  const fullEntry = (entry.data ?? entry) as Record<string, unknown>;
  const entryId = fullEntry?.id;
  if (!entryId) return null; // Skip entries without ID

  // Only the backend-issued `number` is a ticket fact. `queue_position` can
  // describe a row's position in a response page and must never become a
  // ticket number. Missing, zero, or malformed values stay unassigned.
  const issuedQueueNumber = fullEntry.number;
  const queueNum = normalizeIssuedQueueTicket(issuedQueueNumber) ? issuedQueueNumber : null;
  const ownerKind = fullEntry.queue_owner_kind ?? entry.queue_owner_kind ?? null;
  const ownerId = fullEntry.queue_owner_id ?? entry.queue_owner_id ?? null;
  const specialists = Array.isArray(queue.specialists)
    ? queue.specialists as Array<Record<string, unknown>>
    : [];
  const ownerSpecialist = ownerKind === 'doctor' && ownerId != null
    ? specialists.find((specialist) => String(specialist.id) === String(ownerId))
    : undefined;
  const hasOneUnambiguousSpecialist = specialists.length === 1;
  const queueDoctorName = fullEntry.queue_doctor_name
    ?? fullEntry.doctor_name
    ?? fullEntry.specialist_name
    ?? ownerSpecialist?.name
    ?? (ownerKind === 'doctor'
      && String(queue.specialist_id ?? '') === String(ownerId ?? '')
      ? queue.specialist_name
      : null);
  // The nullable per-entry destination is authoritative. Only an omitted
  // cabinet permits the legacy bucket/owner fallback.
  const queueCabinet = fullEntry.queue_cabinet !== undefined
    ? fullEntry.queue_cabinet
    : entry.queue_cabinet !== undefined
      ? entry.queue_cabinet
      : (ownerKind === 'doctor' ? ownerSpecialist?.cabinet : null)
        ?? (ownerKind === 'resource' ? queue.resource_cabinet ?? queue.cabinet : null)
        // A legacy payload may omit per-entry ownership. A cabinet is still safe
        // only when the payload identifies exactly one doctor with that cabinet.
        ?? (ownerKind == null && hasOneUnambiguousSpecialist
          ? specialists[0]?.cabinet
          : null)
        ?? null;
  const queueTag = fullEntry.queue_tag ?? queue.queue_tag ?? queue.specialty ?? null;
  const queueName = fullEntry.queue_name
    ?? (ownerKind === 'resource' ? queue.resource_display_name ?? queue.specialist_name : null)
    ?? queueDoctorName
    ?? (ownerKind == null && hasOneUnambiguousSpecialist
      ? queue.specialist_name
      : ownerKind == null && specialists.length === 0 && queue.specialist_id == null
        ? queue.specialist_name
        : null)
    ?? queue.specialty
    ?? null;
  // REG-FE-063 (registrar audit #3803, P1): real queue-entry identity for
  // this row's ticket. An online_queue row IS the queue entry, so its id
  // is the entry id; appointment/visit rows carry a ticket only through the
  // read model's queue_entry_id passthrough — a record id is never a
  // fabricated entry id.
  const recordKind = fullEntry.record_kind ?? entry.record_kind ?? null;
  const queueEntryIdentity = (fullEntry.queue_entry_id || entry.queue_entry_id || null)
    ?? (recordKind === 'online_queue' ? entryId : null);
  // Per-entry queue ownership from the read model. The surrounding
  // specialty bucket can contain several doctors and is not an owner.
  const dailyQueueId = fullEntry.daily_queue_id ?? entry.daily_queue_id ?? null;
  const timeFields = adaptTimeFields(entry, data);
  const queueTime = timeFields.queue_time ?? null;
  const canonicalStatus = fullEntry.canonical_status ?? fullEntry.queue_status ?? fullEntry.status ?? null;
  // A present nullable field is the backend's complete answer. The marker
  // distinguishes it from the null we synthesize for older queue responses.
  const hasPatientGenderInFullEntry = Object.prototype.hasOwnProperty.call(fullEntry, 'patient_gender') && fullEntry.patient_gender !== undefined;
  const hasPatientGenderInEntry = Object.prototype.hasOwnProperty.call(entry, 'patient_gender') && entry.patient_gender !== undefined;
  const hasPatientGenderContract = hasPatientGenderInFullEntry || hasPatientGenderInEntry;
  const patientGender = hasPatientGenderInFullEntry
    ? fullEntry.patient_gender
    : hasPatientGenderInEntry
      ? entry.patient_gender
      : normalizePatientGender(fullEntry) ?? normalizePatientGender(entry);

  return {
    // SSOT passthrough
    id: entryId,
    canonical_record_id: fullEntry.canonical_record_id ?? entry.canonical_record_id ?? entryId,
    record_kind: fullEntry.record_kind ?? entry.record_kind ?? null,
    source_kind: fullEntry.source_kind ?? entry.source_kind ?? null,
    // Codex R9 PR 3118 (P1): canonical day of the record from the backend
    // read-model (/registrar/queues/today). adaptTimeFields substitutes
    // created_at for a missing queue time, so without this passthrough the
    // wizard's edit resolver saw the record's CREATION day for future records
    // and the edit quote/commands targeted today instead of the record's day.
    record_date: fullEntry.record_date ?? entry.record_date ?? null,
    visit_id: fullEntry.visit_id || entry.visit_id || null,
    appointment_id: fullEntry.appointment_id || entry.appointment_id || null,
    queue_entry_id: queueEntryIdentity,
    // Per-entry queue ownership from the read model. The surrounding
    // specialty bucket can contain several doctors and is not an owner.
    queue_owner_kind: ownerKind,
    queue_owner_id: ownerId,
    daily_queue_id: dailyQueueId,
    patient_id: 'patient_id' in fullEntry ? fullEntry.patient_id : entry.patient_id,
    patient_fio: fullEntry.patient_fio ?? fullEntry.patient_name ?? entry.patient_fio ?? entry.patient_name ?? fallbackPatientLabel,
    patient_birth_year: fullEntry.patient_birth_year ?? fullEntry.birth_year ?? entry.patient_birth_year ?? entry.birth_year ?? null,
    patient_phone: fullEntry.patient_phone ?? fullEntry.phone ?? entry.patient_phone ?? entry.phone ?? '',
    patient_gender: patientGender,
    gender: patientGender,
    sex: patientGender,
    __patient_gender_contract_present: hasPatientGenderContract,
    address: fullEntry.address ?? entry.address ?? '',
    services: Array.isArray(fullEntry.services) ? fullEntry.services : [],
    service_codes: Array.isArray(fullEntry.service_codes) ? fullEntry.service_codes : [],
    service_details: Array.isArray(fullEntry.service_details) ? fullEntry.service_details : [],
    cost: fullEntry.total_amount ?? fullEntry.cost ?? 0,
    balance_visit_id: fullEntry.balance_visit_id,
    currency: fullEntry.currency,
    total_amount: fullEntry.total_amount,
    paid_amount: fullEntry.paid_amount,
    remaining_amount: fullEntry.remaining_amount,
    payment_status: fullEntry.payment_status ?? null,
    source: fullEntry.source || entry.source || 'desk',
    status: canonicalStatus,
    canonical_status: fullEntry.canonical_status ?? canonicalStatus,
    appointment_status: fullEntry.appointment_status ?? null,
    visit_status: fullEntry.visit_status ?? null,
    queue_status: 'queue_status' in fullEntry ? fullEntry.queue_status : canonicalStatus,
    record_type: fullEntry.record_type ?? fullEntry.type ?? entry.record_type ?? entry.type ?? null,
    ...timeFields,
    // Keep queueTime (computed above) as queue_time fallback for backward compat
    queue_time: queueTime,
    discount_mode: fullEntry.discount_mode ?? null,
    approval_status: fullEntry.approval_status || null,
    available_actions: Array.isArray(fullEntry.available_actions) ? fullEntry.available_actions : undefined,
    can_transfer_queue: Boolean(fullEntry.can_transfer_queue),
    can_mark_paid: Boolean(fullEntry.can_mark_paid),
    blocks_group_payment: (fullEntry.blocks_group_payment ?? entry.blocks_group_payment) === true,
    can_start_visit: Boolean(fullEntry.can_start_visit),
    can_cancel: fullEntry.can_cancel,
    can_reschedule: fullEntry.can_reschedule,
    can_print_ticket: Boolean(fullEntry.can_print_ticket),
    can_complete: Boolean(fullEntry.can_complete),

    // Queue info
    queue_number: queueNum,
    queue_cabinet: queueCabinet,
    queue_doctor_name: queueDoctorName,
    queue_numbers: [{
      // REG-FE-063 (#3803 follow-up): carry the ticket's queue-entry
      // identity and the owning daily queue inside the element, so the
      // all-departments merge can never collapse same-tag tickets that
      // belong to different doctors/queues.
      queue_entry_id: queueEntryIdentity,
      daily_queue_id: dailyQueueId,
      visit_id: fullEntry.visit_id ?? entry.visit_id ?? null,
      number: queueNum,
      queue_doctor_name: queueDoctorName,
      queue_owner_kind: ownerKind,
      queue_owner_id: ownerId,
      queue_cabinet: queueCabinet,
      queue_tag: queueTag,
      queue_name: queueName,
      specialty: queueTag,
      online_direction_code: typeof fullEntry.online_direction_code === 'string'
        ? fullEntry.online_direction_code.trim() || null
        : null,
      status: canonicalStatus,
      available_actions: Array.isArray(fullEntry.available_actions) ? [...fullEntry.available_actions] : undefined,
      created_at: timeFields.created_at,
      queue_time: queueTime,
      updated_at: timeFields.updated_at,
      last_changed_at: timeFields.last_changed_at,
      display_time_kind: timeFields.display_time_kind,
      timezone: timeFields.timezone,
    }],
    specialty: queueTag,
    queue_tag: queueTag,
    queue_name: queueName,
    department: fullEntry.department ?? queueTag,
    department_key: fullEntry.department_key || null,

    // Derived fields (minimal)
    visit_type: fullEntry.visit_type ?? fullEntry.discount_mode ?? null,
    payment_type: fullEntry.payment_type ?? null,
    date: fullEntry.date ?? data.date ?? dateParam,
    appointment_date: fullEntry.appointment_date ?? data.date ?? dateParam,

    // ⭐ SSOT: session_id for visual grouping (presentation only)
    // DO NOT parse this value - it's an opaque string from backend
    session_id: fullEntry.session_id || null,

    // P1 fix: pass through lab report summary so registrar can see
    // if lab results are ready for this patient's visit.
    latest_lab_report: fullEntry.latest_lab_report ?? null,
  };
};

export default adaptQueueEntry;
