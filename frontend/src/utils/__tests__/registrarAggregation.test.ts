
import { describe, expect, it } from 'vitest';

import { hasBackendAction } from '../../pages/registrar/registrarHelpers';
import {
  adaptTimeFields,
  aggregatePatientsForAllDepartments,
  sortRegistrarRowsForPresentation
} from '../registrarAggregation';

const pickOverride = (overrides: Record<string, unknown>, key: string, fallback: unknown): unknown => (
  Object.prototype.hasOwnProperty.call(overrides, key) ? overrides[key] : fallback
);

const makeAppointment = (overrides: Record<string, unknown> = {}) => ({
  id: overrides.id ?? 1,
  patient_id: overrides.patient_id ?? 10,
  patient_fio: overrides.patient_fio ?? 'Тест Пациент',
  patient_birth_year: overrides.patient_birth_year ?? 1990,
  patient_gender: pickOverride(overrides, 'patient_gender', null),
  gender: pickOverride(overrides, 'gender', overrides.patient_gender ?? null),
  sex: pickOverride(overrides, 'sex', overrides.gender ?? overrides.patient_gender ?? null),
  patient_phone: overrides.patient_phone ?? '+998900000000',
  address: overrides.address ?? 'Тестовый адрес',
  visit_id: pickOverride(overrides, 'visit_id', overrides.id ?? 1),
  appointment_id: pickOverride(overrides, 'appointment_id', overrides.id ?? 1),
  queue_entry_id: overrides.queue_entry_id ?? null,
  queue_number: pickOverride(overrides, 'queue_number', null),
  queue_name: pickOverride(overrides, 'queue_name', null),
  queue_tag: pickOverride(overrides, 'queue_tag', null),
  queue_cabinet: pickOverride(overrides, 'queue_cabinet', null),
  queue_owner_kind: pickOverride(overrides, 'queue_owner_kind', null),
  queue_owner_id: pickOverride(overrides, 'queue_owner_id', null),
  queue_doctor_name: pickOverride(overrides, 'queue_doctor_name', null),
  queue_id: overrides.queue_id ?? null,
  canonical_record_id: overrides.canonical_record_id,
  visit_type: overrides.visit_type ?? null,
  payment_type: overrides.payment_type ?? null,
  payment_status: overrides.payment_status ?? 'pending',
  cost: overrides.cost ?? 0,
  status: overrides.status ?? 'waiting',
  date: overrides.date ?? '2026-04-15',
  appointment_date: overrides.appointment_date ?? '2026-04-15',
  appointment_time: pickOverride(overrides, 'appointment_time', null),
  time: pickOverride(overrides, 'time', null),
  created_at: overrides.created_at ?? '2026-04-15T10:00:00Z',
  queue_time: overrides.queue_time ?? '2026-04-15T09:45:00+05:00',
  services: overrides.services ?? [],
  service_codes: overrides.service_codes ?? [],
  service_details: overrides.service_details ?? [],
  department: overrides.department ?? 'cardiology',
  doctor_specialty: overrides.doctor_specialty ?? null,
  queue_numbers: overrides.queue_numbers ?? [],
  confirmation_status: overrides.confirmation_status ?? null,
  confirmed_at: overrides.confirmed_at ?? null,
  confirmed_by: overrides.confirmed_by ?? null,
  record_type: overrides.record_type ?? 'visit',
  source: overrides.source ?? 'desk',
  discount_mode: overrides.discount_mode ?? 'none',
  approval_status: overrides.approval_status ?? null,
  available_actions: overrides.available_actions ?? [],
  can_mark_paid: overrides.can_mark_paid ?? false,
  blocks_group_payment: overrides.blocks_group_payment ?? false,
  can_start_visit: overrides.can_start_visit ?? false,
  can_cancel: overrides.can_cancel ?? false,
  can_print_ticket: overrides.can_print_ticket ?? false,
  can_complete: overrides.can_complete ?? false,
  aggregated_ids: overrides.aggregated_ids,
});

