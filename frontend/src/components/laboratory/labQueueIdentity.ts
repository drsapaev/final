type LabRow = Record<string, unknown>;

function id(value: unknown): string | null {
  return (typeof value === 'string' && value.trim() !== '')
    || (typeof value === 'number' && Number.isSafeInteger(value))
    ? String(value) : null;
}

/** Keep the API id untouched. Legacy queue, booking and visit IDs can overlap. */
export function labQueueKey(row: LabRow | null | undefined): string | null {
  if (!row) return null;
  const order = id(row.order_id);
  const booking = id(row.appointment_id);
  const visit = id(row.visit_id);
  const kind = order != null ? 'order' : booking != null ? 'appointment'
    : id(row.record_kind) ?? 'row';
  const source = order ?? booking ?? id(row.id) ?? visit;
  if (source == null) return null;
  return JSON.stringify([kind, source, id(row.patient_id), visit]);
}

/** Never transfer an active selection across patients on refresh. */
export function sameLabQueueRow(current: LabRow | null | undefined, row: LabRow): boolean {
  if (!current || id(current.patient_id) == null) return false;
  const key = labQueueKey(current);
  return key != null && key === labQueueKey(row);
}
