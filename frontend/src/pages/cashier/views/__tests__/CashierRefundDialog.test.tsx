import { useState } from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { api } from '../../../../api/client';
import CashierDialogsLayer from '../CashierDialogsLayer';

vi.mock('../../../../api/client', () => ({ api: { get: vi.fn() } }));

const get = vi.mocked(api.get);
const data = {
  payment_id: 24, requires_selection: true, remaining_amount: '19.50',
  lines: [
    { visit_service_id: 2, name: 'ОАК', refundable_amount: '0.00', line_total: '8.00' },
    { visit_service_id: 8, name: 'ОАК', refundable_amount: '9.50', line_total: '12.50' },
  ],
};

function setup(multiple = true) {
  const handleRefund = vi.fn();
  const closeRefundDialog = vi.fn();
  const closed = { isOpen: false, isAnimating: false, selectedItem: null, closeModal: vi.fn() };
  const inactiveDialogs = {
    cancelDialogOpen: false, closeCancelDialog: vi.fn(), cancelPaymentContext: null,
    cancelReason: '', setCancelReason: vi.fn(), handleCancelPayment: vi.fn(),
    paymentModal: closed, paymentWidget: closed, processPayment: vi.fn(),
    handlePaymentSuccess: vi.fn(), handlePaymentError: vi.fn(), handlePaymentCancel: vi.fn(),
    paymentError: null, paymentSuccess: null, setPaymentSuccess: vi.fn(),
    showHourlyChart: false, closeHourlyChart: vi.fn(), hourlyStats: [], selectedDate: '',
    sessionWarning: null, sessionSecondsLeft: null, dismissSessionWarning: vi.fn(), confirmDialog: null,
  };
  function TestDialog({ paymentId }: { paymentId: number }) {
    const [amount, setAmount] = useState(multiple ? '' : '19.50');
    return <CashierDialogsLayer {...inactiveDialogs} refundDialogOpen
      refundPaymentId={paymentId} refundLimit={19.5} refundPaymentAmount={30.5}
      refundRequiresSelection={multiple} tI18n={key => key} refundAmount={amount} setRefundAmount={setAmount}
      refundReason="SYNTHETIC" setRefundReason={vi.fn()} closeRefundDialog={closeRefundDialog}
      processingAction={null} handleRefund={handleRefund} />;
  }
  const { rerender } = render(<TestDialog paymentId={24} />);
  const submit = screen.getByRole('button', { name: 'cashier.refund_execute_btn' });
  const amount = screen.getByRole('spinbutton');
  return { submit, amount, handleRefund, closeRefundDialog,
    switchPayment: (paymentId: number) => rerender(<TestDialog paymentId={paymentId} />) };
}

describe('cashier refund target', () => {
  it('labels the kit dialog and clears the old target when switching payments', async () => {
    get.mockResolvedValueOnce({ data }).mockResolvedValueOnce({ data: { ...data, payment_id: 25 } });
    const { submit, switchPayment, handleRefund, closeRefundDialog } = setup();
    expect(screen.getByRole('dialog', { name: /cashier.refund_title/ })).toBeVisible();
    await screen.findByRole('option', { name: /ОАК · №8/ });
    fireEvent.change(screen.getByRole('combobox'), { target: { value: '8' } });
    expect(submit).toBeEnabled();

    switchPayment(25);
    await waitFor(() => expect(screen.getByRole('combobox')).toBeEnabled());
    expect(get).toHaveBeenCalledWith('/cashier/payments/25/refund-options');
    expect(screen.getByRole('combobox')).toHaveValue('');
    expect(screen.getByRole('button', { name: 'cashier.refund_execute_btn' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'cashier.cancel' }));
    expect(closeRefundDialog).toHaveBeenCalledOnce();
    expect(handleRefund).not.toHaveBeenCalled();
  });

  it('requires an explicit paid line, caps the amount and distinguishes identical names', async () => {
    get.mockResolvedValueOnce({ data });
    const { submit, amount, handleRefund } = setup();
    expect(submit).toBeDisabled();
    expect(await screen.findByRole('option', { name: /ОАК · №2/ })).toBeDisabled();
    expect(get).toHaveBeenCalledWith('/cashier/payments/24/refund-options');
    fireEvent.change(screen.getByRole('combobox'), { target: { value: '8' } });
    expect(amount).toHaveValue(9.5);
    fireEvent.change(amount, { target: { value: '9.51' } });
    expect(submit).toBeDisabled();
    fireEvent.change(amount, { target: { value: '1.55' } });
    fireEvent.click(submit);
    expect(handleRefund).toHaveBeenCalledWith({ visit_service_id: 8 });
  });

  it('keeps the balance locked until retry and explicit full refund on unallocated payments', async () => {
    get.mockRejectedValueOnce(new Error('interrupted')).mockResolvedValueOnce({ data: { ...data, lines: [] } });
    const { submit, amount, handleRefund } = setup();
    fireEvent.click(await screen.findByText('cashier.refund_retry'));
    await waitFor(() => expect(screen.getByText('cashier.refund_unallocated')).toBeVisible());
    expect(submit).toBeDisabled();
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'whole' } });
    expect(amount).toHaveValue(19.5);
    expect(amount).toBeDisabled();
    fireEvent.click(submit);
    expect(handleRefund).toHaveBeenCalledWith({ whole_remaining: true });
  });

  it('preserves the single service path', () => {
    const { submit, amount, handleRefund } = setup(false);
    expect(screen.queryByRole('combobox')).toBeNull();
    expect(amount).toHaveValue(19.5);
    fireEvent.click(submit);
    expect(handleRefund).toHaveBeenCalledWith(undefined);
  });
});
