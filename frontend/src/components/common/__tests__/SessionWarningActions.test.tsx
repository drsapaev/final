import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { forceRefreshToken, getAuthSessionGeneration, getToken } from '../../../api/client';
import { getTokenExpiryMs } from '../../../hooks/useSessionTimeoutWarning';
import CashierDialogsLayer from '../../../pages/cashier/views/CashierDialogsLayer';
import SessionWarningModal from '../SessionWarningModal';

vi.mock('../../../api/client', () => ({
  default: {}, forceRefreshToken: vi.fn(), getAuthSessionGeneration: vi.fn(), getToken: vi.fn(),
}));
vi.mock('../../../hooks/useSessionTimeoutWarning', () => ({ getTokenExpiryMs: vi.fn() }));
vi.mock('../../../i18n/useTranslation', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('../../payment/CashPaymentModal', () => ({ default: () => null }));
vi.mock('../../payment/PaymentWidget', () => ({ default: () => null }));

function pendingRenewal() {
  let resolve!: (value: string | null) => void;
  const promise = new Promise<string | null>(done => { resolve = done; });
  return { promise, resolve };
}

function renderWarning(cashier = false) {
  const dismiss = vi.fn();
  const closed = { isOpen: false, isAnimating: false, selectedItem: null, closeModal: vi.fn() };
  const { unmount } = render(cashier
    ? <CashierDialogsLayer
        sessionWarning={{ active: true }} sessionSecondsLeft={40} dismissSessionWarning={dismiss}
        tI18n={key => key} confirmDialog={null} processingAction={null}
        paymentModal={closed} paymentWidget={closed} processPayment={vi.fn()}
        handlePaymentSuccess={vi.fn()} handlePaymentError={vi.fn()} handlePaymentCancel={vi.fn()}
        paymentError={null} paymentSuccess={null} setPaymentSuccess={vi.fn()}
        cancelDialogOpen={false} closeCancelDialog={vi.fn()} cancelPaymentContext={null}
        cancelReason="" setCancelReason={vi.fn()} handleCancelPayment={vi.fn()}
        refundDialogOpen={false} refundPaymentId={null} refundLimit={0} refundPaymentAmount={0}
        refundRequiresSelection={false} refundAmount="" setRefundAmount={vi.fn()}
        refundReason="" setRefundReason={vi.fn()} closeRefundDialog={vi.fn()} handleRefund={vi.fn()}
        showHourlyChart={false} closeHourlyChart={vi.fn()} hourlyStats={[]} selectedDate=""
      />
    : <SessionWarningModal visible onDismiss={dismiss} />);
  const extend = screen.getByRole('button', { name: cashier ? 'cashier.session_warning_extend' : 'Продлить сессию' });
  return { dismiss, extend, unmount };
}

describe('Explicit session extension in staff warnings', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(getToken).mockReturnValue('synthetic-current');
    vi.mocked(getAuthSessionGeneration).mockReturnValue(1);
    const now = Date.now();
    vi.mocked(getTokenExpiryMs).mockImplementation(value =>
      value === 'synthetic-current' ? now + 40_000 : now + 600_000);
  });

  it.each([true, false])('waits for an applied renewal and allows retry after refusal (cashier %s)', async cashier => {
    const { dismiss, extend } = renderWarning(cashier);
    const response = pendingRenewal();
    vi.mocked(forceRefreshToken).mockReturnValueOnce(response.promise);
    expect(forceRefreshToken).not.toHaveBeenCalled();
    fireEvent.click(extend);
    expect(extend).toBeDisabled();
    expect(dismiss).not.toHaveBeenCalled();
    fireEvent.click(extend);
    expect(forceRefreshToken).toHaveBeenCalledTimes(1);
    await act(async () => { response.resolve(null); });
    expect(screen.getByRole('alert')).toHaveTextContent('common.session_extension_failed');
    expect(dismiss).not.toHaveBeenCalled();
    expect(extend).toBeEnabled();
    vi.mocked(forceRefreshToken).mockImplementationOnce(async () => {
      vi.mocked(getToken).mockReturnValue('synthetic-renewed');
      return 'synthetic-renewed';
    });
    await act(async () => { fireEvent.click(extend); });
    expect(dismiss).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it.each(['unchanged', 'unapplied', 'expired', 'network', 'replaced', 'same expiry', 'shorter', 'unknown'])(
    'leaves the warning visible if renewal is %s',
    async reason => {
      const { dismiss, extend } = renderWarning();
      const expiry = Date.now() + 40_000;
      if (reason === 'same expiry') vi.mocked(getTokenExpiryMs).mockReturnValue(expiry);
      if (reason === 'shorter') vi.mocked(getTokenExpiryMs).mockImplementation(value =>
        value === 'synthetic-current' ? expiry : expiry - 20_000);
      if (reason === 'unknown') vi.mocked(getTokenExpiryMs).mockReturnValueOnce(null);
      vi.mocked(forceRefreshToken).mockImplementationOnce(async () => {
        if (reason === 'network') throw new Error('synthetic network error');
        if (reason === 'unchanged') return 'synthetic-current';
        if (reason !== 'unapplied') vi.mocked(getToken).mockReturnValue('synthetic-renewed');
        if (reason === 'expired') vi.mocked(getTokenExpiryMs).mockReturnValue(Date.now() - 1);
        if (reason === 'replaced') vi.mocked(getAuthSessionGeneration).mockReturnValue(2);
        return 'synthetic-renewed';
      });
      await act(async () => { fireEvent.click(extend); });
      expect(screen.getByRole('alert')).toBeVisible();
      expect(dismiss).not.toHaveBeenCalled();
    },
  );

  it('ignores a late response after the original warning has closed', async () => {
    const { dismiss, extend, unmount } = renderWarning();
    const response = pendingRenewal();
    vi.mocked(forceRefreshToken).mockReturnValueOnce(response.promise);
    fireEvent.click(extend);
    unmount();
    vi.mocked(getToken).mockReturnValue('synthetic-renewed');
    await act(async () => { response.resolve('synthetic-renewed'); });
    expect(dismiss).not.toHaveBeenCalled();
  });
});
