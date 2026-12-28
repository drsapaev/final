import { useState } from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { api } from '../../../../api/client';
import { CashierRefundDialog } from '../CashierRefundDialog';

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
  function TestDialog() {
    const [amount, setAmount] = useState(multiple ? '' : '19.50');
    return <CashierRefundDialog refundPaymentId={24} refundLimit={19.5} refundPaymentAmount={30.5}
      refundRequiresSelection={multiple} tI18n={key => key} refundAmount={amount} setRefundAmount={setAmount}
      refundReason="SYNTHETIC" setRefundReason={vi.fn()} closeRefundDialog={vi.fn()}
      processingAction={null} handleRefund={handleRefund} />;
  }
  render(<TestDialog />);
  const submit = screen.getByRole('button', { name: 'cashier.refund_execute_btn' });
  const amount = screen.getByRole('spinbutton');
  return { submit, amount, handleRefund };
}

describe('cashier refund target', () => {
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