describe('aggregatePatientsForAllDepartments', () => {
  it('retains recorded birth year and address when the first row of the same linked patient is incomplete', () => {
    const first = { ...makeAppointment({ id: 181, patient_id: 11 }), patient_birth_year: null, address: '' };
    const later = makeAppointment({ id: 182, patient_id: 11, patient_birth_year: 1987, address: 'SYNTHETIC-ADDRESS' });

    const result = aggregatePatientsForAllDepartments([first, later]);

    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({ patient_birth_year: 1987, address: 'SYNTHETIC-ADDRESS' });
  });

  it('does not replace filled values or import an address from a name-only identity group', () => {
    const linked = makeAppointment({ id: 181, patient_id: 11, patient_birth_year: 1987, address: 'SYNTHETIC-PRIMARY' });
    const duplicate = makeAppointment({ id: 182, patient_id: 11, patient_birth_year: 1980, address: 'SYNTHETIC-OTHER' });
    const unlinked = { ...makeAppointment({ id: 183 }), patient_id: null, address: '' };
    const loose = { ...makeAppointment({ id: 184 }), patient_id: null, address: 'SYNTHETIC-DO-NOT-COPY' };

    expect(aggregatePatientsForAllDepartments([linked, duplicate])[0]).toMatchObject({
      patient_birth_year: 1987, address: 'SYNTHETIC-PRIMARY',
    });
    expect(aggregatePatientsForAllDepartments([unlinked, loose])[0].address).toBe('');
  });

  it('keeps a single registration type when all grouped rows match', () => {
    const result = aggregatePatientsForAllDepartments([
      makeAppointment({ id: 1, cost: 0, discount_mode: 'repeat' }),
      makeAppointment({ id: 2, cost: 0, discount_mode: 'repeat' }),
    ]);

    expect(result).toHaveLength(1);
    expect(result[0].discount_mode).toBe('repeat');
    expect(result[0].payment_type).toBe('free');
    expect(result[0].cost).toBe(0);
    expect(result[0].cost_display).toBe('free');
  });

  it('marks grouped rows with mixed registration types as mixed', () => {
    const result = aggregatePatientsForAllDepartments([
      makeAppointment({ id: 1, cost: 0, discount_mode: 'repeat' }),
      makeAppointment({ id: 2, cost: 100000, discount_mode: 'none' }),
    ]);

    expect(result).toHaveLength(1);
    expect(result[0].discount_mode).toBe('mixed');
    expect(result[0].visit_type).toBe('mixed');
  });

  it('shows free payment state for approved zero-cost registrations', () => {
    const result = aggregatePatientsForAllDepartments([
      makeAppointment({ id: 1, cost: 0, discount_mode: 'benefit' }),
      makeAppointment({ id: 2, cost: 0, discount_mode: 'all_free', approval_status: 'approved' }),
    ]);

    expect(result[0].payment_type).toBe('free');
    expect(result[0].cost).toBe(0);
    expect(result[0].cost_display).toBe('free');
  });

  it('shows approval_pending for pending all-free groups', () => {
    const result = aggregatePatientsForAllDepartments([
      makeAppointment({ id: 1, cost: 0, discount_mode: 'all_free', approval_status: 'pending' }),
      makeAppointment({ id: 2, cost: 0, discount_mode: 'all_free', approval_status: null }),
    ]);

    expect(result[0].discount_mode).toBe('all_free');
    expect(result[0].payment_type).toBe('approval_pending');
    expect(result[0].cost_display).toBeNull();
    expect(result[0]).not.toHaveProperty('can_mark_paid');
    expect(result[0]).not.toHaveProperty('can_start_visit');
    expect(result[0]).not.toHaveProperty('can_cancel');
    expect(result[0]).not.toHaveProperty('can_print_ticket');
  });

  it('shows the ordinary amount due after an All Free rejection', () => {
    const result = aggregatePatientsForAllDepartments([
      makeAppointment({ id: 1, cost: 200000.50, discount_mode: 'all_free', approval_status: 'rejected' }),
    ]);

    expect(result[0].payment_type).toBe('pending_payment');
    expect(result[0].cost).toBe(200000.50);
    expect(result[0].cost_display).toBeNull();
  });

  it('shows mixed payment for groups with mixed statuses or methods', () => {
    const result = aggregatePatientsForAllDepartments([
      makeAppointment({ id: 1, cost: 100000, discount_mode: 'none', payment_status: 'paid', payment_type: 'cash' }),
      makeAppointment({ id: 2, cost: 50000, discount_mode: 'none', payment_status: 'pending', payment_type: null }),
    ]);

    expect(result[0].payment_status).toBe('mixed');
    expect(result[0].payment_type).toBe('mixed_payment');
    expect(result[0].cost).toBe(150000);
    expect(result[0]).not.toHaveProperty('can_mark_paid');
    expect(result[0]).not.toHaveProperty('can_start_visit');
    expect(result[0]).not.toHaveProperty('can_cancel');
    expect(result[0]).not.toHaveProperty('can_print_ticket');
  });

  it('does not invent cash payment type when backend value is absent', () => {
    const result = aggregatePatientsForAllDepartments([
      makeAppointment({ id: 1, cost: 100000, payment_status: 'pending', payment_type: null, discount_mode: 'none' }),
    ]);

    expect(result[0].payment_type).toBe('pending_payment');
    expect(result[0].grouped_payment_types).toEqual([]);
    expect(result[0]).not.toHaveProperty('can_mark_paid');
    expect(result[0]).not.toHaveProperty('can_start_visit');
    expect(result[0]).not.toHaveProperty('can_cancel');
    expect(result[0]).not.toHaveProperty('can_print_ticket');
  });

  it('keeps reconciliation visible and prevents payment on an affected group only', () => {
    const payable = { cost: 50000, payment_status: 'pending', available_actions: ['mark_paid'], can_mark_paid: true };
    const [affected, unrelated] = aggregatePatientsForAllDepartments([
      makeAppointment({ id: 1, payment_status: 'reconciliation_required', payment_type: null, cost: 100000, blocks_group_payment: true }),
      makeAppointment({ id: 2, ...payable }),
      makeAppointment({ id: 3, patient_id: 20, ...payable }),
    ]);

    expect(affected.payment_status).toBe('reconciliation_required');
    expect(affected.payment_type).toBeNull();
    expect(affected.grouped_records).toEqual(expect.arrayContaining([
      expect.objectContaining({ payment_status: 'reconciliation_required', blocks_group_payment: true }),
    ]));
    expect(hasBackendAction(affected, 'mark_paid')).toBe(false);
    expect(hasBackendAction(unrelated, 'mark_paid')).toBe(true);
    expect(hasBackendAction({ payment_status: 'reconciliation_required', available_actions: ['mark_paid'] }, 'mark_paid')).toBe(true);
  });

  it('preserves backend command availability only inside grouped records', () => {
    const result = aggregatePatientsForAllDepartments([
      makeAppointment({
        id: 1,
        cost: 100000,
        canonical_record_id: 101,
        record_kind: 'visit',
        available_actions: ['mark_paid'],
        can_mark_paid: true,
        can_start_visit: false,
        can_cancel: true,
      }),
      makeAppointment({
        id: 2,
        cost: 50000,
        canonical_record_id: 202,
        record_kind: 'online_queue',
        queue_entry_id: 202,
        available_actions: ['start_visit'],
        can_mark_paid: false,
        can_start_visit: true,
        can_cancel: false,
      }),
    ]);

    expect(result).toHaveLength(1);
    expect(result[0].payment_type).toBe('pending_payment');
    expect(result[0]).not.toHaveProperty('available_actions');
    expect(result[0]).not.toHaveProperty('can_mark_paid');
    expect(result[0]).not.toHaveProperty('can_start_visit');
    expect(result[0]).not.toHaveProperty('can_cancel');
    expect(result[0]).not.toHaveProperty('can_print_ticket');
    expect(result[0]).not.toHaveProperty('can_complete');
    expect(result[0].grouped_records).toMatchObject([
      {
        available_actions: ['mark_paid'],
        can_mark_paid: true,
        can_start_visit: false,
        can_cancel: true,
      },
      {
        available_actions: ['start_visit'],
        can_mark_paid: false,
        can_start_visit: true,
        can_cancel: false,
      },
    ]);
  });

  // REG-FE-069: grouped_records must carry the CANONICAL visit id of each
  // record. record_ref.record_id lives in a different id space for
  // online_queue (queue-entry id) and appointment (appointment_id) records —
  // consumers matching records against the row's visit_ids (the reschedule
  // target-visit choice) need the explicit visit_id field.
  it('stamps each grouped record with its canonical visit id, distinct from the record ref id (REG-FE-069)', () => {
    const result = aggregatePatientsForAllDepartments([
      makeAppointment({
        id: 900001,
        record_kind: 'online_queue',
        record_type: 'online_queue',
        canonical_record_id: 900001,
        visit_id: 555,
        queue_entry_id: 900001,
        available_actions: ['start_visit'],
        can_start_visit: true,
      }),
      makeAppointment({
        id: 3,
        record_kind: 'visit',
        canonical_record_id: 556,
        visit_id: 556,
        available_actions: ['mark_paid'],
        can_mark_paid: true,
      }),
    ]);

    expect(result).toHaveLength(1);
    expect(result[0].visit_ids).toEqual([555, 556]);
    expect(result[0].grouped_records).toMatchObject([
      // online_queue: record_ref.record_id is the queue-entry id (900001),
      // the canonical visit id is 555 — both must be present, each in its
      // own field.
      { record_ref: { record_kind: 'online_queue', record_id: 900001 }, visit_id: 555 },
      { record_ref: { record_kind: 'visit', record_id: 556 }, visit_id: 556 },
    ]);
  });

  it('keeps visit_id null inside grouped records when the record carries no visit identity', () => {
    const result = aggregatePatientsForAllDepartments([
      makeAppointment({
        id: 900002,
        record_kind: 'online_queue',
        record_type: 'online_queue',
        canonical_record_id: 900002,
        visit_id: null,
        appointment_id: null,
        queue_entry_id: 900002,
        available_actions: ['cancel'],
        can_cancel: true,
      }),
    ]);

    expect(result).toHaveLength(1);
    expect(result[0].grouped_records).toMatchObject([
      { record_ref: { record_kind: 'online_queue', record_id: 900002 }, visit_id: null },
    ]);
  });

  it('does not synthesize visit or appointment ids from online queue row ids', () => {
    const result = aggregatePatientsForAllDepartments([
      makeAppointment({
        id: 900001,
        record_kind: 'online_queue',
        record_type: 'online_queue',
        canonical_record_id: 900001,
        visit_id: null,
        appointment_id: null,
        queue_entry_id: 900001,
        available_actions: ['cancel'],
        can_cancel: true,
      }),
    ]);

    expect(result).toHaveLength(1);
    expect(result[0].visit_id).toBeNull();
    expect(result[0].appointment_id).toBeNull();
    expect(result[0].visit_ids).toEqual([]);
    expect(result[0].appointment_ids).toEqual([]);
    expect(result[0].queue_entry_id).toBe(900001);
    expect(result[0].queue_entry_ids).toEqual([900001]);
    expect(result[0].grouped_record_refs).toEqual([
      { record_kind: 'online_queue', record_id: 900001 },
    ]);
  });

  it('promotes only explicit queue entry identity from queue_numbers', () => {
    const result = aggregatePatientsForAllDepartments([
      makeAppointment({
        id: 31,
        record_kind: 'online_queue',
        record_type: 'online_queue',
        canonical_record_id: null,
        visit_id: null,
        appointment_id: null,
        queue_entry_id: null,
        queue_numbers: [
          {
            id: 31,
            queue_id: 31,
            queue_entry_id: 9001,
            number: 4,
          },
        ],
      }),
    ]);

    expect(result).toHaveLength(1);
    expect(result[0].queue_entry_id).toBe(9001);
    expect(result[0].queue_entry_ids).toEqual([9001]);
    expect(result[0].grouped_record_refs).toEqual([
      { record_kind: 'online_queue', record_id: 9001 },
    ]);
  });

  it('does not promote DailyQueue ids into online queue record refs', () => {
    const result = aggregatePatientsForAllDepartments([
      makeAppointment({
        id: 31,
        record_kind: 'online_queue',
        record_type: 'online_queue',
        canonical_record_id: null,
        visit_id: null,
        appointment_id: null,
        queue_entry_id: null,
        queue_numbers: [
          {
            id: 31,
            queue_id: 31,
            number: 4,
          },
        ],
      }),
    ]);

    expect(result).toHaveLength(1);
    expect(result[0].queue_entry_id).toBeNull();
    expect(result[0].queue_entry_ids).toEqual([]);
    expect(result[0].grouped_record_refs).toEqual([]);
  });

  it('REG-FE-063 (#3803): keeps BOTH same-tag tickets of different doctors (№7 + №12)', () => {
    // Two doctors of one specialty, one patient: the old merge key
    // degenerated to `<queue_tag>_undefined` and dropped the second ticket.
    const result = aggregatePatientsForAllDepartments([
      makeAppointment({
        id: 101,
        record_kind: 'online_queue',
        record_type: 'online_queue',
        queue_entry_id: 101,
        queue_numbers: [
          { queue_entry_id: 101, daily_queue_id: 91, number: 7, queue_tag: 'cardio', status: 'waiting' },
        ],
      }),
      makeAppointment({
        id: 102,
        record_kind: 'online_queue',
        record_type: 'online_queue',
        queue_entry_id: 102,
        queue_numbers: [
          { queue_entry_id: 102, daily_queue_id: 92, number: 12, queue_tag: 'cardio', status: 'waiting' },
        ],
      }),
    ]);

    expect(result).toHaveLength(1);
    const numbers = (result[0].queue_numbers as Array<Record<string, unknown>>).map((qn) => qn.number);
    expect(numbers).toEqual([7, 12]);
  });

  it('REG-FE-063 (#3803): same ticket number in two different daily queues is TWO tickets, not one', () => {
    // Backend contract (test_two_doctor_queues_with_same_ticket_number_keep_own_values):
    // two doctors of one specialty may both hold №7 — the merge must keep both.
    const result = aggregatePatientsForAllDepartments([
      makeAppointment({
        id: 201,
        record_kind: 'visit',
        queue_numbers: [
          { daily_queue_id: 91, number: 7, queue_tag: 'cardio', status: 'waiting' },
        ],
      }),
      makeAppointment({
        id: 202,
        record_kind: 'visit',
        queue_numbers: [
          { daily_queue_id: 92, number: 7, queue_tag: 'cardio', status: 'waiting' },
        ],
      }),
    ]);

    expect(result).toHaveLength(1);
    const keys = (result[0].queue_numbers as Array<Record<string, unknown>>)
      .map((qn) => `${qn.daily_queue_id}#${qn.number}`);
    expect(keys).toEqual(['91#7', '92#7']);
  });

  it('REG-FE-063 (#3803): a repeated identical ticket (same entry identity) is still merged once', () => {
    const element = { queue_entry_id: 300, daily_queue_id: 93, number: 5, queue_tag: 'cardio', status: 'waiting' };
    const result = aggregatePatientsForAllDepartments([
      makeAppointment({ id: 301, record_kind: 'online_queue', queue_entry_id: 300, queue_numbers: [element] }),
      makeAppointment({ id: 302, record_kind: 'online_queue', queue_entry_id: 300, queue_numbers: [{ ...element }] }),
    ]);

    expect(result).toHaveLength(1);
    expect(result[0].queue_numbers).toHaveLength(1);
    expect((result[0].queue_numbers as Array<Record<string, unknown>>)[0].number).toBe(5);
  });

  it('REG-FE-063 (#3803): legacy service scoping (queue_tag + service_id) still merges equal elements', () => {
    const result = aggregatePatientsForAllDepartments([
      makeAppointment({
        id: 401,
        queue_numbers: [{ queue_tag: 'cardio', service_id: 55, number: 3, status: 'waiting' }],
      }),
      makeAppointment({
        id: 402,
        queue_numbers: [{ queue_tag: 'cardio', service_id: 55, number: 3, status: 'waiting' }],
      }),
    ]);

    expect(result).toHaveLength(1);
    expect(result[0].queue_numbers).toHaveLength(1);
  });

  it('REG-FE-063 (#3829 review): legacy service scoping must NOT merge different numbers (№7 + №12)', () => {
    // Review case: {queue_tag:'cardio', service_id:55, number:7} and
    // {queue_tag:'cardio', service_id:55, number:12} shared the `cardio_55`
    // key, so the second standalone ticket of the same service was dropped.
    const result = aggregatePatientsForAllDepartments([
      makeAppointment({
        id: 501,
        queue_numbers: [{ queue_tag: 'cardio', service_id: 55, number: 7, status: 'waiting' }],
      }),
      makeAppointment({
        id: 502,
        queue_numbers: [{ queue_tag: 'cardio', service_id: 55, number: 12, status: 'waiting' }],
      }),
    ]);

    expect(result).toHaveLength(1);
    const numbers = (result[0].queue_numbers as Array<Record<string, unknown>>).map((qn) => qn.number);
    expect(numbers).toEqual([7, 12]);
  });

  it('REG-FE-063 (#3829 review): legacy queue_id marks the owning DailyQueue — two queues keep their own №7', () => {
    // queue_id is a DailyQueue.id (resolver parity), not an entry id. Two
    // elements with different queue_id but equal tag/number/time are tickets
    // of DIFFERENT queues; the opaque fallback must not collapse them.
    const created_at = '2026-11-02T09:15:00+05:00';
    const result = aggregatePatientsForAllDepartments([
      makeAppointment({
        id: 601,
        queue_numbers: [{ queue_id: 31, queue_tag: 'cardio', number: 7, created_at }],
      }),
      makeAppointment({
        id: 602,
        queue_numbers: [{ queue_id: 32, queue_tag: 'cardio', number: 7, created_at }],
      }),
    ]);

    expect(result).toHaveLength(1);
    const queueIds = (result[0].queue_numbers as Array<Record<string, unknown>>).map((qn) => qn.queue_id);
    expect(queueIds).toEqual([31, 32]);
  });

  it('REG-FE-063 (#3829 review): the same legacy ticket (queue_id + number) seen in two rows still merges once', () => {
    const result = aggregatePatientsForAllDepartments([
      makeAppointment({
        id: 701,
        queue_numbers: [{ queue_id: 31, queue_tag: 'cardio', number: 7, status: 'waiting' }],
      }),
      makeAppointment({
        id: 702,
        queue_numbers: [{ queue_id: 31, queue_tag: 'cardio', number: 7, status: 'served' }],
      }),
    ]);

    expect(result).toHaveLength(1);
    expect(result[0].queue_numbers).toHaveLength(1);
    expect((result[0].queue_numbers as Array<Record<string, unknown>>)[0].number).toBe(7);
  });

  it('preserves the earliest queue_time when grouping all departments', () => {
    const result = aggregatePatientsForAllDepartments([
      makeAppointment({
        id: 1,
        queue_time: '2026-04-15T09:30:00+05:00',
        created_at: '2026-04-15T09:31:00+05:00',
      }),
      makeAppointment({
        id: 2,
        queue_time: '2026-04-15T09:35:00+05:00',
        created_at: '2026-04-15T09:36:00+05:00',
      }),
    ]);

    expect(result).toHaveLength(1);
    expect(result[0].queue_time).toBe('2026-04-15T09:30:00+05:00');
    expect(result[0].created_at).toBe('2026-04-15T09:31:00+05:00');
  });

  it('preserves service_details for all-departments edit mode identity', () => {
    const result = aggregatePatientsForAllDepartments([
      makeAppointment({
        id: 1,
        service_details: [{ service_id: 10, service_code: 'K01', service_name: 'Консультация кардиолога' }],
      }),
      makeAppointment({
        id: 2,
        service_details: [{ service_id: 20, service_code: 'L01', service_name: 'Общий анализ крови' }],
      }),
    ]);

    expect(result).toHaveLength(1);
    expect(result[0].service_details).toEqual([
      { service_id: 10, service_code: 'K01', service_name: 'Консультация кардиолога' },
      { service_id: 20, service_code: 'L01', service_name: 'Общий анализ крови' },
    ]);
  });

  it('Codex R13 PR 3118 (P1): same service in two queue entries stays as TWO editable details', () => {
    // Одна услуга в двух doctor-owned записях — две независимые позиции:
    // дедупликация по услуге выбрасывала вторую деталь, и registrar не мог
    // independently править вторую запись (edit-delta per-entry маршрут).
    const result = aggregatePatientsForAllDepartments([
      makeAppointment({
        id: 101,
        service_details: [{ service_id: 10, service_code: 'K01', service_name: 'Консультация', quantity: 1, original_queue_id: 101 }],
      }),
      makeAppointment({
        id: 102,
        service_details: [{ service_id: 10, service_code: 'K01', service_name: 'Консультация', quantity: 2, original_queue_id: 102 }],
      }),
    ]);

    expect(result).toHaveLength(1);
    const details = result[0].service_details as Array<Record<string, unknown>>;
    expect(details).toHaveLength(2);
    expect(details[0].original_queue_id).toBe(101);
    expect(details[1].original_queue_id).toBe(102);
    expect(details[1].quantity).toBe(2);
  });

  it('Codex R13 PR 3118 (P1): details without entry identity (visit-only) still dedup by service', () => {
    // Отказ штампа visit-only деталей (R12) сохранён: без идентичности
    // записи дедупликация остаётся по услуге — прежнее поведение.
    const result = aggregatePatientsForAllDepartments([
      makeAppointment({
        id: 1,
        service_details: [{ service_id: 10, service_code: 'K01', service_name: 'Консультация' }],
      }),
      makeAppointment({
        id: 2,
        service_details: [{ service_id: 10, service_code: 'K01', service_name: 'Консультация' }],
      }),
    ]);

    expect(result).toHaveLength(1);
    expect(result[0].service_details).toHaveLength(1);
  });

  it('preserves patient gender for all-departments edit mode identity', () => {
    const result = aggregatePatientsForAllDepartments([
      makeAppointment({
        id: 1,
        patient_id: 13,
        patient_gender: 'F',
        gender: 'F',
        sex: 'F',
        service_details: [{ service_id: 10, service_code: 'K01', service_name: 'Cardio consult' }],
      }),
      makeAppointment({
        id: 2,
        patient_id: 13,
        patient_gender: null,
        gender: null,
        sex: null,
        service_details: [{ service_id: 20, service_code: 'L01', service_name: 'Blood test' }],
      }),
    ]);

    expect(result).toHaveLength(1);
    expect(result[0].patient_gender).toBe('F');
    expect(result[0].gender).toBe('F');
    expect(result[0].sex).toBe('F');
  });

  it('does not merge distinct backend patients with the same displayed name', () => {
    const result = aggregatePatientsForAllDepartments([
      makeAppointment({
        id: 1,
        patient_id: 101,
        patient_fio: 'Same Display Name',
        patient_phone: '+998901111111',
        canonical_record_id: 301,
        record_kind: 'visit',
        visit_id: 301,
        appointment_id: null,
        services: ['Cardio consult'],
        service_details: [{ service_id: 10, service_code: 'K01', service_name: 'Cardio consult' }],
      }),
      makeAppointment({
        id: 2,
        patient_id: 202,
        patient_fio: 'Same Display Name',
        patient_phone: '+998902222222',
        canonical_record_id: 402,
        record_kind: 'online_queue',
        record_type: 'online_queue',
        visit_id: null,
        appointment_id: null,
        queue_entry_id: 402,
        services: ['Blood test'],
        service_details: [{ service_id: 20, service_code: 'L01', service_name: 'Blood test' }],
      }),
    ]);

    expect(result).toHaveLength(2);
    expect(result.map((row) => row.patient_id)).toEqual([101, 202]);
    expect(result[0].grouped_record_refs).toEqual([{ record_kind: 'visit', record_id: 301 }]);
    expect(result[1].grouped_record_refs).toEqual([{ record_kind: 'online_queue', record_id: 402 }]);
    // Codex R12 PR 3118: деталь записи очереди несёт entry id СВОЕЙ записи;
    // visit-деталь (без явного entry id у строки) остаётся без штампа.
    expect(result[0].service_details).toEqual([
      { service_id: 10, service_code: 'K01', service_name: 'Cardio consult' },
    ]);
    expect(result[1].service_details).toEqual([
      { service_id: 20, service_code: 'L01', service_name: 'Blood test', original_queue_id: 402 },
    ]);
  });
});

