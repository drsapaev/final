/**
 * PR-UI-13-1 unit contract: registrarQueueAdapter — the pure SSOT
 * field-adaptation layer (backend queue entry → worklist row).
 *
 * These tests pin the passthrough/normalization rules that previously lived
 * inline in RegistrarPanel.loadAppointments (asserted only indirectly via
 * RegistrarPanel.contract.test.tsx source pins). Behavior contract:
 * - one backend entry = one row (no dedup/aggregation — backend owns facts)
 * - entries without an ID are skipped
 * - display fields: fullEntry.* ?? entry.* ?? defaults
 * - nullable backend patient_gender wins; older gender aliases remain compatible
 */
import { describe, expect, it } from 'vitest';

import { adaptQueueEntry } from '../registrarQueueAdapter';
import { hasBackendAction, hasBackendPatientGenderContract } from '../registrarHelpers';

const FALLBACK = 'Неизвестный пациент';

const baseQueue = { queue_tag: 'cardio', specialty: 'cardio', specialist_name: 'Кардиология' };
const baseData = { date: '2026-08-29', timezone: 'Asia/Tashkent' };

describe('adaptQueueEntry (PR-UI-13-1)', () => {
  it('passes per-entry queue ownership through without using specialty bucket ownership', () => {
    const row = adaptQueueEntry(
      { data: { id: 33, queue_owner_kind: 'doctor', queue_owner_id: 7, daily_queue_id: 91 } },
      { ...baseQueue, specialist_id: 8, doctor_id: 8 },
      baseData,
      '2026-08-29',
      FALLBACK,
    );
    expect(row).toMatchObject({ queue_owner_kind: 'doctor', queue_owner_id: 7, daily_queue_id: 91 });
    const legacy = adaptQueueEntry({ id: 34 }, { ...baseQueue, specialist_id: 8 }, baseData, '2026-08-29', FALLBACK);
    expect(legacy).toMatchObject({ queue_owner_kind: null, queue_owner_id: null, daily_queue_id: null });
  });

  it('REG-FE-063 (#3803): queue_numbers element carries the ticket identity (entry id + owning daily queue)', () => {
    const onlineRow = adaptQueueEntry(
      {
        data: {
          id: 33,
          record_kind: 'online_queue',
          queue_position: 7,
          number: 7,
          queue_tag: 'cardio',
          daily_queue_id: 91,
        },
      },
      baseQueue,
      baseData,
      '2026-08-29',
      FALLBACK,
    ) as Record<string, unknown>;
    // An online_queue row IS the queue entry: its id is the entry id.
    expect(onlineRow.queue_entry_id).toBe(33);
    expect(onlineRow.queue_numbers).toMatchObject([
      { queue_entry_id: 33, daily_queue_id: 91, number: 7, queue_tag: 'cardio' },
    ]);

    const appointmentRow = adaptQueueEntry(
      {
        data: {
          id: 50,
          record_kind: 'appointment',
          number: 4,
          queue_tag: 'cardio',
          daily_queue_id: 92,
        },
      },
      baseQueue,
      baseData,
      '2026-08-29',
      FALLBACK,
    ) as Record<string, unknown>;
    // An appointment row is NOT a queue entry: no fabricated identity —
    // only the real per-row owner daily queue is carried.
    expect(appointmentRow.queue_entry_id).toBeNull();
    expect(appointmentRow.queue_numbers).toMatchObject([
      { queue_entry_id: null, daily_queue_id: 92, number: 4, queue_tag: 'cardio' },
    ]);
  });
  it('skips entries without an id (null result)', () => {
    expect(adaptQueueEntry({ patient_fio: 'X' }, baseQueue, baseData, '2026-08-29', FALLBACK)).toBeNull();
    expect(adaptQueueEntry({ data: { patient_fio: 'Y' } }, baseQueue, baseData, '2026-08-29', FALLBACK)).toBeNull();
  });

  it('unwraps entry.data payload when present', () => {
    const row = adaptQueueEntry(
      { data: { id: 7, patient_fio: 'Тестов Тест', canonical_status: 'waiting' } },
      baseQueue,
      baseData,
      '2026-08-29',
      FALLBACK,
    ) as Record<string, unknown>;
    expect(row.id).toBe(7);
    expect(row.patient_fio).toBe('Тестов Тест');
    expect(row.status).toBe('waiting');
  });

  it('Codex R9 PR 3118: record_date проходит через адаптер (день записи, не created_at)', () => {
    const row = adaptQueueEntry(
      {
        id: 12,
        patient_fio: 'Будущая Запись',
        record_date: '2026-09-20',
        // queue_time отсутствует: adaptTimeFields подставил бы created_at
        created_at: '2026-09-01T08:00:00',
      },
      baseQueue,
      baseData,
      '2026-09-20',
      FALLBACK,
    ) as Record<string, unknown>;
    expect(row.record_date).toBe('2026-09-20');
  });

  it('Codex R9 PR 3118: record_date читается и из вложенного entry.data', () => {
    const row = adaptQueueEntry(
      { data: { id: 13, patient_fio: 'X', record_date: '2026-09-25' } },
      baseQueue,
      baseData,
      '2026-09-25',
      FALLBACK,
    ) as Record<string, unknown>;
    expect(row.record_date).toBe('2026-09-25');
  });

  it('patient display fields use fullEntry → entry fallback chain, then localized fallback label', () => {
    const row = adaptQueueEntry(
      {
        id: 1,
        patient_name: 'Запасной Имя',
        patient_fio: 'Основной Фио',
        birth_year: 1990,
        phone: '+998901234567',
        address: 'ул. Тестовая 1',
      },
      baseQueue,
      baseData,
      '2026-08-29',
      FALLBACK,
    ) as Record<string, unknown>;
    // fullEntry == entry here; fio wins over name
    expect(row.patient_fio).toBe('Основной Фио');
    expect(row.patient_birth_year).toBe(1990);
    expect(row.patient_phone).toBe('+998901234567');
    expect(row.address).toBe('ул. Тестовая 1');
  });

  it('entry-level fallbacks apply when fullEntry lacks display fields', () => {
    const row = adaptQueueEntry(
      { data: { id: 2 }, patient_fio: 'Внешний Фио', patient_phone: '+99890', birth_year: 1985 },
      baseQueue,
      baseData,
      '2026-08-29',
      FALLBACK,
    ) as Record<string, unknown>;
    expect(row.patient_fio).toBe('Внешний Фио');
    expect(row.patient_phone).toBe('+99890');
    expect(row.patient_birth_year).toBe(1985);
  });

  it('falls back to the localized unknown-patient label when no name fields exist', () => {
    const row = adaptQueueEntry({ id: 3 }, baseQueue, baseData, '2026-08-29', FALLBACK) as Record<string, unknown>;
    expect(row.patient_fio).toBe(FALLBACK);
    expect(row.patient_phone).toBe('');
    expect(row.patient_birth_year).toBeNull();
  });

  it('gender triple (patient_gender/gender/sex) resolved via normalizePatientGender precedence (patient_gender > patient_sex > gender > sex), passed through verbatim', () => {
    // normalizePatientGender is a passthrough resolver (NOT a translator):
    // values are forwarded exactly as the backend provides them.
    const a = adaptQueueEntry({ id: 4, gender: 'М' }, baseQueue, baseData, '2026-08-29', FALLBACK) as Record<string, unknown>;
    expect(a.patient_gender).toBe('М');
    expect(a.gender).toBe('М');
    expect(a.sex).toBe('М');

    const b = adaptQueueEntry({ id: 4, patient_gender: 'male', sex: 'female' }, baseQueue, baseData, '2026-08-29', FALLBACK) as Record<string, unknown>;
    expect(b.patient_gender).toBe('male');
    expect(b.gender).toBe('male');
    expect(b.sex).toBe('male');

    const c = adaptQueueEntry({ id: 4, sex: 'female' }, baseQueue, baseData, '2026-08-29', FALLBACK) as Record<string, unknown>;
    expect(c.patient_gender).toBe('female');

    const d = adaptQueueEntry({ id: 4 }, baseQueue, baseData, '2026-08-29', FALLBACK) as Record<string, unknown>;
    expect(d.patient_gender).toBeNull();
  });

  it('treats explicit nullable backend gender as complete, with nested canonical value first', () => {
    const row = adaptQueueEntry(
      { patient_gender: 'outer', gender: 'legacy', data: { id: 5, patient_gender: null, sex: 'legacy nested' } },
      baseQueue,
      baseData,
      '2026-08-29',
      FALLBACK,
    ) as Record<string, unknown>;
    expect(row.patient_gender).toBeNull();
    expect(row.gender).toBeNull();
    expect(row.sex).toBeNull();
    expect(row.__patient_gender_contract_present).toBe(true);
    expect(hasBackendPatientGenderContract(row)).toBe(true);

    const valued = adaptQueueEntry(
      { patient_gender: 'outer', data: { id: 6, patient_gender: 'nested' } },
      baseQueue,
      baseData,
      '2026-08-29',
      FALLBACK,
    ) as Record<string, unknown>;
    expect(valued.patient_gender).toBe('nested');
    expect(hasBackendPatientGenderContract(valued)).toBe(true);
  });

  it('uses an outer canonical nullable field before nested legacy aliases', () => {
    const row = adaptQueueEntry(
      { patient_gender: null, data: { id: 7, sex: 'legacy nested' } },
      baseQueue,
      baseData,
      '2026-08-29',
      FALLBACK,
    ) as Record<string, unknown>;
    expect(row.patient_gender).toBeNull();
    expect(row.__patient_gender_contract_present).toBe(true);
    expect(hasBackendPatientGenderContract(row)).toBe(true);
  });

  it('keeps legacy alias fallback without inventing a nullable backend contract', () => {
    const aliased = adaptQueueEntry(
      { gender: 'outer legacy', data: { id: 8, sex: 'nested legacy' } },
      baseQueue,
      baseData,
      '2026-08-29',
      FALLBACK,
    ) as Record<string, unknown>;
    expect(aliased.patient_gender).toBe('nested legacy');
    expect(aliased.__patient_gender_contract_present).toBe(false);
    expect(hasBackendPatientGenderContract(aliased)).toBe(true);

    const absent = adaptQueueEntry({ id: 9 }, baseQueue, baseData, '2026-08-29', FALLBACK) as Record<string, unknown>;
    expect(absent.patient_gender).toBeNull();
    expect(absent.__patient_gender_contract_present).toBe(false);
    expect(hasBackendPatientGenderContract(absent)).toBe(false);
    expect(hasBackendPatientGenderContract({ patient_gender: null })).toBe(true);
  });

  it('canonical_status precedence: canonical_status > queue_status > status', () => {
    const a = adaptQueueEntry({ id: 5, canonical_status: 'waiting', queue_status: 'called', status: 'done' }, baseQueue, baseData, '2026-08-29', FALLBACK) as Record<string, unknown>;
    expect(a.status).toBe('waiting');
    const b = adaptQueueEntry({ id: 6, queue_status: 'called', status: 'done' }, baseQueue, baseData, '2026-08-29', FALLBACK) as Record<string, unknown>;
    expect(b.status).toBe('called');
    const c = adaptQueueEntry({ id: 7, status: 'done' }, baseQueue, baseData, '2026-08-29', FALLBACK) as Record<string, unknown>;
    expect(c.status).toBe('done');
  });

  it('identity passthrough: canonical_record_id / visit_id / appointment_id / queue_entry_id with entry-level fallback', () => {
    const row = adaptQueueEntry(
      { data: { id: 10, visit_id: 111, appointment_id: 222, queue_entry_id: 333 }, canonical_record_id: 999 },
      baseQueue,
      baseData,
      '2026-08-29',
      FALLBACK,
    ) as Record<string, unknown>;
    expect(row.canonical_record_id).toBe(999);
    expect(row.visit_id).toBe(111);
    expect(row.appointment_id).toBe(222);
    expect(row.queue_entry_id).toBe(333);
    expect(row.record_kind).toBeNull();
    expect(row.source_kind).toBeNull();
  });

  it('defaults service data without filling in absent cancellation and rescheduling permissions', () => {
    const row = adaptQueueEntry({ id: 11 }, baseQueue, baseData, '2026-08-29', FALLBACK) as Record<string, unknown>;
    expect(row.services).toEqual([]);
    expect(row.service_codes).toEqual([]);
    expect(row.service_details).toEqual([]);
    expect(row.available_actions).toBeUndefined();
    expect(row.can_mark_paid).toBe(false);
    expect(row.blocks_group_payment).toBe(false);
    expect(row.can_start_visit).toBe(false);
    expect(row.can_cancel).toBeUndefined();
    expect(row.can_reschedule).toBeUndefined();
    expect(row.can_print_ticket).toBe(false);
    expect(row.can_complete).toBe(false);
    expect(row.cost).toBe(0);
    expect(row.source).toBe('desk');
    expect(row.payment_status).toBeNull();
  });

  it('keeps an explicit empty action list authoritative over legacy flags', () => {
    const entry = { id: 12, can_cancel: true, can_reschedule: true };
    const legacy = adaptQueueEntry(entry, baseQueue, baseData, '2026-08-29', FALLBACK);
    const denied = adaptQueueEntry(
      { ...entry, available_actions: [] }, baseQueue, baseData, '2026-08-29', FALLBACK,
    );

    expect(legacy?.available_actions).toBeUndefined();
    expect(denied?.available_actions).toEqual([]);
    expect(hasBackendAction(legacy, 'cancel')).toBe(true);
    expect(hasBackendAction(legacy, 'reschedule')).toBe(true);
    expect(hasBackendAction(denied, 'cancel')).toBe(false);
    expect(hasBackendAction(denied, 'reschedule')).toBe(false);
  });

  it('available_actions and can_* flags pass through from backend', () => {
    const row = adaptQueueEntry(
      { id: 12, available_actions: ['mark_paid', 'start_visit'], can_mark_paid: 1, can_cancel: true },
      baseQueue,
      baseData,
      '2026-08-29',
      FALLBACK,
    ) as Record<string, unknown>;
    expect(row.available_actions).toEqual(['mark_paid', 'start_visit']);
    expect(row.can_mark_paid).toBe(true);
    expect(row.can_cancel).toBe(true);
    expect(row.can_start_visit).toBe(false);
  });

  it('preserves the explicit backend group payment decision', () => {
    const row = adaptQueueEntry(
      { data: { id: 13, blocks_group_payment: true, payment_status: 'pending' } },
      baseQueue,
      baseData,
      '2026-08-29',
      FALLBACK,
    );
    expect(row).toMatchObject({ blocks_group_payment: true, payment_status: 'pending' });
  });

  it('queue info block is shaped from entry + queue (number, tag, name, timezone fallback)', () => {
    const row = adaptQueueEntry(
      { id: 13, queue_position: 5, number: 5 },
      { queue_tag: 'lab', specialist_name: 'Лаборатория' },
      { date: '2026-08-29' }, // no timezone → fallback
      '2026-08-29',
      FALLBACK,
    ) as Record<string, unknown>;
    expect(row.queue_number).toBe(5);
    expect(row.queue_tag).toBe('lab');
    expect(row.queue_name).toBe('Лаборатория');
    expect(row.specialty).toBe('lab');
    expect(row.department).toBe('lab');
    expect(row.queue_numbers).toEqual([
      expect.objectContaining({
        number: 5,
        queue_tag: 'lab',
        queue_name: 'Лаборатория',
        specialty: 'lab',
        timezone: 'Asia/Tashkent',
      }),
    ]);
  });

  it('queue tag/name fall back to queue object fields then queue specialty', () => {
    const row = adaptQueueEntry(
      { id: 14 },
      { specialty: 'derma' },
      baseData,
      '2026-08-29',
      FALLBACK,
    ) as Record<string, unknown>;
    expect(row.queue_tag).toBe('derma');
    expect(row.queue_name).toBe('derma');
  });

  it('queue_number falls back to entry.number when queue_position missing', () => {
    const row = adaptQueueEntry({ id: 15, number: 42 }, baseQueue, baseData, '2026-08-29', FALLBACK) as Record<string, unknown>;
    expect(row.queue_number).toBe(42);
  });

  it('does not synthesize a ticket from queue position or the zero sentinel', () => {
    const positionOnly = adaptQueueEntry(
      { id: 18, queue_position: 2 },
      baseQueue,
      baseData,
      '2026-08-29',
      FALLBACK,
    ) as Record<string, unknown>;
    expect(positionOnly.queue_number).toBeNull();
    expect(positionOnly.queue_numbers).toEqual([
      expect.objectContaining({ number: null, queue_tag: 'cardio' }),
    ]);

    const zeroNumber = adaptQueueEntry(
      { id: 19, queue_position: 3, number: 0 },
      baseQueue,
      baseData,
      '2026-08-29',
      FALLBACK,
    ) as Record<string, unknown>;
    expect(zeroNumber.queue_number).toBeNull();

  });

  it('REG-FE-022: explicit null number stays unassigned', () => {
    // The backend today read model (issue 3822) now returns null number and
    // queue_position for rows without a proven queue allocation. No
    // placeholder integer is added in the adapter.
    const row = adaptQueueEntry(
      { id: 17, queue_position: null, number: null },
      baseQueue,
      baseData,
      '2026-08-29',
      FALLBACK,
    ) as Record<string, unknown>;
    expect(row.queue_number).toBeNull();
    expect(row.queue_numbers).toEqual([
      expect.objectContaining({ number: null, queue_tag: 'cardio' }),
    ]);
  });

  it('date fields fall back to data.date then dateParam', () => {
    const rowA = adaptQueueEntry({ id: 16 }, baseQueue, { date: '2026-08-29' }, '2026-08-30', FALLBACK) as Record<string, unknown>;
    expect(rowA.date).toBe('2026-08-29');
    expect(rowA.appointment_date).toBe('2026-08-29');
    const rowB = adaptQueueEntry({ id: 17 }, baseQueue, {}, '2026-08-30', FALLBACK) as Record<string, unknown>;
    expect(rowB.date).toBe('2026-08-30');
    expect(rowB.appointment_date).toBe('2026-08-30');
  });

  it('session_id and latest_lab_report pass through as opaque values', () => {
    const row = adaptQueueEntry(
      { id: 18, session_id: 'opaque-session-string', latest_lab_report: { status: 'ready' } },
      baseQueue,
      baseData,
      '2026-08-29',
      FALLBACK,
    ) as Record<string, unknown>;
    expect(row.session_id).toBe('opaque-session-string');
    expect(row.latest_lab_report).toEqual({ status: 'ready' });
  });

  it('preserves the backend timestamp contract in the row and nested queue entry', () => {
    const a = adaptQueueEntry({ id: 19, queue_time: '08:00' }, baseQueue, baseData, '2026-08-29', FALLBACK) as Record<string, unknown>;
    expect(a.queue_time).toBe('08:00');
    const b = adaptQueueEntry({ data: { id: 20, queue_time: '09:30' } }, baseQueue, baseData, '2026-08-29', FALLBACK) as Record<string, unknown>;
    expect(b.queue_time).toBe('09:30');
    const c = adaptQueueEntry({ data: { id: 21, created_at: '2026-08-29T07:15:00' } }, baseQueue, baseData, '2026-08-29', FALLBACK) as Record<string, unknown>;
    expect(c.queue_time).toBe('2026-08-29T07:15:00');
    expect(c.display_time_kind).toBe('created_at');
    expect(c.queue_numbers).toEqual([
      expect.objectContaining({
        created_at: '2026-08-29T07:15:00',
        queue_time: '2026-08-29T07:15:00',
        display_time_kind: 'created_at',
        timezone: 'Asia/Tashkent',
      }),
    ]);
  });
});

