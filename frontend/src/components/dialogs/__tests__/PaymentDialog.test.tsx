import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AxiosError } from 'axios';
import { getAuthSessionGeneration } from '../../../api/client';
import PaymentDialog from '../PaymentDialog';
import { getRegistrarPaymentSummary } from '../../../api/registrarPayments';
import type { RegistrarPaymentSummary } from '../../../api/registrarPayments';
import { toast } from 'react-toastify';
import { toPatientId, type AppointmentId, type PatientId } from '../../../types/domain/branded';

vi.mock('../../../api/registrarPayments', () => ({ getRegistrarPaymentSummary: vi.fn() }));
vi.mock('../../../api/client', () => ({ getAuthSessionGeneration: vi.fn(() => 1) }));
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
// Model one deliberately non-canonical numeric wire ID at the component
// boundary. Ordinary fixtures use the canonical branded string factory.
const numericExternalPatientId = (raw: number): PatientId => raw as unknown as PatientId;
const recoverableAppointment = {
  ...appointment, patient_id: toPatientId(101),
  grouped_record_refs: [{ record_kind: 'visit', record_id: 501 }]
};
const genericPayment500 = () => new AxiosError('Request failed with status code 500', 'ERR_BAD_RESPONSE', undefined, {}, {
  status: 500, statusText: 'Internal Server Error', headers: {},
  config: {} as import('axios').InternalAxiosRequestConfig,
  data: { error: 'internal_server_error', message: 'Внутренняя ошибка сервера',
    request_id: 'synthetic-payment-request-500', detail: 'Обратитесь к администратору' }
});