describe('sortRegistrarRowsForPresentation', () => {
  it('orders by backend-provided queue_time without mutating row facts', () => {
    const rows = [
      makeAppointment({
        id: 2,
        queue_time: '2026-04-15T09:40:00+05:00',
        status: 'waiting',
        queue_numbers: [{ id: 20, number: 2, status: 'waiting' }],
        available_actions: ['cancel'],
        can_cancel: true,
      }),
      makeAppointment({
        id: 1,
        queue_time: '2026-04-15T09:30:00+05:00',
        status: 'queued',
        queue_numbers: [{ id: 10, number: 1, status: 'queued' }],
        available_actions: ['start_visit'],
        can_start_visit: true,
      }),
    ];
    const originalRows = JSON.parse(JSON.stringify(rows));

    const sorted = sortRegistrarRowsForPresentation(rows);

    expect(sorted.map((row) => row.id)).toEqual([1, 2]);
    expect(rows).toEqual(originalRows);
    expect(sorted[0]).toMatchObject({
      id: 1,
      status: 'queued',
      queue_numbers: [{ id: 10, number: 1, status: 'queued' }],
      available_actions: ['start_visit'],
      can_start_visit: true,
    });
    expect(sorted[1]).toMatchObject({
      id: 2,
      status: 'waiting',
      queue_numbers: [{ id: 20, number: 2, status: 'waiting' }],
      available_actions: ['cancel'],
      can_cancel: true,
    });
  });

  it('falls back to backend created_at when queue_time is missing', () => {
    const sorted = sortRegistrarRowsForPresentation([
      makeAppointment({ id: 3, queue_time: '', created_at: '2026-04-15T09:45:00+05:00' }),
      makeAppointment({ id: 4, queue_time: '', created_at: '2026-04-15T09:15:00+05:00' }),
    ]);

    expect(sorted.map((row) => row.id)).toEqual([4, 3]);
  });

  it('uses id only as a presentation tie-breaker', () => {
    const sorted = sortRegistrarRowsForPresentation([
      makeAppointment({ id: 9, queue_time: '2026-04-15T09:30:00+05:00' }),
      makeAppointment({ id: 7, queue_time: '2026-04-15T09:30:00+05:00' }),
    ]);

    expect(sorted.map((row) => row.id)).toEqual([7, 9]);
  });
});