it('carries per-ticket cabinet without borrowing the specialty bucket cabinet', () => {
  const queue = { ...baseQueue, cabinet: '999' };
  const row = adaptQueueEntry({ id: 17, number: 1, queue_cabinet: '205' }, queue, baseData, '2026-08-29', FALLBACK);
  expect(row).toMatchObject({ queue_number: 1, queue_cabinet: '205', queue_numbers: [{ number: 1, queue_cabinet: '205' }] });
  const unresolved = adaptQueueEntry({ id: 18, number: 1 }, queue, baseData, '2026-08-29', FALLBACK);
  expect(unresolved?.queue_cabinet).toBeNull();
});

it('REG-UI: resolves doctor and cabinet from the exact owner in a shared specialty bucket', () => {
  const queue = {
    ...baseQueue,
    specialist_id: 10,
    specialist_name: 'Профильный первый врач',
    cabinet: '101',
    specialists: [
      { id: 10, name: 'Кардиолог А', cabinet: '101' },
      { id: 20, name: 'Кардиолог Б', cabinet: '202' },
    ],
  };
  const row = adaptQueueEntry({
    data: { id: 25, number: 6, queue_owner_kind: 'doctor', queue_owner_id: 20 },
  }, queue, baseData, '2026-08-29', FALLBACK);

  expect(row).toMatchObject({
    queue_doctor_name: 'Кардиолог Б',
    queue_name: 'Кардиолог Б',
    queue_cabinet: '202',
    queue_numbers: [{ queue_name: 'Кардиолог Б', queue_cabinet: '202' }],
  });
});

it('REG-UI: resource queues use the queue resource room', () => {
  const row = adaptQueueEntry({
    data: { id: 26, number: 2, queue_owner_kind: 'resource', queue_owner_id: 12 },
  }, {
    ...baseQueue,
    queue_resource_id: 12,
    resource_display_name: 'Рентген',
    resource_cabinet: '320',
    cabinet: '320',
  }, baseData, '2026-08-29', FALLBACK);

  expect(row).toMatchObject({ queue_name: 'Рентген', queue_cabinet: '320' });
  expect(row?.queue_doctor_name).toBeNull();
});
