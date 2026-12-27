import { describe, expect, it } from 'vitest';

import { mergeDoctorQueueEntries } from '../doctorQueueAppointments';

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

describe('mergeDoctorQueueEntries', () => {
  it('adds completed queue visits and keeps their actions read-only', () => {
    const existing = [{ visit_id: 701, queue_entry_id: 42 }];
    const merged = mergeDoctorQueueEntries(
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

    expect(mergeDoctorQueueEntries(existing, snapshot, 'dentistry', 99)).toBe(existing);

    const merged = mergeDoctorQueueEntries(existing, snapshot, 'dentistry', 12);
    expect(merged).toHaveLength(3);
    expect(merged[2]).toMatchObject({ id: 17, visit_id: 905 });
  });
});

describe('active doctor queue entries missing from the registrar worklist', () => {
  it('restores in-progress visits with only the actions returned by the owner queue', () => {
    const snapshot = doctorQueueSnapshot([
      completedEntry({
        id: 21, visit_id: 901, status: 'in_progress',
        available_actions: ['complete'], can_complete: true, can_start_visit: false,
      }),
      completedEntry({ id: 22, visit_id: 902, status: 'diagnostics', available_actions: [] }),
      completedEntry({ id: 23, visit_id: 903, status: 'cancelled' }),
    ]);
    const rows = mergeDoctorQueueEntries([], snapshot, 'cardiology', 12);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      visit_id: 901, patient_id: 503, doctor_queue_entry_id: 21,
      status: 'in_progress', available_actions: ['complete'],
      can_complete: true, can_start_visit: false, can_cancel: false,
    });
    expect(rows[1]).toMatchObject({
      visit_id: 902, status: 'diagnostics', available_actions: [], can_complete: false,
    });
  });

  it('rejects a different owner and preserves existing rows for the same visit or queue entry', () => {
    const existing = [{ visit_id: 901, queue_entry_id: 21 }];
    const snapshot = doctorQueueSnapshot([
      completedEntry({ id: 21, visit_id: 902, status: 'in_progress' }),
      completedEntry({ id: 22, visit_id: 901, status: 'in_progress' }),
      completedEntry({ id: 23, visit_id: 903, status: 'in_progress' }),
    ]);
    expect(mergeDoctorQueueEntries(existing, snapshot, 'cardiology', 99)).toBe(existing);
    const rows = mergeDoctorQueueEntries(existing, snapshot, 'cardiology', 12);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toBe(existing[0]);
    expect(rows[1]).toMatchObject({ id: 23, visit_id: 903 });
  });
});
