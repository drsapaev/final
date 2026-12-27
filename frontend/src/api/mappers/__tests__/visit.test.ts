import { describe, expect, it } from 'vitest';
import { mapVisit } from '../visit';

describe('mapVisit', () => {
  it('maps the identity and context needed by physician views', () => {
    expect(mapVisit({
      id: 12, patient_id: 4, doctor_id: 9, planned_date: '2026-12-24',
      status: 'in_progress', patient_fio: 'SYNTHETIC-4', doctor: { id: 9, specialty: 'dermatology' },
    })).toMatchObject({
      id: 12, patientId: 4, doctorId: 9, plannedDate: '2026-12-24',
      status: 'in_progress', patientName: 'SYNTHETIC-4', doctor: { id: 9, specialty: 'dermatology' },
    });
  });

  it('rejects malformed identities and preserves missing context as unknown', () => {
    expect(() => mapVisit({ id: -1, patient_id: 4 })).toThrow();
    expect(() => mapVisit({ id: 12, patient_id: '4' })).toThrow();
    expect(mapVisit({ id: 12 })).toMatchObject({ patientId: null, doctorId: null, doctor: null });
  });
});
