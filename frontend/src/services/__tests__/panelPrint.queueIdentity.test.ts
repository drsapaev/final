/**
 * QUEUEPRINT-FE-003 (audit 3892, queue-ticket print code review group 97)
 * — displayed ticket identity must never be fabricated from unrelated
 * internal record IDs.
 *
 * One trust-boundary root cause, two unsafe fallbacks:
 *
 * 1. `extractQueueNumberCandidate` chain ends in a generic `obj.id`, so a
 *    partial display object `{ queue_entry: { id: 862, queue_id: 17 } }`
 *    (no issued per-DailyQueue number) resolves the GLOBAL queue-entry PK
 *    «862» and prints «Очередь №862». The backend contract stores a
 *    distinct pair `OnlineQueueEntry.id` vs `OnlineQueueEntry.number` — a
 *    missing `number` cannot be derived from the PK.
 * 2. `buildPanelTicketPayload` visit fallback used
 *    `getFirstDefined(row?.visit_id, row?.id)`, but `row.id` is not proven
 *    to be a Visit PK (appointment / payment / aggregate rows) — an
 *    appointment `{ record_kind: 'appointment', id: 701 }` printed as
 *    «В-701».
 *
 * Required behaviour (fail closed, honest):
 * - a nested id-only entry never resolves as a queue number — with an
 *   explicit `visit_id` the ticket falls back to the visit talon «В-<id>»;
 *   without one the print fails honestly;
 * - an appointment/payment id-only row (no `visit_id`) fails honestly —
 *   «В-<row.id>» is no longer fabricated;
 * - genuine server-provided numbers and explicit `visit_id` fallbacks
 *   keep working unchanged.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../api/adminSettings', () => ({
  fetchClinicSettings: vi.fn(),
}));

vi.mock('../../api/ticketPrintSettings', async () => {
  const actual = await vi.importActual<typeof import('../../api/ticketPrintSettings')>(
    '../../api/ticketPrintSettings',
  );
  return {
    ...actual,
    fetchTicketPrintSettings: vi.fn(),
  };
});

import { buildPanelTicketPayload, resolvePanelTicketPayloads } from '../panelPrint';
import { adaptQueueEntry } from '../../pages/registrar/registrarQueueAdapter';
import { aggregatePatientsForAllDepartments } from '../../utils/registrarAggregation';

describe('QUEUEPRINT-FE-003 — ticket identity is never fabricated from unrelated IDs', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('nested id-only queue entry falls back to the explicit visit talon, never the entry PK', () => {
    const payload = buildPanelTicketPayload({
      queue_entry: { id: 862, queue_id: 17 },
      visit_id: 42,
      patient_name: 'СИНТЕТИЧЕСКИЙ ПАЦИЕНТ',
    });
    expect(payload.queue_number).toBe('В-42');
  });

  it('nested id-only queue entry without a visit identifier fails honestly', () => {
    expect(() =>
      buildPanelTicketPayload({
        queue_entry: { id: 862, queue_id: 17 },
        patient_name: 'СИНТЕТИЧЕСКИЙ ПАЦИЕНТ',
      }),
    ).toThrow('Не удалось определить номер талона');
  });

  it('appointment id-only row is not fabricated into a visit talon', () => {
    expect(() =>
      buildPanelTicketPayload({
        record_kind: 'appointment',
        id: 701,
        patient_name: 'СИНТЕТИЧЕСКИЙ ПАЦИЕНТ',
      }),
    ).toThrow('Не удалось определить номер талона');
  });

  it('a genuine issued per-queue number still wins over the entry PK', () => {
    const payload = buildPanelTicketPayload({
      queue_entry: { id: 862, number: 5 },
      patient_name: 'СИНТЕТИЧЕСКИЙ ПАЦИЕНТ',
    });
    expect(payload.queue_number).toBe('5');
  });

  it('a directly issued row number still prints as the queue number', () => {
    const payload = buildPanelTicketPayload({
      id: 501,
      number: 7,
      patient_name: 'СИНТЕТИЧЕСКИЙ ПАЦИЕНТ',
    });
    expect(payload.queue_number).toBe('7');
  });

  it('an explicit visit_id on a queue-less desk/lab row still prints the visit talon', () => {
    const payload = buildPanelTicketPayload({
      visit_id: 25,
      department: 'laboratory',
      patient_name: 'Тест Т.',
      services: [{ name: 'ОАК' }],
    });
    expect(payload.queue_number).toBe('В-25');
  });
});

it('does not print zero or nested cabinet/status as an issued ticket', () => {
  expect(buildPanelTicketPayload({ visit_id: 42, queue_number: 0 })).toMatchObject({ queue_number: 'В-42' });
  expect(() => buildPanelTicketPayload({ queue_numbers: [{ number: null, cabinet: '205', status: 'waiting' }] })).toThrow();
  expect(buildPanelTicketPayload({ queue_number: '0', number: 1, queue_cabinet: '205' })).toMatchObject({
    queue_number: '1', cabinet: '205',
  });
});

it('does not use the aggregate cabinet or ticket for a different child', () => {
  const row = {
    queue_number: 1,
    queue_cabinet: '205',
    queue_numbers: [
      { number: 1, queue_cabinet: '205', visit_id: 21 },
      { number: 2, visit_id: 22 },
    ],
  };
  const [, second] = resolvePanelTicketPayloads(row);
  expect(second).toMatchObject({ queue_number: '2', cabinet: null });
  row.queue_numbers[1].number = 0;
  expect(resolvePanelTicketPayloads(row)[1].queue_number).toBe('В-22');
});

it('an unnumbered visit without a stable visit id cannot stop the other departments from printing', () => {
  const payloads = resolvePanelTicketPayloads({
    queue_numbers: [
      { number: 0, queue_tag: 'procedures' },
      { number: 0, queue_tag: 'ecg', visit_id: 21 },
      { number: 1, queue_tag: 'ecg', visit_id: 21, queue_cabinet: '23' },
      { number: 1, queue_tag: 'lab', queue_cabinet: '42' },
    ],
  });
  expect(payloads.map(({ queue_number, cabinet }) => [queue_number, cabinet])).toEqual([
    ['1', '23'], ['1', '42'],
  ]);
});


// The registrar read model serializes queue_entry_id as the entry PK and
// daily_queue_id as the owning DailyQueue PK. The adapter carries both inside
// queue_numbers (registrarQueueAdapter.ts); neither is the printed number.
// In the wizard print_tickets contract, queue_id instead means DailyQueue PK.
describe('preserves distinct physical ticket identities through the worklist print projection', () => {
  const common = {
    visit_id: 501,
    patient_id: 730,
    patient_name: 'Synthetic patient',
    record_kind: 'online_queue',
    record_date: '2027-01-01',
    number: 7,
    queue_tag: 'cardio',
    queue_name: 'Synthetic shared queue label',
    queue_cabinet: '207',
    queue_doctor_name: 'Synthetic shared doctor label',
    queue_owner_kind: 'doctor',
    status: 'waiting',
    can_print_ticket: true,
  };
  const at = '2027-01-01T04:00:00Z';
  const entry = (entryId: number, dailyQueueId: number, doctorId: number) => ({
    ...common,
    id: entryId,
    queue_entry_id: entryId,
    daily_queue_id: dailyQueueId,
    queue_owner_id: doctorId,
    queue_time: at,
    created_at: at,
  });

  it('does not collapse equal-number, equal-label tickets from distinct physical queues of the same visit', () => {
    const list = [
      entry(1901, 901, 31),
      entry(1902, 902, 32),
    ];
    const rows = list.map(item => {
      const row = adaptQueueEntry(item, { specialty: 'cardio' }, {}, common.record_date, 'Unknown');
      if (!row) throw new Error('Issued queue entry was not adapted');
      return row;
    });
    const [aggregate] = aggregatePatientsForAllDepartments(rows);
    const tickets = aggregate.queue_numbers as Record<string, unknown>[];
    expect(tickets.map(ticket => [ticket.queue_entry_id, ticket.daily_queue_id, ticket.visit_id, ticket.number]))
      .toEqual([[1901, 901, 501, 7], [1902, 902, 501, 7]]);
    expect(tickets.every(ticket => !('queue_id' in ticket))).toBe(true);

    const payloads = resolvePanelTicketPayloads(aggregate);
    expect(payloads.map(({ queue_number, specialty_name, cabinet }) => [queue_number, specialty_name, cabinet]))
      .toEqual([
        ['7', 'Synthetic shared queue label', '207'],
        ['7', 'Synthetic shared queue label', '207'],
      ]);
  });

  it('renders one copy of the same real worklist ticket repeated within its source list', () => {
    const row = adaptQueueEntry(entry(1901, 901, 31), { specialty: 'cardio' }, {}, common.record_date, 'Unknown');
    if (!row) throw new Error('Issued queue entry was not adapted');
    const [ticket] = row.queue_numbers as Record<string, unknown>[];
    const payloads = resolvePanelTicketPayloads({ ...row, queue_numbers: [ticket, { ...ticket }] });

    expect(payloads.map(({ queue_number, cabinet }) => [queue_number, cabinet])).toEqual([['7', '207']]);
  });

  it('preserves two legacy daily_queue_id-only tickets without treating a record ID as a queue ID', () => {
    // A partial worklist row may not carry queue_entry_id. An explicit
    // daily_queue_id and issued number identify the owning physical queue.
    const first = { ...common, daily_queue_id: 901, queue_owner_id: 31 };
    const second = { ...common, daily_queue_id: 902, queue_owner_id: 32 };
    const payloads = resolvePanelTicketPayloads({ ...common, queue_numbers: [first, second, { ...first }] });

    expect(payloads.map(({ queue_number, cabinet }) => [queue_number, cabinet]))
      .toEqual([['7', '207'], ['7', '207']]);
  });

  it('preserves wizard queue_id (DailyQueue ID) and still deduplicates repeated identical tickets', () => {
    // The wizard's print_tickets DTO does not require queue_entry_id.
    // Confirmation supplies the actual entry.queue_id, not entry.id.
    const first = { ...common, queue_number: 7, queue_id: 901 };
    const second = { ...common, queue_number: 7, queue_id: 902 };
    const payloads = resolvePanelTicketPayloads({ ...common, print_tickets: [first, second, { ...first }] });

    expect(payloads.map(({ queue_number, cabinet }) => [queue_number, cabinet]))
      .toEqual([['7', '207'], ['7', '207']]);
  });
});


describe('explicitly unknown worklist cabinet must not become a destination', () => {
  const day = '2027-01-01';
  const entry = {
    id: 1901, record_kind: 'online_queue', visit_id: 501, patient_id: 730,
    daily_queue_id: 901, queue_entry_id: 1901, queue_owner_kind: 'resource',
    queue_owner_id: 81, number: 7, record_date: day, queue_cabinet: null,
    queue_tag: 'synthetic', queue_name: 'Synthetic resource', status: 'waiting',
    patient_name: 'SYNTHETIC', can_print_ticket: true,
  };
  const bucket = { queue_id: 1, queue_resource_id: 81, resource_cabinet: '999', cabinet: '999' };
  const adapt = (value: Record<string, unknown>, queue: Record<string, unknown> = bucket) => {
    const row = adaptQueueEntry(value, queue, { date: day }, day, 'Unknown');
    if (!row) throw new Error('Expected synthetic issued row');
    return row;
  };

  it('preserves explicit null on resource row and child instead of a known bucket room', () => {
    const row = adapt(entry);
    expect(row).toMatchObject({ queue_cabinet: null, queue_numbers: [{ queue_cabinet: null }] });
    expect(resolvePanelTicketPayloads(row)).toEqual([
      expect.objectContaining({ queue_number: '7', cabinet: null }),
    ]);
  });

  it('does not borrow the enclosing wrapper or doctor room when the canonical child says null', () => {
    const row = adapt({ queue_cabinet: '998', data: { ...entry, queue_owner_kind: 'doctor' } },
      { specialists: [{ id: 81, cabinet: '997' }] });
    expect(row.queue_cabinet).toBeNull();
    expect(resolvePanelTicketPayloads(row)[0].cabinet).toBeNull();
    const { queue_cabinet: _omitted, ...nested } = entry;
    expect(adapt({ queue_cabinet: null, data: nested }).queue_cabinet).toBeNull();
  });

  it('retains the existing real cabinet and the legacy fallback only when omitted', () => {
    const real = adapt({ ...entry, queue_cabinet: '207' });
    expect(resolvePanelTicketPayloads(real)[0].cabinet).toBe('207');
    const { queue_cabinet: _omitted, ...legacy } = entry;
    const fallback = adapt(legacy);
    expect(fallback.queue_cabinet).toBe('999');
    expect(resolvePanelTicketPayloads(fallback)[0].cabinet).toBe('999');
  });

  it('does not render a stale alias from direct and nested payloads with canonical null', () => {
    const row = { ...entry, effective_cabinet: '998', cabinet: '999', doctor_cabinet: '997' };
    expect(buildPanelTicketPayload(row).cabinet).toBeNull();
    expect(resolvePanelTicketPayloads({ ...row, queue_numbers: [{ ...entry, cabinet: '999' }] })[0].cabinet).toBeNull();
    expect(buildPanelTicketPayload(row, { cabinet: '205' }).cabinet).toBe('205');
  });

  it('keeps the separate physical ticket room when the other ticket has an unknown room', () => {
    const first = adapt(entry);
    const second = adapt({ ...entry, id: 1902, queue_entry_id: 1902,
      daily_queue_id: 902, queue_cabinet: '207' });
    const [aggregate] = aggregatePatientsForAllDepartments([first, second]);
    expect(resolvePanelTicketPayloads(aggregate).map(({ queue_number, cabinet }) => [queue_number, cabinet]))
      .toEqual([['7', null], ['7', '207']]);
  });
});
