import { describe, expect, it } from 'vitest';

import {
  buildCashierPaymentRows,
  sortCashierPayments,
} from '../cashierPaymentRows';
import type { CashierPaymentRow } from '../cashierPaymentContracts';

const payment = (overrides: Record<string, unknown>): Record<string, unknown> => ({
  created_at: '2026-08-30T10:00:00',
  ...overrides,
});

describe('buildCashierPaymentRows (PR-UI-14-2)', () => {
  it('returns [] for falsy input', () => {
    expect(buildCashierPaymentRows(null)).toEqual([]);
    expect(buildCashierPaymentRows(undefined)).toEqual([]);
  });

  it('keeps separate ids, receipts, balances and permissions within one patient minute', () => {
    const rows = buildCashierPaymentRows([
      payment({ id: 1, patient_id: 7, method: 'cash', amount: 18000, can_refund: true, services_names: ['A'] }),
      payment({ id: 2, patient_id: 7, method: 'card', amount: 24000, can_refund: false, services_names: ['B'] }),
    ]);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ id: 1, method: 'cash', total_amount: 18000, can_refund: true, services_names: ['A'] });
    expect(rows[1]).toMatchObject({ id: 2, method: 'card', total_amount: 24000, can_refund: false, services_names: ['B'] });
    expect(rows.reduce((sum, row) => sum + Number(row.total_amount), 0)).toBe(42000);
  });

  it('keeps different patients / different times as separate rows', () => {
    const rows = buildCashierPaymentRows([
      payment({ id: 1, patient_id: 7, patient_name: 'A', amount: 10 }),
      payment({ id: 2, patient_id: 8, patient_name: 'B', amount: 20 }),
      payment({ id: 3, patient_id: 7, patient_name: 'A', amount: 30, created_at: '2026-08-30T12:30:00' }),
    ]);
    expect(rows).toHaveLength(3);
  });

  it('service falls back through service → services_names[0] → services[0] → null', () => {
    const withDirect = buildCashierPaymentRows([
      payment({ id: 1, patient_id: 1, amount: 1, service: 'direct', services_names: ['N'], services: ['S'] }),
    ]);
    expect(withDirect[0].service).toBe('direct');

    const viaName = buildCashierPaymentRows([
      payment({ id: 1, patient_id: 2, amount: 1, services_names: ['N2'], services: ['S2'] }),
    ]);
    expect(viaName[0].service).toBe('N2');

    const viaService = buildCashierPaymentRows([
      payment({ id: 1, patient_id: 3, amount: 1, services: ['S3'] }),
    ]);
    expect(viaService[0].service).toBe('S3');

    const none = buildCashierPaymentRows([
      payment({ id: 1, patient_id: 4, amount: 1 }),
    ]);
    expect(none[0].service).toBeNull();
  });
});

describe('sortCashierPayments (PR-UI-14-2)', () => {
  const base = (overrides: Record<string, unknown>): CashierPaymentRow =>
    ({ id: 1, amount: 0, ...overrides }) as CashierPaymentRow;

  it('sorts by amount numerically (asc)', () => {
    const rows = [base({ total_amount: 300 }), base({ total_amount: 100 }), base({ total_amount: 200 })];
    const sorted = sortCashierPayments(rows, 'amount', 'asc');
    expect(sorted.map((r) => r.total_amount)).toEqual([100, 200, 300]);
  });

  it('sorts by amount desc and treats missing total_amount as amount then 0', () => {
    const rows = [
      base({ amount: 50, total_amount: undefined }),
      base({ amount: 0, total_amount: undefined }),
      base({ amount: 0, total_amount: 500 }),
    ];
    const sorted = sortCashierPayments(rows, 'amount', 'desc');
    expect(sorted.map((r) => Number(r.total_amount || r.amount || 0))).toEqual([500, 50, 0]);
  });

  it('sorts by patient case-insensitively (asc)', () => {
    const rows = [base({ patient: 'власов' }), base({ patient: 'Антонов' }), base({ patient: 'Борисов' })];
    const sorted = sortCashierPayments(rows, 'patient', 'asc');
    expect(sorted.map((r) => r.patient)).toEqual(['Антонов', 'Борисов', 'власов']);
  });

  it('sorts by date+time string (desc default direction semantics)', () => {
    const rows = [
      base({ date: '2026-08-30', time: '09:00' }),
      base({ date: '2026-08-31', time: '08:00' }),
      base({ date: '2026-08-30', time: '10:00' }),
    ];
    const desc = sortCashierPayments(rows, 'date', 'desc');
    expect(desc.map((r) => `${r.date} ${r.time}`)).toEqual([
      '2026-08-31 08:00',
      '2026-08-30 10:00',
      '2026-08-30 09:00',
    ]);
    const asc = sortCashierPayments(rows, 'date', 'asc');
    expect(asc.map((r) => `${r.date} ${r.time}`)).toEqual([
      '2026-08-30 09:00',
      '2026-08-30 10:00',
      '2026-08-31 08:00',
    ]);
  });

  it('does not mutate the input array', () => {
    const rows = [base({ total_amount: 3 }), base({ total_amount: 1 }), base({ total_amount: 2 })];
    const snapshot = [...rows];
    sortCashierPayments(rows, 'amount', 'asc');
    expect(rows).toEqual(snapshot);
  });
});
