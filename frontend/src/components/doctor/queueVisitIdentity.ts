/** A queue ticket, patient and visit are independent backend identities. */
export interface QueueVisitTarget {
  entryId: number;
  patientId: number;
  visitId: number;
  completed: boolean;
}

function positiveId(value: unknown): number | null {
  if (typeof value !== 'number' && typeof value !== 'string') return null;
  return /^[1-9]\d*$/.test(String(value)) && Number.isSafeInteger(Number(value)) ? Number(value) : null;
}

export function queuePatient(row: Record<string, unknown>) {
  const id = positiveId(row.patient_id);
  if (!id) return null;
  if (row.patient != null && (typeof row.patient !== 'object' || !('id' in row.patient)
    || positiveId(row.patient.id) !== id)) return null;
  return {
    id,
    name: typeof row.patient_name === 'string' ? row.patient_name : undefined,
    phone: typeof row.phone === 'string' ? row.phone : undefined,
    status: typeof row.status === 'string' ? row.status : undefined,
  };
}

export function queueVisit(row: Record<string, unknown>): QueueVisitTarget | null {
  const patient = queuePatient(row);
  const entryId = positiveId(row.id);
  const visitId = positiveId(row.visit_id);
  if (!patient || !entryId || !visitId) return null;
  const completed = ['served', 'completed', 'closed', 'done'].includes(patient.status ?? '');
  if (!completed && patient.status !== 'in_progress') return null;
  return { entryId, patientId: patient.id, visitId, completed };
}

/** A visit may first be assigned by start-visit. Never infer it from a ticket. */
export function startedVisit(row: Record<string, unknown>, response: unknown): QueueVisitTarget | null {
  if (!response || typeof response !== 'object') return null;
  const ack = response as Record<string, unknown>;
  const patient = queuePatient(row);
  const visitId = positiveId(ack.visit_id);
  const entryId = positiveId(ack.entry_id);
  if (ack.success !== true || ack.status !== 'in_progress' || !entryId || !patient || !visitId
    || entryId !== positiveId(row.id) || positiveId(ack.patient_id) !== patient.id
    || (row.visit_id != null && positiveId(row.visit_id) !== visitId)) return null;
  return { entryId, patientId: patient.id, visitId, completed: false };
}

export function matchesQueueVisit(row: Record<string, unknown>, target: QueueVisitTarget): boolean {
  const current = queueVisit(row);
  return current !== null && current.entryId === target.entryId && current.patientId === target.patientId
    && current.visitId === target.visitId;
}