describe('adaptTimeFields (PR-11)', () => {
  it('passes through all 6 time fields from a flat entry', () => {
    const entry = {
      id: 1,
      created_at: '2026-07-11T09:25:00+00:00',
      queue_time: '2026-07-11T14:30:00+05:00',
      updated_at: '2026-07-11T14:35:00+05:00',
      last_changed_at: '2026-07-11T14:35:00+05:00',
      display_time_kind: 'queue_time',
      timezone: 'Asia/Tashkent',
    };

    const result = adaptTimeFields(entry, { timezone: 'Asia/Tashkent' });

    expect(result.created_at).toBe('2026-07-11T09:25:00+00:00');
    expect(result.queue_time).toBe('2026-07-11T14:30:00+05:00');
    expect(result.updated_at).toBe('2026-07-11T14:35:00+05:00');
    expect(result.last_changed_at).toBe('2026-07-11T14:35:00+05:00');
    expect(result.display_time_kind).toBe('queue_time');
    expect(result.timezone).toBe('Asia/Tashkent');
  });

  it('falls back queue_time to created_at when queue_time is missing', () => {
    const entry = {
      id: 2,
      created_at: '2026-07-11T09:25:00+00:00',
    };

    const result = adaptTimeFields(entry, {});

    expect(result.queue_time).toBe('2026-07-11T09:25:00+00:00');
    expect(result.display_time_kind).toBe('created_at');
  });

  it('uses data.timezone fallback when entry.timezone is missing', () => {
    const entry = { id: 3, created_at: '2026-07-11T09:25:00+00:00' };

    const result = adaptTimeFields(entry, { timezone: 'Asia/Tashkent' });

    expect(result.timezone).toBe('Asia/Tashkent');
  });

  it('falls back to Asia/Tashkent when no timezone is provided anywhere', () => {
    const entry = { id: 4, created_at: '2026-07-11T09:25:00+00:00' };

    const result = adaptTimeFields(entry, {});

    expect(result.timezone).toBe('Asia/Tashkent');
  });

  it('handles entry with nested data wrapper', () => {
    const entry = {
      id: 5,
      data: {
        created_at: '2026-07-11T09:25:00+00:00',
        queue_time: '2026-07-11T14:30:00+05:00',
        updated_at: '2026-07-11T14:35:00+05:00',
      },
    };

    const result = adaptTimeFields(entry, { timezone: 'Asia/Tashkent' });

    expect(result.created_at).toBe('2026-07-11T09:25:00+00:00');
    expect(result.queue_time).toBe('2026-07-11T14:30:00+05:00');
    expect(result.updated_at).toBe('2026-07-11T14:35:00+05:00');
  });

  it('falls back updated_at to last_changed_at and vice versa', () => {
    const entry = {
      id: 6,
      created_at: '2026-07-11T09:25:00+00:00',
      last_changed_at: '2026-07-11T14:35:00+05:00',
    };

    const result = adaptTimeFields(entry, {});

    expect(result.updated_at).toBe('2026-07-11T14:35:00+05:00');
    expect(result.last_changed_at).toBe('2026-07-11T14:35:00+05:00');
  });
});

