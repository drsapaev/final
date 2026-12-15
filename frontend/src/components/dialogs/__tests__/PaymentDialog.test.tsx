import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import PaymentDialog from '../PaymentDialog';
import { getRegistrarPaymentSummary } from '../../../api/registrarPayments';
import type { RegistrarPaymentSummary } from '../../../api/registrarPayments';
import { toast } from 'react-toastify';
import type { AppointmentId } from '../../../types/domain/branded';

vi.mock('../../../api/registrarPayments', () => ({ getRegistrarPaymentSummary: vi.fn() }));
vi.mock('../../../i18n/useTranslation', () => ({ useTranslation: () => ({
  t: (key: string, args?: { id?: number }) => args?.id ? `${key} ${args.id}` : key,
}) }));
vi.mock('../../../hooks/usePaymentMethods', () => ({ usePaymentMethods: () => ({ paymentMethods: [{ value: 'cash', label: 'SYNTHETIC cash' }] }) }));
vi.mock('../../../utils/logger', () => ({ default: { error: vi.fn() } }));
vi.mock('react-toastify', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('../../ui/macos', () => ({ Input: (props: React.InputHTMLAttributes<HTMLInputElement>) => <input {...props} /> }));

const before: RegistrarPaymentSummary = { total_amount: '100000', paid_amount: '0', remaining_amount: '100000', payment_status: 'pending', can_pay: true, snapshot: 'before', visits: [] };
const after: RegistrarPaymentSummary = { ...before, paid_amount: '30000', remaining_amount: '70000', payment_status: 'partial', snapshot: 'after' };
const appointment = { id: '1' as AppointmentId, patient_fio: 'SYNTHETIC-Test', cost: 25000 };

describe('PaymentDialog', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getRegistrarPaymentSummary).mockResolvedValue(before);
  });

  it('uses current server debt instead of the wizard delta and shows remaining debt', async () => {
    const onPaymentSuccess = vi.fn().mockResolvedValue(after);
    render(<PaymentDialog isOpen onClose={vi.fn()} appointment={appointment} onPaymentSuccess={onPaymentSuccess} />);
    const input = await screen.findByRole('spinbutton');
    await waitFor(() => expect(input).toHaveValue(100000));
    fireEvent.change(input, { target: { value: '30000' } });
    fireEvent.click(screen.getByRole('button', { name: 'misc.pd_oplatit' }));
    await screen.findByText('admin2.bill_status_partially_paid');
    expect(onPaymentSuccess).toHaveBeenCalledExactlyOnceWith({ amount: 30000, method: 'cash', payment_snapshot: 'before' });
    expect(screen.getByText(/70.000/)).toBeInTheDocument();
    expect(toast.success).toHaveBeenCalledOnce();
  });

  it('keeps failures out of the success state and requires refreshing debt before another attempt', async () => {
    render(<PaymentDialog isOpen onClose={vi.fn()} appointment={appointment} onPaymentSuccess={vi.fn().mockRejectedValue(new Error('network'))} />);
    const button = screen.getByRole('button', { name: 'misc.pd_oplatit' });
    await waitFor(() => expect(button).toBeEnabled());
    fireEvent.click(button);
    await screen.findByRole('alert');
    expect(toast.success).not.toHaveBeenCalled();
    expect(button).toBeDisabled();
    expect(screen.queryByText('admin2.bill_status_paid')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'common.refresh' }));
    await waitFor(() => expect(button).toBeEnabled());
  });

  it('sends one command on double click and disables closing while it is pending', async () => {
    let finish!: (value: RegistrarPaymentSummary) => void;
    const onPaymentSuccess = vi.fn(() => new Promise<RegistrarPaymentSummary>((resolve) => { finish = resolve; }));
    const onClose = vi.fn();
    render(<PaymentDialog isOpen onClose={onClose} appointment={appointment} onPaymentSuccess={onPaymentSuccess} />);
    const button = screen.getByRole('button', { name: 'misc.pd_oplatit' });
    await waitFor(() => expect(button).toBeEnabled());
    fireEvent.click(button);
    fireEvent.click(button);
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onPaymentSuccess).toHaveBeenCalledOnce();
    expect(onClose).not.toHaveBeenCalled();
    await act(async () => { finish(after); });
  });

  it('shows only outstanding summary visits and matches services by visit, never queue id or position', async () => {
    vi.mocked(getRegistrarPaymentSummary).mockResolvedValue({
      ...before, visits: [
        { visit_id: 503, remaining_amount: '40000' },
        { visit_id: 501, remaining_amount: 60000 },
        { visit_id: 502, remaining_amount: '0.00' },
      ],
    });
    const grouped_records = [
      { visit_id: 501, services: [{ name: 'SYNTHETIC-A' }] },
      { visit_id: 502, record_ref: { record_id: 503 }, services: ['SYNTHETIC-settled'] },
      { visit_id: 503, services: [{ code: 'SYNTHETIC-C' }] },
      { visit_id: 503, services: ['SYNTHETIC-D'] },
    ];
    render(<PaymentDialog isOpen onClose={vi.fn()} appointment={{ ...appointment, grouped_records }}
      onPaymentSuccess={vi.fn()} />);
    const rows = await screen.findAllByRole('listitem');
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveTextContent(/503.*SYNTHETIC-C.*SYNTHETIC-D/);
    expect(rows[1]).toHaveTextContent(/501.*SYNTHETIC-A/);
    expect(screen.queryByText(/SYNTHETIC-settled|object Object/)).toBeNull();
  });

  it('formats service objects on a single booking without showing object placeholders', async () => {
    render(<PaymentDialog isOpen onClose={vi.fn()}
      appointment={{ ...appointment, services: [{ name: 'SYNTHETIC-A' }, { code: 'SYNTHETIC-B' }] }}
      onPaymentSuccess={vi.fn()} />);
    await screen.findByText(/SYNTHETIC-A, SYNTHETIC-B/);
    expect(screen.queryByText(/object Object/)).toBeNull();
  });

  it('does not accept payment when loading the balance failed', async () => {
    vi.mocked(getRegistrarPaymentSummary).mockRejectedValue(new Error('network'));
    render(<PaymentDialog isOpen onClose={vi.fn()} appointment={appointment} onPaymentSuccess={vi.fn()} />);
    await screen.findByRole('alert');
    expect(screen.getByRole('button', { name: 'misc.pd_oplatit' })).toBeDisabled();
  });
});