describe('PaymentDialog', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getAuthSessionGeneration).mockReturnValue(1);
    vi.mocked(getRegistrarPaymentSummary).mockResolvedValue(before);
  });

  it('handles immediate Escape from a keyboard-isolated table action on each opening', () => {
    vi.mocked(getRegistrarPaymentSummary).mockImplementation(() => new Promise(() => {}));
    const onPaymentSuccess = vi.fn();
    const onClose = vi.fn();
    const tableKey = vi.fn();
    const view = (open: boolean) => (
      <>
        <button type="button" onKeyDown={(event) => {
          event.stopPropagation();
          tableKey();
        }}>SYNTHETIC payment</button>
        <PaymentDialog isOpen={open} appointment={appointment} onClose={onClose} onPaymentSuccess={onPaymentSuccess} />
      </>
    );
    const { rerender } = render(view(false));
    const trigger = screen.getByRole('button', { name: 'SYNTHETIC payment' });
    trigger.focus();
    for (const count of [1, 2]) {
      rerender(view(true));
      fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
      expect(onClose).toHaveBeenCalledTimes(count);
      expect(screen.getByRole('button', { name: 'misc.pd_otmena_2' })).toHaveFocus();
      rerender(view(false));
      expect(trigger).toHaveFocus();
    }
    expect(tableKey).not.toHaveBeenCalled();
    expect(onPaymentSuccess).not.toHaveBeenCalled();
  });

  it('commits an empty, disabled form on the first frame of each selection and reopening', async () => {
    const props = { onClose: vi.fn(), onPaymentSuccess: vi.fn() };
    const first = { ...appointment, grouped_record_refs: [{ record_kind: 'visit', record_id: 501 }] };
    const next = { ...appointment, grouped_record_refs: [{ record_kind: 'visit', record_id: 502 }] };
    const frames: Array<[string | undefined, boolean | undefined, boolean, boolean]> = [];
    const observe = () => {
      const amount = document.querySelector<HTMLInputElement>('#payment-amount');
      const pay = screen.queryByRole('button', { name: 'misc.pd_oplatit' });
      frames.push([amount?.value, amount?.disabled, !!document.querySelector('dl'), pay?.hasAttribute('disabled') ?? false]);
    };
    const view = (row: typeof first, open = true) => (
      <React.Profiler id="payment" onRender={observe}>
        <PaymentDialog {...props} isOpen={open} appointment={row} />
      </React.Profiler>
    );
    const { rerender } = render(view(first));
    await waitFor(() => expect(screen.getByRole('spinbutton')).toHaveValue(100000));
    fireEvent.change(screen.getByRole('spinbutton'), { target: { value: '25000' } });
    let resolve!: (summary: RegistrarPaymentSummary) => void;
    vi.mocked(getRegistrarPaymentSummary).mockReturnValueOnce(new Promise(done => { resolve = done; }));
    frames.length = 0;
    rerender(view(next));
    expect(frames[0]).toEqual(['', true, false, true]);
    expect(screen.getByRole('spinbutton')).toHaveValue(null);
    expect(screen.getByRole('status')).toBeInTheDocument();
    await act(async () => { resolve(after); });
    expect(screen.getByRole('spinbutton')).toHaveValue(70000);
    rerender(view(next, false));
    vi.mocked(getRegistrarPaymentSummary).mockRejectedValueOnce(new Error('network'));
    frames.length = 0;
    rerender(view(next));
    expect(frames[0]).toEqual(['', true, false, true]);
    await screen.findByRole('alert');
    expect(screen.getByRole('spinbutton')).toHaveValue(null);
    expect(screen.getByRole('button', { name: 'misc.pd_oplatit' })).toBeDisabled();
    expect(props.onPaymentSuccess).not.toHaveBeenCalled();
  });

  it('retains the unconfirmed partial command across close and reopen during HTTP 500 reconciliation', async () => {
    let finishOldRead!: (value: RegistrarPaymentSummary) => void;
    let finishReopenedRead!: (value: RegistrarPaymentSummary) => void;
    vi.mocked(getRegistrarPaymentSummary)
      .mockResolvedValueOnce(before)
      .mockReturnValueOnce(new Promise(resolve => { finishOldRead = resolve; }))
      .mockReturnValueOnce(new Promise(resolve => { finishReopenedRead = resolve; }));
    const error = new AxiosError('Request failed with status code 500', 'ERR_BAD_RESPONSE', undefined, {}, {
      status: 500, statusText: 'Internal Server Error', headers: {},
      config: {} as import('axios').InternalAxiosRequestConfig,
      data: {
        error: 'internal_server_error',
        message: 'Внутренняя ошибка сервера',
        request_id: 'synthetic-reopen-payment-500',
        detail: 'Обратитесь к администратору'
      }
    });
    const onPaymentSuccess = vi.fn().mockRejectedValueOnce(error).mockResolvedValueOnce(after);
    const onClose = vi.fn();
    const view = (open: boolean) => (
      <PaymentDialog isOpen={open} appointment={recoverableAppointment} onClose={onClose} onPaymentSuccess={onPaymentSuccess} />
    );
    const { rerender } = render(view(true));
    const firstPay = screen.getByRole('button', { name: 'misc.pd_oplatit' });
    await waitFor(() => expect(firstPay).toBeEnabled());
    fireEvent.change(screen.getByRole('spinbutton'), { target: { value: '30000' } });
    fireEvent.click(firstPay);
    await screen.findByText('misc.pd_payment_unconfirmed');
    expect(onPaymentSuccess).toHaveBeenCalledExactlyOnceWith({ amount: 30000, method: 'cash', payment_snapshot: 'before' });
    fireEvent.click(screen.getByRole('button', { name: 'common.refresh' }));
    expect(getRegistrarPaymentSummary).toHaveBeenCalledTimes(2);
    expect(firstPay).toBeDisabled();
    expect(screen.getByRole('spinbutton')).toHaveValue(null);
    fireEvent.click(screen.getByRole('button', { name: 'misc.pd_otmena_2' }));
    expect(onClose).toHaveBeenCalledOnce();
    rerender(view(false));
    rerender(view(true));
    const reopenedPay = screen.getByRole('button', { name: 'misc.pd_oplatit' });
    expect(getRegistrarPaymentSummary).toHaveBeenCalledTimes(3);
    expect(reopenedPay).toBeDisabled();
    expect(screen.getByRole('spinbutton')).toHaveValue(null);
    // A response from the abandoned read cannot authorize a new payment.
    await act(async () => { finishOldRead(after); });
    expect(reopenedPay).toBeDisabled();
    expect(screen.getByRole('spinbutton')).toHaveValue(null);
    fireEvent.click(reopenedPay);
    expect(onPaymentSuccess).toHaveBeenCalledTimes(1);
    expect(toast.success).not.toHaveBeenCalled();

    // A fresh unchanged snapshot may permit retry of the original command,
    // not silently replace the unconfirmed 30k partial amount with full debt.
    await act(async () => { finishReopenedRead(before); });
    expect(onPaymentSuccess).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('spinbutton')).toHaveValue(30000);
    expect(reopenedPay).toBeEnabled();
    fireEvent.click(reopenedPay);
    await screen.findByText('admin2.bill_status_partially_paid');
    expect(onPaymentSuccess).toHaveBeenCalledTimes(2);
    expect(onPaymentSuccess.mock.calls[1]).toEqual(onPaymentSuccess.mock.calls[0]);
  });

  it.each(['different patient', 'different records', 'replacement login'] as const)('does not transfer a pending payment after %s', async (change) => {
    const onPaymentSuccess = vi.fn().mockRejectedValueOnce(genericPayment500());
    const view = (open: boolean, row = recoverableAppointment) => (
      <PaymentDialog isOpen={open} appointment={row} onClose={vi.fn()} onPaymentSuccess={onPaymentSuccess} />
    );
    const { rerender } = render(view(true));
    const initialPay = screen.getByRole('button', { name: 'misc.pd_oplatit' });
    await waitFor(() => expect(initialPay).toBeEnabled());
    fireEvent.change(screen.getByRole('spinbutton'), { target: { value: '30000' } });
    fireEvent.click(initialPay);
    await screen.findByText('misc.pd_payment_unconfirmed');
    rerender(view(false));
    if (change === 'replacement login') vi.mocked(getAuthSessionGeneration).mockReturnValue(2);
    const next = change === 'different patient'
      ? { ...recoverableAppointment, patient_id: toPatientId(102) }
      : change === 'different records'
        ? { ...recoverableAppointment, grouped_record_refs: [{ record_kind: 'visit', record_id: 502 }] }
        : recoverableAppointment;
    rerender(view(true, next));
    await waitFor(() => expect(screen.getByRole('spinbutton')).toHaveValue(100000));
    expect(onPaymentSuccess).toHaveBeenCalledTimes(1);
    expect(toast.success).not.toHaveBeenCalled();
  });

  it('requires explicit review and manual amount for a reopened unidentifiable failed payment without blocking other records', async () => {
    const onPaymentSuccess = vi.fn().mockRejectedValueOnce(genericPayment500());
    const view = (open: boolean, row = appointment) => (
      <PaymentDialog isOpen={open} appointment={row} onClose={vi.fn()} onPaymentSuccess={onPaymentSuccess} />
    );
    const { rerender } = render(view(true));
    let pay = screen.getByRole('button', { name: 'misc.pd_oplatit' });
    await waitFor(() => expect(pay).toBeEnabled());
    fireEvent.change(screen.getByRole('spinbutton'), { target: { value: '30000' } });
    fireEvent.click(pay);
    await screen.findByText('misc.pd_payment_unconfirmed');
    rerender(view(false));
    rerender(view(true));
    await screen.findByText('misc.pd_payment_unconfirmed');
    pay = screen.getByRole('button', { name: 'misc.pd_oplatit' });
    let amount = screen.getByRole('spinbutton');
    expect(amount).toHaveValue(null);
    expect(amount).toBeDisabled();
    expect(pay).toBeDisabled();
    fireEvent.click(pay);
    expect(onPaymentSuccess).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'common.refresh' }));
    await waitFor(() => expect(amount).toBeEnabled());
    expect(amount).toHaveValue(null);
    expect(pay).toBeDisabled();
    fireEvent.click(pay);
    expect(onPaymentSuccess).toHaveBeenCalledTimes(1);
    rerender(view(false));
    rerender(view(true, { ...recoverableAppointment, id: '2' as AppointmentId }));
    amount = screen.getByRole('spinbutton');
    await waitFor(() => expect(amount).toHaveValue(100000));
    expect(onPaymentSuccess).toHaveBeenCalledTimes(1);
  });

  it.each(['close', 'selection'] as const)('retains unfinished POST on forced parent %s and ignores late error UI', async (kind) => {
    let fail!: (error: Error) => void;
    const onPaymentSuccess = vi.fn().mockReturnValueOnce(new Promise((_resolve, reject) => { fail = reject; }));
    const props = { onClose: vi.fn(), onPaymentSuccess };
    const first = recoverableAppointment;
    const other = { ...first, patient_id: toPatientId(102), grouped_record_refs: [{ record_kind: 'visit', record_id: 502 }] };
    const view = (row = first, open = true) => <PaymentDialog {...props} isOpen={open} appointment={row} />;
    const { rerender } = render(view());
    await waitFor(() => expect(screen.getByRole('button', { name: 'misc.pd_oplatit' })).toBeEnabled());
    fireEvent.change(screen.getByRole('spinbutton'), { target: { value: '30000' } });
    fireEvent.click(screen.getByRole('button', { name: 'misc.pd_oplatit' }));
    expect(screen.getByRole('button', { name: 'misc.pd_otmena_2' })).toBeDisabled();
    rerender(kind === 'close' ? view(first, false) : view(other));
    if (kind === 'selection') {
      await waitFor(() => expect(screen.getByRole('spinbutton')).toHaveValue(100000));
    }
    rerender(view(first));
    await waitFor(() => expect(screen.queryByRole('status')).not.toBeInTheDocument());
    expect(screen.getByRole('spinbutton')).toHaveValue(null);
    expect(screen.getByRole('button', { name: 'misc.pd_oplatit' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'misc.pd_oplatit' }));
    expect(onPaymentSuccess).toHaveBeenCalledTimes(1);
    let finishPrematureRead!: (result: RegistrarPaymentSummary) => void;
    vi.mocked(getRegistrarPaymentSummary).mockReturnValueOnce(new Promise(resolve => { finishPrematureRead = resolve; }));
    fireEvent.click(screen.getByRole('button', { name: 'common.refresh' }));
    await act(async () => { fail(genericPayment500()); });
    await act(async () => { finishPrematureRead(before); });
    expect(toast.error).not.toHaveBeenCalled();
    // A read started before settlement does not authorize manual payment.
    expect(screen.getByRole('spinbutton')).toHaveValue(null);
    expect(screen.getByRole('spinbutton')).toBeDisabled();
    expect(screen.getByRole('button', { name: 'misc.pd_oplatit' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'common.refresh' }));
    await waitFor(() => expect(screen.getByRole('spinbutton')).toBeEnabled());
    expect(screen.getByRole('spinbutton')).toHaveValue(null);
    expect(screen.getByRole('button', { name: 'misc.pd_oplatit' })).toBeDisabled();
    expect(onPaymentSuccess).toHaveBeenCalledTimes(1);
    rerender(view(first, false));
    rerender(view(first));
    await waitFor(() => expect(screen.getByRole('spinbutton')).toHaveValue(30000));
    expect(onPaymentSuccess).toHaveBeenCalledTimes(1);
  });

  it('does not display a late successful payment in a different selection, and requires a fresh read on return', async () => {
    let finish!: (result: RegistrarPaymentSummary) => void;
    const onPaymentSuccess = vi.fn().mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    const other = { ...recoverableAppointment, patient_id: toPatientId(102), grouped_record_refs: [{ record_kind: 'visit', record_id: 502 }] };
    const props = { isOpen: true, onClose: vi.fn(), onPaymentSuccess };
    const { rerender } = render(<PaymentDialog {...props} appointment={recoverableAppointment} />);
    await waitFor(() => expect(screen.getByRole('button', { name: 'misc.pd_oplatit' })).toBeEnabled());
    fireEvent.change(screen.getByRole('spinbutton'), { target: { value: '30000' } });
    fireEvent.click(screen.getByRole('button', { name: 'misc.pd_oplatit' }));
    rerender(<PaymentDialog {...props} appointment={other} />);
    await waitFor(() => expect(screen.getByRole('spinbutton')).toHaveValue(100000));
    await act(async () => { finish(after); });
    expect(screen.getByRole('spinbutton')).toHaveValue(100000);
    expect(screen.queryByText('admin2.bill_status_partially_paid')).not.toBeInTheDocument();
    expect(toast.success).not.toHaveBeenCalled();
    vi.mocked(getRegistrarPaymentSummary).mockResolvedValueOnce(after);
    rerender(<PaymentDialog {...props} appointment={recoverableAppointment} />);
    await waitFor(() => expect(screen.getByRole('spinbutton')).toHaveValue(70000));
    expect(onPaymentSuccess).toHaveBeenCalledTimes(1);
  });

  it('does not remount an in-flight session merely because patient identity changes number to string', async () => {
    let finish!: (result: RegistrarPaymentSummary) => void;
    const onPaymentSuccess = vi.fn().mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    const props = { isOpen: true, onClose: vi.fn(), onPaymentSuccess };
    const { rerender } = render(<PaymentDialog {...props} appointment={{ ...recoverableAppointment, patient_id: numericExternalPatientId(101) }} />);
    await waitFor(() => expect(screen.getByRole('button', { name: 'misc.pd_oplatit' })).toBeEnabled());
    fireEvent.change(screen.getByRole('spinbutton'), { target: { value: '30000' } });
    fireEvent.click(screen.getByRole('button', { name: 'misc.pd_oplatit' }));
    rerender(<PaymentDialog {...props} appointment={{ ...recoverableAppointment, patient_id: toPatientId(101) }} />);
    expect(screen.getByRole('button', { name: 'misc.pd_obrabotka' })).toBeDisabled();
    expect(getRegistrarPaymentSummary).toHaveBeenCalledTimes(1);
    await act(async () => { finish(after); });
    expect(screen.getByText('admin2.bill_status_partially_paid')).toBeInTheDocument();
    expect(onPaymentSuccess).toHaveBeenCalledTimes(1);
  });

  it.each([{ ids: [501] }, { ids: [501, 503] }])('requires manual review on overlapping refs $ids', async ({ ids }) => {
    const row = { ...recoverableAppointment, grouped_record_refs: [501, 502].map(record_id => ({ record_kind: 'visit', record_id })) };
    const changed = { ...row, grouped_record_refs: ids.map(record_id => ({ record_kind: 'visit', record_id })) };
    const onPaymentSuccess = vi.fn().mockRejectedValueOnce(genericPayment500());
    const view = (target = row, isOpen = true) => <PaymentDialog isOpen={isOpen} appointment={target} onClose={vi.fn()} onPaymentSuccess={onPaymentSuccess} />;
    const { rerender } = render(view());
    await waitFor(() => expect(screen.getByRole('button', { name: 'misc.pd_oplatit' })).toBeEnabled());
    fireEvent.change(screen.getByRole('spinbutton'), { target: { value: '30000' } });
    fireEvent.click(screen.getByRole('button', { name: 'misc.pd_oplatit' }));
    await screen.findByText('misc.pd_payment_unconfirmed');
    rerender(view(changed));
    await screen.findByText('misc.pd_payment_unconfirmed');
    expect(screen.getByRole('spinbutton')).toHaveValue(null);
    expect(screen.getByRole('button', { name: 'misc.pd_oplatit' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'common.refresh' }));
    await waitFor(() => expect(screen.getByRole('spinbutton')).toBeEnabled());
    expect(screen.getByRole('spinbutton')).toHaveValue(null);
    expect(screen.getByRole('button', { name: 'misc.pd_oplatit' })).toBeDisabled();
    expect(onPaymentSuccess).toHaveBeenCalledTimes(1);
  });

  it('requires review rather than carrying amount when legacy row obtains canonical refs', async () => {
    const legacy = { ...appointment, patient_id: toPatientId(101) };
    const onPaymentSuccess = vi.fn().mockRejectedValueOnce(genericPayment500());
    const props = { isOpen: true, onClose: vi.fn(), onPaymentSuccess };
    const { rerender } = render(<PaymentDialog {...props} appointment={legacy} />);
    await waitFor(() => expect(screen.getByRole('button', { name: 'misc.pd_oplatit' })).toBeEnabled());
    fireEvent.change(screen.getByRole('spinbutton'), { target: { value: '30000' } });
    fireEvent.click(screen.getByRole('button', { name: 'misc.pd_oplatit' }));
    await screen.findByText('misc.pd_payment_unconfirmed');
    rerender(<PaymentDialog {...props} appointment={recoverableAppointment} />);
    await screen.findByText('misc.pd_payment_unconfirmed');
    expect(screen.getByRole('spinbutton')).toHaveValue(null);
    expect(onPaymentSuccess).toHaveBeenCalledTimes(1);
  });

  it('does not identify unrelated anonymous rows merely because both lack an id', async () => {
    const first = { ...appointment, id: undefined as unknown as AppointmentId };
    const second = { ...first, patient_fio: 'SYNTHETIC other' };
    const onPaymentSuccess = vi.fn().mockRejectedValueOnce(genericPayment500());
    const props = { isOpen: true, onClose: vi.fn(), onPaymentSuccess };
    const { rerender } = render(<PaymentDialog {...props} appointment={first} />);
    await waitFor(() => expect(screen.getByRole('button', { name: 'misc.pd_oplatit' })).toBeEnabled());
    fireEvent.change(screen.getByRole('spinbutton'), { target: { value: '30000' } });
    fireEvent.click(screen.getByRole('button', { name: 'misc.pd_oplatit' }));
    await screen.findByText('misc.pd_payment_unconfirmed');
    rerender(<PaymentDialog {...props} isOpen={false} appointment={first} />);
    rerender(<PaymentDialog {...props} appointment={second} />);
    await waitFor(() => expect(screen.getByRole('spinbutton')).toHaveValue(100000));
    expect(onPaymentSuccess).toHaveBeenCalledTimes(1);
  });

  it('requires explicit review again on reopening after changed balance instead of defaulting to all debt', async () => {
    const onPaymentSuccess = vi.fn().mockRejectedValueOnce(genericPayment500());
    const view = (isOpen: boolean) => <PaymentDialog isOpen={isOpen} appointment={recoverableAppointment} onClose={vi.fn()} onPaymentSuccess={onPaymentSuccess} />;
    vi.mocked(getRegistrarPaymentSummary).mockResolvedValueOnce(before).mockResolvedValue(after);
    const { rerender } = render(view(true));
    await waitFor(() => expect(screen.getByRole('button', { name: 'misc.pd_oplatit' })).toBeEnabled());
    fireEvent.change(screen.getByRole('spinbutton'), { target: { value: '30000' } });
    fireEvent.click(screen.getByRole('button', { name: 'misc.pd_oplatit' }));
    await screen.findByText('misc.pd_payment_unconfirmed');
    fireEvent.click(screen.getByRole('button', { name: 'common.refresh' }));
    await screen.findByText('misc.pd_balance_changed');
    rerender(view(false));
    rerender(view(true));
    await screen.findByText('misc.pd_payment_unconfirmed');
    expect(screen.getByRole('spinbutton')).toHaveValue(null);
    expect(screen.getByRole('button', { name: 'misc.pd_oplatit' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'common.refresh' }));
    await waitFor(() => expect(screen.getByRole('spinbutton')).toBeEnabled());
    expect(screen.getByRole('spinbutton')).toHaveValue(null);
    expect(screen.getByRole('button', { name: 'misc.pd_oplatit' })).toBeDisabled();
    expect(onPaymentSuccess).toHaveBeenCalledTimes(1);
  });

  it('ignores a late summary and submits only the current selection snapshot', async () => {
    let resolveOld!: (summary: RegistrarPaymentSummary) => void;
    vi.mocked(getRegistrarPaymentSummary)
      .mockReturnValueOnce(new Promise(done => { resolveOld = done; }))
      .mockResolvedValueOnce(after);
    const props = { isOpen: true, onClose: vi.fn(), onPaymentSuccess: vi.fn().mockResolvedValue(after) };
    const { rerender } = render(<PaymentDialog {...props} appointment={appointment} />);
    rerender(<PaymentDialog {...props} appointment={{ ...appointment, id: '2' as AppointmentId }} />);
    await waitFor(() => expect(screen.getByRole('spinbutton')).toHaveValue(70000));
    await act(async () => { resolveOld(before); });
    expect(screen.getByRole('spinbutton')).toHaveValue(70000);
    fireEvent.click(screen.getByRole('button', { name: 'misc.pd_oplatit' }));
    await screen.findByText('admin2.bill_status_partially_paid');
    expect(props.onPaymentSuccess).toHaveBeenCalledExactlyOnceWith({
      amount: 70000, method: 'cash', payment_snapshot: 'after',
    });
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

  it('reconciles a lost receipt by reading, never pre-filling or posting the next payment', async () => {
    vi.mocked(getRegistrarPaymentSummary).mockResolvedValueOnce(before)
      .mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(after);
    const onPaymentSuccess = vi.fn().mockRejectedValue(new Error('lost'));
    render(<PaymentDialog isOpen onClose={vi.fn()} appointment={appointment} onPaymentSuccess={onPaymentSuccess} />);
    const pay = screen.getByRole('button', { name: 'misc.pd_oplatit' });
    await waitFor(() => expect(pay).toBeEnabled());
    fireEvent.change(screen.getByRole('spinbutton'), { target: { value: '30000' } });
    fireEvent.click(pay);
    await screen.findByText('misc.pd_payment_unconfirmed');
    fireEvent.click(screen.getByText('common.refresh'));
    await screen.findByText('admin2.bill_load_error');
    expect(pay).toBeDisabled();
    fireEvent.click(screen.getByText('common.refresh'));
    await screen.findByText('misc.pd_balance_changed');
    expect(screen.getByText(/70.000/)).toBeInTheDocument();
    expect(screen.getByRole('spinbutton')).toHaveValue(null);
    expect(pay).toBeDisabled();
    fireEvent.click(pay);
    expect(onPaymentSuccess).toHaveBeenCalledTimes(1);
    expect(toast.success).not.toHaveBeenCalled();
  });

  it('keeps the partial amount on unchanged balance and waits for an explicit retry', async () => {
    const onPaymentSuccess = vi.fn().mockRejectedValueOnce(new Error('lost')).mockResolvedValueOnce(after);
    render(<PaymentDialog isOpen onClose={vi.fn()} appointment={appointment} onPaymentSuccess={onPaymentSuccess} />);
    const pay = screen.getByRole('button', { name: 'misc.pd_oplatit' });
    await waitFor(() => expect(pay).toBeEnabled());
    fireEvent.change(screen.getByRole('spinbutton'), { target: { value: '30000' } });
    fireEvent.click(pay);
    fireEvent.click(await screen.findByText('common.refresh'));
    await waitFor(() => expect(pay).toBeEnabled());
    expect(screen.getByRole('spinbutton')).toHaveValue(30000);
    expect(onPaymentSuccess).toHaveBeenCalledTimes(1);
    fireEvent.click(pay);
    await screen.findByText('admin2.bill_status_partially_paid');
    expect(onPaymentSuccess.mock.calls[1]).toEqual(onPaymentSuccess.mock.calls[0]);
  });

  it.each([
    ['changed', after],
    ['unchanged', before],
  ] as const)('reconciles identical HTTP 500 before any retry (%s balance)', async (kind, reconciledSummary) => {
    let completeRead!: (summary: RegistrarPaymentSummary) => void;
    vi.mocked(getRegistrarPaymentSummary)
      .mockResolvedValueOnce(before)
      .mockReturnValueOnce(new Promise(resolve => { completeRead = resolve; }));
    // Both cases receive exactly the same sanitized generic server error.
    // The independent mocked summary, not HTTP status, distinguishes the
    // financial state. No actual payment, database or HTTP request occurs.
    const error = new AxiosError('Request failed with status code 500', 'ERR_BAD_RESPONSE', undefined, {}, {
      status: 500, statusText: 'Internal Server Error', headers: {},
      config: {} as import('axios').InternalAxiosRequestConfig,
      data: {
        error: 'internal_server_error',
        message: 'Внутренняя ошибка сервера',
        request_id: 'synthetic-payment-request-500',
        detail: 'Обратитесь к администратору'
      }
    });
    const onPaymentSuccess = vi.fn().mockRejectedValueOnce(error).mockResolvedValueOnce(after);
    render(<PaymentDialog isOpen onClose={vi.fn()} appointment={appointment} onPaymentSuccess={onPaymentSuccess} />);
    const pay = screen.getByRole('button', { name: 'misc.pd_oplatit' });
    await waitFor(() => expect(pay).toBeEnabled());
    fireEvent.change(screen.getByRole('spinbutton'), { target: { value: '30000' } });
    fireEvent.click(pay);
    await screen.findByText('misc.pd_payment_unconfirmed');
    expect(onPaymentSuccess).toHaveBeenCalledExactlyOnceWith({ amount: 30000, method: 'cash', payment_snapshot: 'before' });
    expect(getRegistrarPaymentSummary).toHaveBeenCalledTimes(1);
    expect(pay).toBeDisabled();
    expect(screen.getByRole('spinbutton')).toHaveValue(null);
    expect(toast.success).not.toHaveBeenCalled();
    fireEvent.click(pay);
    expect(onPaymentSuccess).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: 'common.refresh' }));
    expect(getRegistrarPaymentSummary).toHaveBeenCalledTimes(2);
    expect(pay).toBeDisabled();
    expect(screen.getByRole('spinbutton')).toHaveValue(null);
    fireEvent.click(pay);
    expect(onPaymentSuccess).toHaveBeenCalledTimes(1);
    await act(async () => { completeRead(reconciledSummary); });

    // Neither a successful read nor a changed balance starts a payment.
    expect(onPaymentSuccess).toHaveBeenCalledTimes(1);
    expect(toast.success).not.toHaveBeenCalled();
    if (kind === 'changed') {
      expect(screen.getByText('misc.pd_balance_changed')).toBeInTheDocument();
      expect(screen.getByText(/70.000/)).toBeInTheDocument();
      expect(screen.getByRole('spinbutton')).toHaveValue(null);
      expect(pay).toBeDisabled();
      fireEvent.click(pay);
      expect(onPaymentSuccess).toHaveBeenCalledTimes(1);
      expect(toast.success).not.toHaveBeenCalled();
    } else {
      expect(pay).toBeEnabled();
      expect(screen.getByRole('spinbutton')).toHaveValue(30000);
      // Only the operator's explicit next click can retry the same command.
      fireEvent.click(pay);
      await screen.findByText('admin2.bill_status_partially_paid');
      expect(onPaymentSuccess).toHaveBeenCalledTimes(2);
      expect(onPaymentSuccess.mock.calls[1]).toEqual(onPaymentSuccess.mock.calls[0]);
      expect(toast.success).toHaveBeenCalledOnce();
    }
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

  it('keeps the reported worklist currency on each amount and outstanding visit', async () => {
    vi.mocked(getRegistrarPaymentSummary).mockResolvedValue({
      ...before, visits: [{ visit_id: 501, remaining_amount: 100000 }],
    });
    const row = { ...appointment, currency: 'KZT', grouped_records: [{ visit_id: 501 }] };
    render(<PaymentDialog isOpen appointment={row} onClose={vi.fn()} onPaymentSuccess={vi.fn()} />);
    const visit = await screen.findByRole('listitem');
    expect(visit).toHaveTextContent('KZT');
    expect(screen.getAllByRole('definition')).toHaveLength(3);
    for (const amount of screen.getAllByRole('definition')) expect(amount).toHaveTextContent('KZT');
    expect(screen.queryByText(/admin2\.bill_currency/)).toBeNull();
  });

  it('clears the amount if the same row becomes linked to a different patient', async () => {
    const view = (id: PatientId) => <PaymentDialog isOpen onClose={vi.fn()}
      appointment={{ ...appointment, patient_id: id }} onPaymentSuccess={vi.fn()} />;
    const { rerender } = render(view(toPatientId(1)));
    await waitFor(() => expect(screen.getByRole('spinbutton')).toHaveValue(100000));
    vi.mocked(getRegistrarPaymentSummary).mockImplementationOnce(() => new Promise(() => {}));
    rerender(view(toPatientId(2)));
    expect(screen.getByRole('spinbutton')).toHaveValue(null);
    expect(screen.getByRole('button', { name: 'misc.pd_oplatit' })).toBeDisabled();
    expect(getRegistrarPaymentSummary).toHaveBeenCalledTimes(2);
  });

  it.each([false, true])('keeps the pending receipt locked across refresh (reorder=%s)', async (reorder) => {
    let finish!: (value: RegistrarPaymentSummary) => void;
    const onPaymentSuccess = vi.fn(() => new Promise<RegistrarPaymentSummary>(resolve => { finish = resolve; }));
    const props = { isOpen: true, onPaymentSuccess, onClose: vi.fn() };
    const refs = [{ record_kind: 'visit', record_id: 501 }];
    if (reorder) refs.push({ record_kind: 'visit', record_id: 502 });
    const row = { ...appointment, grouped_record_refs: refs };
    const { rerender } = render(<PaymentDialog {...props} appointment={row} />);
    const pay = screen.getByRole('button', { name: 'misc.pd_oplatit' });
    await waitFor(() => expect(pay).toBeEnabled());
    fireEvent.click(pay);
    rerender(<PaymentDialog {...props} appointment={{ ...row, grouped_record_refs: [...refs].reverse() }} />);
    expect(getRegistrarPaymentSummary).toHaveBeenCalledOnce();
    expect(pay).toBeDisabled();
    fireEvent.click(pay);
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(props.onClose).not.toHaveBeenCalled();
    expect(onPaymentSuccess).toHaveBeenCalledOnce();
    await act(async () => { finish(after); });
    await screen.findByText('admin2.bill_status_partially_paid');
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

  it.each([
    { visit_id: 501 },
    { queue_entry_id: 88, queue_position: 3 },
    { queue_number: 0 },
    { queue_numbers: [{ number: 'invalid' }] },
    { queue_number: 9, available_actions: ['mark_paid'] },
  ])('does not offer an unissued or disallowed ticket after payment %#', async (fields) => {
    const onPrintTicket = vi.fn();
    const row = { ...appointment, can_print_ticket: true, ...fields };
    render(<PaymentDialog isOpen onClose={vi.fn()} appointment={row as typeof appointment}
      onPrintTicket={onPrintTicket} onPaymentSuccess={vi.fn().mockResolvedValue(after)} />);
    await waitFor(() => expect(screen.getByRole('button', { name: 'misc.pd_oplatit' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'misc.pd_oplatit' }));
    await screen.findByRole('button', { name: 'misc.pd_zakryt' });
    expect(screen.queryByRole('button', { name: 'misc.pd_pechat_talona' })).toBeNull();
    expect(onPrintTicket).not.toHaveBeenCalled();
  });

  it.each([
    { queue_number: 92 },
    { queue_numbers: [{ number: 92 }, { number: 0, visit_id: 502 }] },
    { print_tickets: [{ queue_number: 92 }, { visit_id: 502 }] },
  ])('offers only the issued ticket after explicit selection %#', async (fields) => {
    const onPrintTicket = vi.fn();
    const row = { ...appointment, available_actions: ['print_ticket'], ...fields };
    const pay = vi.fn().mockResolvedValue(after);
    render(<PaymentDialog isOpen onClose={vi.fn()} appointment={row as typeof appointment}
      onPrintTicket={onPrintTicket} onPaymentSuccess={pay} />);
    await waitFor(() => expect(screen.getByRole('button', { name: 'misc.pd_oplatit' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'misc.pd_oplatit' }));
    const print = await screen.findByRole('button', { name: 'misc.pd_pechat_talona' });
    expect(onPrintTicket).not.toHaveBeenCalled();
    fireEvent.click(print);
    expect(onPrintTicket).toHaveBeenCalledTimes(1);
    const source = onPrintTicket.mock.calls[0][0];
    expect(source.print_tickets).toEqual('queue_number' in fields ? [] :
      ['print_tickets' in fields ? { queue_number: 92 } : { number: 92 }]);
    expect(pay).toHaveBeenCalledTimes(1);
  });

  it('does not accept payment when loading the balance failed', async () => {
    vi.mocked(getRegistrarPaymentSummary).mockRejectedValue(new Error('network'));
    render(<PaymentDialog isOpen onClose={vi.fn()} appointment={appointment} onPaymentSuccess={vi.fn()} />);
    await screen.findByRole('alert');
    expect(screen.getByRole('button', { name: 'misc.pd_oplatit' })).toBeDisabled();
  });
});
