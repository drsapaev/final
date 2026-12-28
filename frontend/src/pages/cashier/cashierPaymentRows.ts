import { getLocale, parseRegistrarTimestamp, REGISTRAR_TIME_ZONE } from '../../utils/dateUtils';
import type { CashierPaymentRow } from './cashierPaymentContracts';

export function cashierTimestamp(value: unknown, timeZone = REGISTRAR_TIME_ZONE) {
  const timestamp = parseRegistrarTimestamp(value);
  if (!timestamp) return { date: '', time: '' };
  return {
    date: timestamp.toLocaleDateString(getLocale(), { timeZone, day: '2-digit', month: '2-digit', year: 'numeric' }),
    time: timestamp.toLocaleTimeString(getLocale(), { timeZone, hour: '2-digit', minute: '2-digit' }),
  };
}

// Each payment owns its own method, status, receipt and refund command.
// A grouped collection still has one backend payment per allocation.
export const buildCashierPaymentRows = (payments: unknown, timezone?: string): CashierPaymentRow[] => {
  if (!Array.isArray(payments)) return [];
  return payments.map((payment: CashierPaymentRow) => {
    const names = Array.isArray(payment.services_names) ? payment.services_names : [];
    const services = Array.isArray(payment.services) ? payment.services : [];
    return {
      ...payment,
      total_amount: payment.amount,
      ...cashierTimestamp(payment.created_at, timezone),
      patient: payment.patient_name,
      service: payment.service || names[0] || services[0] || null,
    };
  });
};

// UX Audit #4.2: client-side sort по sortField/sortDir (presentation-only).
// Поддерживаемые поля: 'date' | 'patient' | 'amount'.
export type CashierSortField = 'date' | 'patient' | 'amount';
export type CashierSortDir = 'asc' | 'desc';

export const sortCashierPayments = (
  payments: CashierPaymentRow[],
  sortField: CashierSortField,
  sortDir: CashierSortDir,
): CashierPaymentRow[] =>
  [...payments].sort((a, b) => {
    let aVal: string | number, bVal: string | number;
    if (sortField === 'amount') {
      aVal = Number(a.total_amount || a.amount || 0);
      bVal = Number(b.total_amount || b.amount || 0);
    } else if (sortField === 'patient') {
      aVal = String(a.patient || '').toLowerCase();
      bVal = String(b.patient || '').toLowerCase();
    } else {
      const aTime = parseRegistrarTimestamp(a.created_at);
      const bTime = parseRegistrarTimestamp(b.created_at);
      if (aTime && bTime) return (aTime.getTime() - bTime.getTime()) * (sortDir === 'asc' ? 1 : -1);
      aVal = `${a.date || ''} ${a.time || ''}`;
      bVal = `${b.date || ''} ${b.time || ''}`;
    }
    const cmp = aVal < bVal ? -1 : aVal > bVal ? 1 : 0;
    return sortDir === 'asc' ? cmp : -cmp;
  });