describe('Codex R12 PR 3118 (P1): per-detail queue entry identity through aggregation', () => {
  it('stamps each service_detail with its own source entry id, not the first top-level one', () => {
    const result = aggregatePatientsForAllDepartments([
      makeAppointment({
        id: 1,
        queue_entry_id: 501,
        service_details: [{ id: 3, code: 'S01', name: 'Услуга A', quantity: 1 }],
      }),
      makeAppointment({
        id: 2,
        queue_entry_id: 502,
        service_details: [{ id: 4, code: 'S02', name: 'Услуга B', quantity: 1 }],
      }),
    ]);

    expect(result).toHaveLength(1);
    const details = result[0].service_details as Array<Record<string, unknown>>;
    expect(details).toHaveLength(2);
    // Раньше обе детали оставались без id и резолвер вешал ПЕРВЫЙ (501)
    // на обе — правка второй услуги шла в чужую запись.
    expect(details[0].original_queue_id).toBe(501);
    expect(details[1].original_queue_id).toBe(502);
  });

  it('explicit per-detail ids win; visit-row details without explicit entry id stay unstamped', () => {
    const result = aggregatePatientsForAllDepartments([
      makeAppointment({
        id: 1,
        queue_entry_id: 501,
        service_details: [{ id: 3, code: 'S01', name: 'Услуга A', quantity: 1, queue_entry_id: 9001 }],
      }),
      makeAppointment({
        id: 2,
        record_type: 'visit',
        service_details: [{ id: 4, code: 'S02', name: 'Услуга B', quantity: 1 }],
      }),
    ]);

    const details = result[0].service_details as Array<Record<string, unknown>>;
    expect(details[0].queue_entry_id).toBe(9001); // явный id не перезаписывается
    expect(details[0].original_queue_id).toBeUndefined();
    expect(details[1].original_queue_id).toBeUndefined(); // visit-строка — отказ сохранён
  });

  it('end-to-end: normalized cart item of the second entry carries ITS entry id', async () => {
    const { normalizeServicesFromInitialData } = await import('../serviceCodeResolver');
    const catalog = [
      { id: 3, service_code: 'S01', name: 'Услуга A' },
      { id: 4, service_code: 'S02', name: 'Услуга B' },
    ];
    const [aggregated] = aggregatePatientsForAllDepartments([
      makeAppointment({
        id: 1,
        queue_entry_id: 501,
        service_details: [{ id: 3, code: 'S01', name: 'Услуга A', quantity: 1 }],
      }),
      makeAppointment({
        id: 2,
        queue_entry_id: 502,
        service_details: [{ id: 4, code: 'S02', name: 'Услуга B', quantity: 1 }],
      }),
    ]);

    const items = normalizeServicesFromInitialData(aggregated as Record<string, unknown>, catalog);
    expect(items.find((i) => i.service_id === 3)?.original_queue_id).toBe(501);
    expect(items.find((i) => i.service_id === 4)?.original_queue_id).toBe(502);
  });
});

