import { api } from './client';
import { getRegistrarPaymentRefs } from '../pages/registrar/registrarHelpers';

export interface RegistrarPaymentSummary {
  total_amount: number | string;
  paid_amount: number | string;
  remaining_amount: number | string;
  payment_status: string;
  can_pay: boolean;
  snapshot: string;
  visits: { visit_id: number; remaining_amount: number | string }[];
}

export interface RegistrarPaymentInput {
  amount: number;
  method: string;
  payment_snapshot: string;
}

// The middleware binds a key to the exact request body. The server's ledger
// snapshot changes after settlement, so even an equal top-up is a new command.
// No patient data or pending payment needs to be saved in browser storage.
export async function registrarPaymentHeaders(command: Record<string, unknown>) {
  if (typeof command.payment_snapshot !== 'string' || !command.payment_snapshot.trim()
    || typeof command.amount !== 'number' || !Number.isFinite(command.amount) || command.amount <= 0
    || typeof command.method !== 'string' || !command.method.trim()) {
    throw new Error('Incomplete payment command');
  }
  const bytes = new TextEncoder().encode(JSON.stringify(command));
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  const key = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
  return { 'Idempotency-Key': `registrar-pay-v1-${key}` };
}

export async function getRegistrarPaymentSummary(record: Record<string, unknown>) {
  const response = await api.post<RegistrarPaymentSummary>('/registrar/records/payment-summary', {
    records: getRegistrarPaymentRefs(record),
  });
  return response.data;
}
