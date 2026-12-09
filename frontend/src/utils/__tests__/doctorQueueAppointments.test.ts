import { describe, expect, it } from 'vitest';

import { mergeCompletedDoctorQueueEntries } from '../doctorQueueAppointments';

const completedEntry = (overrides: Record<string, unknown> = {}) => ({
  id: 15,
  patient_id: 503,
  visit_id: 804,
  patient_name: 'SYNTHETIC Patient A',
  number: 3,
  status: 'served',
  available_actions: [],
  ...overrides,
});

const doctorQueueSnapshot = (
  entries: Array<Record<string, unknown>>,
  doctorId = 12,
) => ({
  doctor: { id: doctorId, name: 'SYNTHETIC Doctor A' },
  date: '2026-12-04',
  entries,
});

describe('mergeCompletedDoctorQueueEntries', () => {
  it('adds completed queue visits and keeps their actions read-only', () => {
    const existing = [{ visit_id: 701, queue_entry_id: 42 }];
    const merged = mergeCompletedDoctorQueueEntries(
      existing,
      doctorQueueSnapshot([
        completedEntry(),
        completedEntry({ id: 16, visit_id: 805, status: 'done' }),
        completedEntry({ id: 17, visit_id: 806, status: 'called' }),
        completedEntry({ id: 18, visit_id: null }),
        completedEntry({ id: 19, patient_id: null }),
      ]),
      'dermatology',
      12,
    );

    expect(merged).toHaveLength(3);
    expect(merged[0]).toBe(existing[0]);
    expect(merged[1]).toMatchObject({
      id: 15,
      visit_id: 804,
      patient_id: 503,
      patient_fio: 'SYNTHETIC Patient A',
      specialty: 'dermatology',
      record_kind: 'online_queue',
      doctor_queue_entry_id: 15,
      canonical_record_id: 804,
      canonical_status: 'served',
      queue_status: 'served',
      status: 'completed',
      available_actions: [],
      can_mark_paid: false,
      can_start_visit: false,
      can_print_ticket: false,
      can_complete: false,
      can_cancel: false,
    });
    expect(merged[2]).toMatchObject({
      id: 16,
      canonical_status: 'done',
      status: 'completed',
      available_actions: [],
    });
  });

  it('fails closed on a different doctor and deduplicates queue entry or visit IDs', () => {
    const existing = [
      { queue_entry_id: 15, visit_id: 901 },
      { queue_entry_id: 19, visit_id: 804 },
    ];
    const snapshot = doctorQueueSnapshot([
      completedEntry({ id: 15, visit_id: 902 }),
      completedEntry({ id: 16, visit_id: 804 }),
      completedEntry({ id: 17, visit_id: 905 }),
    ]);

    expect(mergeCompletedDoctorQueueEntries(existing, snapshot, 'dentistry', 99)).toBe(existing);

    const merged = mergeCompletedDoctorQueueEntries(existing, snapshot, 'dentistry', 12);
    expect(merged).toHaveLength(3);
    expect(merged[2]).toMatchObject({ id: 17, visit_id: 905 });
  });
});
