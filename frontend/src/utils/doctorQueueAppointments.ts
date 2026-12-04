import { adaptTimeFields } from './registrarAggregation';

type QueueEntryDto = Record<string, unknown>;

const COMPLETED_QUEUE_STATUSES = new Set(['served', 'completed', 'done']);

const asRecord = (value: unknown): Record<string, unknown> | null => (
  value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null
);

const hasId = (value: unknown): value is string | number => (
  (typeof value === 'string' && value.trim() !== '') ||
  (typeof value === 'number' && Number.isFinite(value))
);

/**
 * Adds completed visits from the authenticated doctor's own queue snapshot to
 * the shared registrar worklist. The registrar read model intentionally keeps
 * served queue entries out of its active rows, while the doctor queue endpoint
 * remains the owner-scoped source for those same-day completed visits.
 */
export function mergeCompletedDoctorQueueEntries<T extends object>(
  appointments: T[],
  queueSnapshot: unknown,
  specialty: string,
  expectedSpecialistId?: string | number | null,
): T[] {
  const payload = asRecord(queueSnapshot);
  const doctor = asRecord(payload?.doctor);
  const specialistId = doctor?.id;
  const entries = Array.isArray(payload?.entries) ? payload.entries : [];

  if (!hasId(specialistId) || !Array.isArray(entries)) return appointments;
  if (hasId(expectedSpecialistId) && String(specialistId) !== String(expectedSpecialistId)) {
    return appointments;
  }

  const merged = [...appointments];
  const existingQueueEntryIds = new Set<string>();
  const existingVisitIds = new Set<string>();

  for (const appointment of appointments) {
    const row = appointment as Record<string, unknown>;
    const queueEntryId = row.doctor_queue_entry_id ?? row.queue_entry_id;
    if (hasId(queueEntryId)) existingQueueEntryIds.add(String(queueEntryId));
    if (hasId(row.visit_id)) existingVisitIds.add(String(row.visit_id));
  }

  for (const rawEntry of entries) {
    const entry = asRecord(rawEntry) as QueueEntryDto | null;
    if (!entry || !hasId(entry.id)) continue;

    const sourceStatus = String(entry.status ?? '').trim().toLowerCase();
    if (!COMPLETED_QUEUE_STATUSES.has(sourceStatus)) continue;

    const patient = asRecord(entry.patient);
    const patientId = entry.patient_id ?? patient?.id;
    const visitId = entry.visit_id;
    // An EMR row needs both a patient and its canonical visit to use the
    // existing open-visit path safely.
    if (!hasId(patientId) || !hasId(visitId)) continue;

    if (existingQueueEntryIds.has(String(entry.id)) || existingVisitIds.has(String(visitId))) {
      continue;
    }

    const patientName = String(entry.patient_name ?? '').trim() || [
      patient?.last_name,
      patient?.first_name,
      patient?.middle_name,
    ].map((part) => String(part ?? '').trim()).filter(Boolean).join(' ');
    if (!patientName) continue;

    const birthDate = String(patient?.birth_date ?? '');
    const birthYear = /^\d{4}/.test(birthDate) ? Number(birthDate.slice(0, 4)) : undefined;
    const completedRow: Record<string, unknown> = {
      id: entry.id,
      appointment_id: null,
      visit_id: visitId,
      patient_id: patientId,
      patient_fio: patientName,
      patient_phone: entry.phone ?? patient?.phone ?? '',
      ...(birthYear ? { patient_birth_year: birthYear } : {}),
      available_actions: Array.isArray(entry.available_actions) ? entry.available_actions : [],
      can_mark_paid: false,
      can_start_visit: false,
      can_print_ticket: false,
      can_complete: false,
      can_cancel: false,
      queue_entry_id: entry.id,
      doctor_queue_entry_id: entry.id,
      canonical_record_id: visitId,
      record_kind: 'online_queue',
      source_kind: 'online_queue',
      canonical_status: sourceStatus,
      queue_status: sourceStatus,
      queue_position: entry.number,
      queue_number: entry.number,
      queue_number_status: sourceStatus,
      doctor: String(doctor?.name ?? ''),
      specialty,
      date: payload?.date,
      appointment_date: payload?.date,
      status: COMPLETED_QUEUE_STATUSES.has(sourceStatus) ? 'completed' : sourceStatus,
      // The queue DTO has no service or payment detail. Omit those fields so
      // the UI presents them as unknown instead of as an empty confirmed set.
      ...adaptTimeFields(entry, payload ?? {}),
    };

    merged.push(completedRow as T);
    existingQueueEntryIds.add(String(entry.id));
    existingVisitIds.add(String(visitId));
  }

  return merged;
}