// REGAGG-FE-001/002 (owner group100, 2026-11-16): unverified identity collision
// and truthful mixed per-record status in «Все отделения» aggregation.
describe('REGAGG group100 — registrar aggregation integrity', () => {
  const makeUnknownEntry = (overrides: Record<string, unknown> = {}) => ({
    ...makeAppointment({
      id: overrides.id,
      record_type: overrides.record_type ?? 'online_queue',
      canonical_record_id: overrides.canonical_record_id,
      queue_entry_id: overrides.queue_entry_id ?? overrides.id,
      patient_fio: overrides.patient_fio ?? 'Неизвестный пациент',
      patient_phone: overrides.patient_phone ?? 'Не указан',
      patient_birth_year: overrides.patient_birth_year ?? null,
    }),
    // makeAppointment coalesces null ?? 10, so explicit re-stamp after spread:
    patient_id: null,
    status: overrides.status ?? 'waiting',
    queue_time: overrides.queue_time ?? '2026-04-15T09:45:00+05:00',
  });

  it('REGAGG-FE-001: two distinct unknown-identity entries stay separate cards', () => {
    const result = aggregatePatientsForAllDepartments([
      makeUnknownEntry({ id: 101, canonical_record_id: 101 }),
      makeUnknownEntry({ id: 202, canonical_record_id: 202 }),
    ]);

    expect(result).toHaveLength(2);
    expect(result.map((row) => row.grouped_record_refs)).toEqual([
      [{ record_kind: 'online_queue', record_id: 101 }],
      [{ record_kind: 'online_queue', record_id: 202 }],
    ]);
  });

  it('REGAGG-FE-001: same real-looking FIO/shared phone without patient_id does not infer a link', () => {
    const result = aggregatePatientsForAllDepartments([
      makeUnknownEntry({ id: 11, patient_fio: 'Каримов Алишер', patient_phone: '+998901234567', canonical_record_id: 11 }),
      makeUnknownEntry({ id: 22, patient_fio: 'Каримов Алишер', patient_phone: '+998901234567', canonical_record_id: 22 }),
    ]);

    expect(result).toHaveLength(2);
    expect(result.map((row) => row.patient_id)).toEqual([null, null]);
  });

  it('REGAGG-FE-001: same verified patient_id across services still aggregates into one card', () => {
    const result = aggregatePatientsForAllDepartments([
      makeAppointment({ id: 1, patient_id: 77, canonical_record_id: 301, record_type: 'visit', visit_id: 301, appointment_id: null }),
      makeAppointment({ id: 2, patient_id: 77, canonical_record_id: 402, record_type: 'online_queue', visit_id: null, appointment_id: null, queue_entry_id: 402 }),
    ]);

    expect(result).toHaveLength(1);
    expect(result[0].patient_id).toBe(77);
    expect(result[0].grouped_record_refs).toEqual([
      { record_kind: 'visit', record_id: 301 },
      { record_kind: 'online_queue', record_id: 402 },
    ]);
  });

  it('REGAGG-FE-002: mixed done/waiting statuses surface as mixed regardless of input order', () => {
    const first = aggregatePatientsForAllDepartments([
      makeAppointment({ id: 1, patient_id: 77, canonical_record_id: 301, record_type: 'visit', visit_id: 301, appointment_id: null, status: 'done' }),
      makeAppointment({ id: 2, patient_id: 77, canonical_record_id: 402, record_type: 'online_queue', visit_id: null, appointment_id: null, queue_entry_id: 402, status: 'waiting' }),
    ]);
    const second = aggregatePatientsForAllDepartments([
      makeAppointment({ id: 2, patient_id: 77, canonical_record_id: 402, record_type: 'online_queue', visit_id: null, appointment_id: null, queue_entry_id: 402, status: 'waiting' }),
      makeAppointment({ id: 1, patient_id: 77, canonical_record_id: 301, record_type: 'visit', visit_id: 301, appointment_id: null, status: 'done' }),
    ]);

    for (const result of [first, second]) {
      expect(result).toHaveLength(1);
      expect(result[0].status).toBe('mixed');
      expect(new Set(result[0].grouped_record_statuses as string[])).toEqual(new Set(['done', 'waiting']));
    }
  });

  it('REGAGG-FE-002: uniform status group keeps its canonical status', () => {
    const result = aggregatePatientsForAllDepartments([
      makeAppointment({ id: 1, patient_id: 77, canonical_record_id: 301, record_type: 'visit', visit_id: 301, appointment_id: null, status: 'waiting' }),
      makeAppointment({ id: 2, patient_id: 77, canonical_record_id: 402, record_type: 'online_queue', visit_id: null, appointment_id: null, queue_entry_id: 402, status: 'waiting' }),
    ]);

    expect(result).toHaveLength(1);
    expect(result[0].status).toBe('waiting');
    expect(result[0].grouped_record_statuses).toEqual(['waiting', 'waiting']);
  });

  it('REGAGG-FE-002: no_show plus waiting is mixed, not silently completed', () => {
    const result = aggregatePatientsForAllDepartments([
      makeAppointment({ id: 1, patient_id: 77, canonical_record_id: 301, record_type: 'visit', visit_id: 301, appointment_id: null, status: 'no_show' }),
      makeAppointment({ id: 2, patient_id: 77, canonical_record_id: 402, record_type: 'online_queue', visit_id: null, appointment_id: null, queue_entry_id: 402, status: 'waiting' }),
    ]);

    expect(result).toHaveLength(1);
    expect(result[0].status).toBe('mixed');
  });

  it('REGAGG-FE-002: grouped_records carry per-record status breakdown', () => {
    const result = aggregatePatientsForAllDepartments([
      makeAppointment({ id: 1, patient_id: 77, canonical_record_id: 301, record_type: 'visit', visit_id: 301, appointment_id: null, status: 'done' }),
      makeAppointment({ id: 2, patient_id: 77, canonical_record_id: 402, record_type: 'online_queue', visit_id: null, appointment_id: null, queue_entry_id: 402, status: 'waiting' }),
    ]);

    const records = result[0].grouped_records as Array<Record<string, unknown>>;
    expect(records.map((r) => r.status)).toEqual(['done', 'waiting']);
  });

  it('REG-UI: grouped rows preserve queue, owner, cabinet, service and time facts for disclosure', () => {
    const [patient] = aggregatePatientsForAllDepartments([
      makeAppointment({
        id: 1,
        queue_number: 4,
        queue_name: 'Кардиолог Б',
        queue_tag: 'cardiology',
        queue_cabinet: '202',
        queue_owner_kind: 'doctor',
        queue_owner_id: 20,
        queue_doctor_name: 'Кардиолог Б',
        queue_time: '2026-04-15T09:45:00+05:00',
        services: [{ name: 'ЭКГ' }],
        appointment_time: '10:00',
      }),
      makeAppointment({ id: 2, queue_number: 5, queue_tag: 'lab' }),
    ]);

    const records = patient.grouped_records as Array<Record<string, unknown>>;
    expect(records[0]).toMatchObject({
      queue_number: 4,
      queue_name: 'Кардиолог Б',
      queue_cabinet: '202',
      queue_owner_kind: 'doctor',
      queue_owner_id: 20,
      doctor_name: 'Кардиолог Б',
      appointment_time: '10:00',
      services: [{ name: 'ЭКГ' }],
    });
    expect(records[1]).toMatchObject({ queue_number: 5, queue_tag: 'lab' });
  });
});

describe('registrar balance scope', () => {
  it('counts a shared visit once and keeps clinic days separate', () => {
    const row = { ...makeAppointment(), patient_id: 90, balance_visit_id: 10,
      total_amount: '500.15', paid_amount: '100.10', remaining_amount: '400.05',
      currency: 'UZS', payment_status: 'partial', record_date: '2026-12-12' };
    const patients = aggregatePatientsForAllDepartments([row, { ...row, id: 2 },
      { ...row, id: 3, record_date: '2026-12-13' }]);
    expect(patients).toHaveLength(2);
    expect(patients[0]).toMatchObject({ remaining_amount: 400.05, paid_amount: 100.10 });
    const unknown = aggregatePatientsForAllDepartments([row, { ...row, id: 4, remaining_amount: null }]);
    expect(unknown[0].remaining_amount).toBeNull();
  });
});
