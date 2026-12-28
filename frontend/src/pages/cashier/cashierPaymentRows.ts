import { formatRegistrarDate, formatRegistrarTime, parseRegistrarTimestamp } from '../../utils/dateUtils';
import type { CashierPaymentRow } from './cashierPaymentContracts';

// Each payment owns its own method, status, receipt and refund command.
// A grouped collection still has one backend payment per allocation.
export const buildCashierPaymentRows = (payments: unknown): CashierPaymentRow[] => {
  if (!Array.isArray(payments)) return [];
  return payments.map((payment: CashierPaymentRow) => {
    const names = Array.isArray(payment.services_names) ? payment.services_names : [];
    const services = Array.isArray(payment.services) ? payment.services : [];
    return {
      ...payment,
      total_amount: payment.amount,
      date: formatRegistrarDate(payment.created_at),
      time: formatRegistrarTime(payment.created_at),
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
