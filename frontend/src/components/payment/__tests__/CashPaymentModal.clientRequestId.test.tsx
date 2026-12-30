/**
 * CSH-FE-008 remainder (P1 issue 3859) — client_request_id lifecycle.
 *
 * Fail-first proven against the pre-fix source: the modal's submit payload
 * carried no idempotency key, so a network-loss retry (the response never
 * reached the cashier, the single-flight guard released, the cashier
 * pressed "Оплатить" again) posted a brand-new request the server could
 * not distinguish from a deliberate second charge.
 *
 * Fix contract (issue 3859):
 *   - the modal generates ONE UUID per modal session (per mount): every
 *     submit inside the same modal — including retries after a failed
 *     round-trip — reuses the same key, so the server replays the
 *     original payment response instead of charging twice;
 *   - a deliberate new attempt (modal closed and reopened = remount)
 *     gets a fresh key;
 *   - the key is a UUID so the backend request validation accepts it.
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../i18n/useTranslation', () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, unknown>) =>
      params && params.amount !== undefined ? `${key}:${String(params.amount)}` : key,
  }),
}));

vi.mock('../../../services/notify', () => ({
  default: {
    warning: vi.fn(),
    success: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
  },
}));

import { api, getAuthSessionGeneration } from '../../../api/client';
import useModal from '../../../hooks/useModal';
import CashPaymentModal from '../CashPaymentModal';

const payableVisit = {
  id: 52,
  patient_id: 13,
  patient_name: 'Идемпотентный Игорь Игоревич',
  department: 'Хирургия',
  appointment_date: '2026-11-04',
  appointment_time: '12:00',
  total_amount: '250000',
  paid_amount: '0',
  remaining_amount: '250000',
};

const getForm = () => document.getElementById('cash-payment-form') as HTMLFormElement;

const getAmountInput = () =>
  screen.getByLabelText('payment.pay_cash_amount_aria') as HTMLInputElement;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const submitOnce = () => {
  fireEvent.change(getAmountInput(), { target: { value: '250000' } });
  fireEvent.submit(getForm());
};

describe('CashPaymentModal — client_request_id lifecycle (issue 3859)', () => {
  const busy = 'Обращение занято, повторите оплату';

  it('keeps a refusal visible until the cashier retries with the same payment key', async () => {
    const submit = vi.fn().mockResolvedValueOnce(busy).mockResolvedValueOnce(undefined);
    render(<CashPaymentModal appointment={payableVisit} onProcessPayment={submit} />);

    const button = screen.getByRole('button', { name: 'payment.pay_cash_submit' });
    fireEvent.click(button);
    expect(await screen.findByRole('alert')).toHaveTextContent(busy);
    expect(submit).toHaveBeenCalledTimes(1);
    const first = submit.mock.calls[0][1];
    expect(first.client_request_id).toMatch(UUID_RE);
    expect(button).toBeEnabled();

    await act(async () => { fireEvent.click(button); });
    expect(submit).toHaveBeenCalledTimes(2);
    expect(submit.mock.calls[1][1]).toEqual(first);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('does not carry a refusal into another patient or a reopened payment', async () => {
    const submit = vi.fn().mockResolvedValue(busy);
    const { rerender, unmount } = render(
      <CashPaymentModal appointment={payableVisit} onProcessPayment={submit} />,
    );
    submitOnce();
    expect(await screen.findByRole('alert')).toHaveTextContent(busy);

    const next = { ...payableVisit, id: 53, patient_id: 14, patient_name: 'SYNTHETIC-B' };
    rerender(<CashPaymentModal appointment={next} onProcessPayment={submit} />);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    submitOnce();
    expect(await screen.findByRole('alert')).toHaveTextContent(busy);
    expect(submit.mock.calls[1][1].client_request_id).not.toBe(submit.mock.calls[0][1].client_request_id);

    unmount();
    render(<CashPaymentModal appointment={next} onProcessPayment={submit} />);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('ignores a late refusal for the previous patient', async () => {
    let refuse!: (message: string) => void;
    const submit = () => new Promise<string>((resolve) => { refuse = resolve; });
    const { rerender } = render(
      <CashPaymentModal appointment={payableVisit} onProcessPayment={submit} />,
    );
    submitOnce();
    const next = { ...payableVisit, id: 53, patient_id: 14, patient_name: 'SYNTHETIC-B' };
    rerender(<CashPaymentModal appointment={next} onProcessPayment={submit} />);
    await act(async () => { refuse(busy); });
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'payment.pay_cash_submit' })).toBeEnabled();
  });

  it('every submit payload carries a UUID client_request_id', () => {
    const onProcessPayment = vi.fn().mockResolvedValue(undefined);
    render(
      <CashPaymentModal
        appointment={payableVisit}
        onProcessPayment={onProcessPayment}
        onClose={vi.fn()}
      />,
    );

    submitOnce();

    expect(onProcessPayment).toHaveBeenCalledTimes(1);
    const payload = onProcessPayment.mock.calls[0][1] as Record<string, unknown>;
    expect(String(payload.client_request_id)).toMatch(UUID_RE);
  });

  it('reuses the same key across retries inside one modal session (network-loss retry)', async () => {
    // First round-trip "fails" from the modal's perspective (the parent
    // surfaces the error and keeps the modal open); the cashier retries.
    const onProcessPayment = vi
      .fn()
      .mockRejectedValueOnce(new Error('network lost'))
      .mockResolvedValueOnce(undefined);
    render(
      <CashPaymentModal
        appointment={payableVisit}
        onProcessPayment={onProcessPayment}
        onClose={vi.fn()}
      />,
    );

    submitOnce();
    await vi.waitFor(() => expect(onProcessPayment).toHaveBeenCalledTimes(1));

    submitOnce();
    await vi.waitFor(() => expect(onProcessPayment).toHaveBeenCalledTimes(2));

    const first = onProcessPayment.mock.calls[0][1] as Record<string, unknown>;
    const second = onProcessPayment.mock.calls[1][1] as Record<string, unknown>;
    expect(second.client_request_id).toBe(first.client_request_id);
  });

  it('regenerates the key when the modal is reopened (deliberate new attempt)', () => {
    const onProcessPayment = vi.fn().mockResolvedValue(undefined);
    const first = render(
      <CashPaymentModal
        appointment={payableVisit}
        onProcessPayment={onProcessPayment}
        onClose={vi.fn()}
      />,
    );
    submitOnce();
    const firstKey = (onProcessPayment.mock.calls[0][1] as Record<string, unknown>)
      .client_request_id;

    // Close (unmount) and reopen (remount) — a new payment intent.
    first.unmount();
    render(
      <CashPaymentModal
        appointment={payableVisit}
        onProcessPayment={onProcessPayment}
        onClose={vi.fn()}
      />,
    );
    submitOnce();

    expect(onProcessPayment).toHaveBeenCalledTimes(2);
    const secondKey = (onProcessPayment.mock.calls[1][1] as Record<string, unknown>)
      .client_request_id;
    expect(secondKey).toMatch(UUID_RE);
    expect(secondKey).not.toBe(firstKey);
  });
});

describe('CashPaymentModal — client_request_id intent rotation (RETRO-FIN-001)', () => {
  it('rotates the key when the appointment prop changes while the modal stays mounted', async () => {
    // The audited defect (#3864 retrospective): the modal kept ONE UUID for
    // its whole mounted lifetime and updated only the amount when the
    // parent swapped the appointment — the same key was then submitted for
    // a DIFFERENT visit/patient, and the server replayed the first
    // operation's success as if the new intent had been charged.
    const onProcessPayment = vi
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(undefined);
    const { rerender } = render(
      <CashPaymentModal
        appointment={payableVisit}
        onProcessPayment={onProcessPayment}
        onClose={vi.fn()}
      />,
    );

    submitOnce();
    await vi.waitFor(() => expect(onProcessPayment).toHaveBeenCalledTimes(1));
    const firstKey = (onProcessPayment.mock.calls[0][1] as Record<string, unknown>)
      .client_request_id;

    // Parent swaps the appointment WITHOUT unmounting the modal.
    const nextVisit = { ...payableVisit, id: 53, patient_id: 14 };
    rerender(
      <CashPaymentModal
        appointment={nextVisit}
        onProcessPayment={onProcessPayment}
        onClose={vi.fn()}
      />,
    );

    submitOnce();
    await vi.waitFor(() => expect(onProcessPayment).toHaveBeenCalledTimes(2));
    const secondKey = (onProcessPayment.mock.calls[1][1] as Record<string, unknown>)
      .client_request_id;

    expect(secondKey).toMatch(UUID_RE);
    expect(secondKey).not.toBe(firstKey);
  });

  it('keeps the same key when only the amount is edited (same intent retry)', async () => {
    const onProcessPayment = vi
      .fn()
      .mockRejectedValueOnce(new Error('validation failed'))
      .mockResolvedValueOnce(undefined);
    render(
      <CashPaymentModal
        appointment={payableVisit}
        onProcessPayment={onProcessPayment}
        onClose={vi.fn()}
      />,
    );

    submitOnce();
    await vi.waitFor(() => expect(onProcessPayment).toHaveBeenCalledTimes(1));
    const firstKey = (onProcessPayment.mock.calls[0][1] as Record<string, unknown>)
      .client_request_id;

    // Same appointment, cashier fixes the amount in place and retries —
    // the failed submit left no server anchor, so the SAME key is correct.
    fireEvent.change(getAmountInput(), { target: { value: '200000' } });
    fireEvent.submit(getForm());
    await vi.waitFor(() => expect(onProcessPayment).toHaveBeenCalledTimes(2));
    const secondKey = (onProcessPayment.mock.calls[1][1] as Record<string, unknown>)
      .client_request_id;

    expect(secondKey).toBe(firstKey);
  });
});

describe('CashPaymentModal — uncertain partial tender', () => {
  afterEach(() => { vi.useRealTimers(); });

  const row = { ...payableVisit, visit_id: 52, can_create_direct_payment: true };
  const attempt = () => ({
    patientId: 13, visitIds: [52], grouped: false, session: getAuthSessionGeneration(),
    payment: { amount: 45000, method: 'cash', client_request_id: '99acb0eb-2b70-4ba3-abe0-1c76c71df910' },
  });

  it('reconciles a lost response on reopening without another charge or an editable amount', async () => {
    const submit = vi.fn();
    const confirmed = vi.fn();
    const recovery = attempt();
    const post = vi.spyOn(api, 'post')
      .mockRejectedValueOnce(new Error('connection unavailable'))
      .mockResolvedValueOnce({ data: { confirmed: true } });
    const modal = <CashPaymentModal appointment={row} recovery={recovery}
      onProcessPayment={submit} onReceiptConfirmed={confirmed} />;
    const first = render(modal);
    expect(await screen.findByText('cashier.payment_check_failed')).toBeInTheDocument();
    expect(getForm()).toBeNull();
    first.unmount();
    render(modal);
    await waitFor(() => expect(confirmed).toHaveBeenCalledWith(recovery));
    expect(post).toHaveBeenCalledTimes(2);
    expect(post).toHaveBeenLastCalledWith('/cashier/payment-receipts/check', {
      ...recovery.payment, patient_id: 13, visit_ids: [52], endpoint: 'single',
    }, { expectedAuthSessionGeneration: recovery.session });
    expect(submit).not.toHaveBeenCalled();
    post.mockRestore();
  });

  it('accepts a slow receipt check after an immediate close and reopen without charging again', async () => {
    const recovery = attempt();
    const confirmed = vi.fn();
    const submit = vi.fn();
    function Cashier() {
      const modal = useModal();
      return <>
        <button onClick={() => modal.openModal(row as unknown as null)}>Open</button>
        {modal.isOpen && modal.isAnimating && modal.selectedItem && (
          <CashPaymentModal appointment={modal.selectedItem} recovery={recovery}
            onClose={modal.closeModal} onProcessPayment={submit} onReceiptConfirmed={confirmed} />
        )}
      </>;
    }
    vi.useFakeTimers();
    const post = vi.spyOn(api, 'post')
      .mockRejectedValueOnce(new Error('connection unavailable'))
      .mockImplementationOnce(async () => {
        await new Promise(resolve => setTimeout(resolve, 500));
        return { data: { confirmed: true } };
      });
    try {
      const open = () => fireEvent.click(screen.getByText('Open'));
      render(<Cashier />);
      await act(async () => { open(); });
      expect(screen.getByText('cashier.payment_check_failed')).toBeInTheDocument();
      fireEvent.click(screen.getByText('payment.pay_cash_cancel'));
      open();
      // React commits the old close timer before a separate network event arrives.
      act(() => { vi.advanceTimersByTime(300); });
      await act(async () => { await vi.advanceTimersByTimeAsync(200); });
      expect(confirmed).toHaveBeenCalledExactlyOnceWith(recovery);
      expect(post).toHaveBeenCalledTimes(2);
      expect(submit).not.toHaveBeenCalled();
    } finally {
      post.mockRestore();
    }
  });

  it('offers only an explicit replay of the original tender for the same visits', async () => {
    const submit = vi.fn().mockResolvedValue(undefined);
    const recovery = attempt();
    const post = vi.spyOn(api, 'post').mockResolvedValue({ data: { confirmed: false } });
    const { rerender } = render(<CashPaymentModal appointment={{ ...row, visit_id: 99 }}
      recovery={recovery} onProcessPayment={submit} />);
    expect(await screen.findByText('cashier.payment_check_failed')).toBeInTheDocument();
    expect(screen.queryByText('cashier.payment_retry_button')).toBeNull();
    rerender(<CashPaymentModal appointment={row} recovery={recovery} onProcessPayment={submit} />);
    expect(getForm()).toBeNull();
    expect(submit).not.toHaveBeenCalled();
    await act(async () => { fireEvent.click(await screen.findByText('cashier.payment_retry_button')); });
    expect(submit).toHaveBeenCalledTimes(1);
    expect(submit.mock.calls[0][1]).toBe(recovery.payment);
    post.mockRestore();
  });
});
