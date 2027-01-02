/**
 * PR-UI-14-4 unit contract: useCashierActions — the business-action
 * handler slice moved verbatim from CashierPanel (13-5 deps-object
 * precedent: useRegistrarRowActions).
 *
 * Pins the externally observable action semantics:
 *  - openPaymentWidget: grouped/direct guard fails closed (error + notify,
 *    widget NOT opened); direct rows open the widget with cleared feedback
 *  - processPayment: single-visit → createPayment(visit_id); backend-grouped
 *    → grouped allocation call; failure → message for the submitting modal
 *  - confirmPayment: missing id → error; declined confirm → no API call;
 *    accepted → confirmPayment API + refresh
 *  - handleCancelPayment: short reason → warning; success → dialog reset +
 *    full reload; failed result → error notify
 *  - handleRefund: missing fields → warning; success → dialog reset +
 *    notify.success + full reload
 *  - handlePrintReceipt: missing id → error; browser print success →
 *    success notify and no receipt API fallback call
 *  - exportToCSV: failed export → error notify
 *  - loadHourlyStats: success → showHourlyStats(data)
 *  - openCancelDialog: builds {id, patient, amount} with row fallbacks
 */
import { act, renderHook, waitFor } from '@testing-library/react';
import { describe, expect, it, vi, beforeEach } from 'vitest';

import notify from '../../../services/notify';
import { printPanelReceiptInBrowser } from '../../../services/panelPrint';
import type { UsePaymentsReturn } from '../../../hooks/usePayments';
import { useCashierActions } from '../useCashierActions';
import type { CashierPaymentRow } from '../cashierPaymentContracts';

vi.mock('../../../services/notify', () => ({
  default: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() },
}));

vi.mock('../../../services/panelPrint', () => ({
  printPanelReceiptInBrowser: vi.fn(),
}));

// Mock only the grouped-payment network call; keep the pure helpers real.
vi.mock('../cashierPaymentContracts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../cashierPaymentContracts')>();
  return {
    ...actual,
    createGroupedCashierPayment: vi.fn(),
  };
});

import { createGroupedCashierPayment } from '../cashierPaymentContracts';

const mk = (v: unknown): ReturnType<typeof vi.fn> => vi.fn().mockResolvedValue(v);

interface Deps {
  confirm: ReturnType<typeof vi.fn>;
  paymentsApi: Record<string, ReturnType<typeof vi.fn>>;
  worklist: Record<string, ReturnType<typeof vi.fn>>;
  dialogs: Record<string, ReturnType<typeof vi.fn>>;
  paymentModal: Record<string, unknown>;
  paymentWidget: Record<string, unknown>;
}

const makeDeps = (): Deps => ({
  confirm: vi.fn().mockResolvedValue(true),
  paymentsApi: {
    createPayment: mk({ success: true }),
    confirmPayment: mk({ success: true }),
    cancelPayment: mk({ success: true }),
    refundPayment: mk({ success: true, data: { refunded_amount: 50 } }),
    getReceipt: mk({ success: true }),
    getHourlyStats: mk({ success: true, data: [{ hour: 9 }] }),
    exportPayments: mk({ success: true }),
  },
  worklist: {
    getDateParams: vi.fn(() => ({ date_from: '2026-08-30', date_to: '2026-08-30' })),
    setPendingPage: vi.fn(),
    bumpRefreshKey: vi.fn(),
    triggerDataReload: vi.fn(),
  },
  dialogs: {
    setPaymentSuccess: vi.fn(),
    setPaymentError: vi.fn(),
    clearPaymentFeedback: vi.fn(),
    openCancelDialog: vi.fn(),
    resetCancelDialog: vi.fn(),
    openRefundDialog: vi.fn(),
    resetRefundDialog: vi.fn(),
    showHourlyStats: vi.fn(),
  },
  paymentModal: { closeModal: vi.fn(), openModal: vi.fn(), isOpen: false, selectedItem: null },
  paymentWidget: { closeModal: vi.fn(), openModal: vi.fn(), isOpen: false, selectedItem: null },
});

const renderActions = (deps: Deps, dialogValues: Record<string, unknown> = {}) =>
  renderHook(() =>
    useCashierActions({
      confirm: deps.confirm as unknown as (o: Record<string, unknown>) => Promise<boolean>,
      tI18n: (key: string) => key,
      paymentsApi: deps.paymentsApi as unknown as UsePaymentsReturn,
      worklist: deps.worklist as never,
      dialogs: deps.dialogs as never,
      dialogValues: {
        cancelPaymentContext: null,
        cancelReason: '',
        refundPaymentId: null,
        refundAmount: '',
        refundReason: '',
        ...dialogValues,
      } as never,
      paymentModal: deps.paymentModal as never,
      paymentWidget: deps.paymentWidget as never,
      selectedDate: '2026-08-30',
      exportSearch: 'patient:7', exportStatus: 'paid',
    }),
  );

beforeEach(() => {
  vi.clearAllMocks();
});

describe('useCashierActions (PR-UI-14-4)', () => {
  it('openPaymentWidget fails closed for grouped rows: error state + notify, widget not opened', () => {
    const deps = makeDeps();
    const { result } = renderActions(deps);
    result.current.openPaymentWidget({ can_create_grouped_payment: true } as never);
    expect(deps.dialogs.setPaymentError).toHaveBeenCalled();
    expect(notify.error).toHaveBeenCalled();
    expect(deps.paymentWidget.openModal).not.toHaveBeenCalled();
  });

  it('openPaymentWidget opens the widget for direct-payment rows and clears feedback', () => {
    const deps = makeDeps();
    const { result } = renderActions(deps);
    result.current.openPaymentWidget({ can_create_direct_payment: true } as never);
    expect(deps.paymentWidget.openModal).toHaveBeenCalled();
    expect(deps.dialogs.clearPaymentFeedback).toHaveBeenCalled();
    expect(deps.dialogs.setPaymentError).not.toHaveBeenCalled();
  });

  it('processPayment single-visit path calls createPayment with the resolved visit id', async () => {
    const deps = makeDeps();
    const { result } = renderActions(deps);
    await result.current.processPayment(
      { visit_id: 77, can_create_direct_payment: true },
      { amount: 150, method: 'cash', note: '' },
    );
    expect(deps.paymentsApi.createPayment).toHaveBeenCalledWith(expect.objectContaining({
      visit_id: 77,
      amount: 150,
      method: 'cash',
    }));
    expect(deps.paymentModal.closeModal).toHaveBeenCalled();
    expect(deps.worklist.setPendingPage).toHaveBeenCalledWith(1);
    expect(deps.worklist.bumpRefreshKey).toHaveBeenCalled();
    expect(notify.success).toHaveBeenCalled();
  });

  it('processPayment grouped path delegates to the backend grouped allocation', async () => {
    const deps = makeDeps();
    (createGroupedCashierPayment as ReturnType<typeof vi.fn>).mockResolvedValue({});
    const { result } = renderActions(deps);
    await result.current.processPayment(
      { can_create_grouped_payment: true, payment_visit_ids: [1, 2], patient_id: 5 },
      { amount: 200, method: 'card' },
    );
    expect(createGroupedCashierPayment).toHaveBeenCalled();
    expect(deps.paymentsApi.createPayment).not.toHaveBeenCalled();
    expect(notify.success).toHaveBeenCalled();
  });

  it('returns a busy refusal only to the submitting form and never retries automatically', async () => {
    const deps = makeDeps();
    const busy = 'Обращение занято, повторите оплату';
    deps.paymentsApi.createPayment.mockResolvedValue({ success: false, error: busy });
    const { result } = renderActions(deps);
    const message = await result.current.processPayment(
      { visit_id: 77, can_create_direct_payment: true },
      { amount: 10, method: 'cash' },
    );
    expect(message).toBe(busy);
    expect(deps.paymentsApi.createPayment).toHaveBeenCalledTimes(1);
    expect(deps.dialogs.setPaymentError).not.toHaveBeenCalled();
    expect(notify.error).not.toHaveBeenCalled();
    expect(deps.paymentModal.closeModal).not.toHaveBeenCalled();
  });

  it('returns a grouped refusal to the same form without retrying a different conflict', async () => {
    const deps = makeDeps();
    const detail = 'Состав счётов изменился';
    vi.mocked(createGroupedCashierPayment).mockRejectedValueOnce({ response: { status: 409, data: { detail } } });
    const { result } = renderActions(deps);
    const message = await result.current.processPayment(
      { can_create_grouped_payment: true, payment_visit_ids: [1, 2], patient_id: 5 },
      { amount: 200, method: 'cash' },
    );
    expect(message).toBe(detail);
    expect(createGroupedCashierPayment).toHaveBeenCalledTimes(1);
    expect(notify.error).not.toHaveBeenCalled();
    expect(deps.paymentModal.closeModal).not.toHaveBeenCalled();
  });

  // CSH-FE-008: the payment POST is not idempotent server-side, so the action
  // handler itself must be single-flight even when two callers race (the
  // modal button guard is defense layer 1; this hook is layer 2).
  it('processPayment is single-flight: a duplicate in-flight call does not re-POST (CSH-FE-008)', async () => {
    const deps = makeDeps();
    let resolveApi: (v: unknown) => void = () => {};
    deps.paymentsApi.createPayment.mockImplementation(
      () => new Promise((res) => { resolveApi = res; }),
    );
    const { result } = renderActions(deps);

    const first = result.current.processPayment(
      { visit_id: 77, can_create_direct_payment: true },
      { amount: 150, method: 'cash', note: '' },
    );
    // Second call while the first POST is still in flight.
    await result.current.processPayment(
      { visit_id: 77, can_create_direct_payment: true },
      { amount: 150, method: 'cash', note: '' },
    );

    expect(deps.paymentsApi.createPayment).toHaveBeenCalledTimes(1);
    expect(deps.dialogs.setPaymentError).not.toHaveBeenCalled();
    expect(notify.error).not.toHaveBeenCalled();

    resolveApi({ success: true });
    await first;

    // Guard released after settle: a new call goes through again.
    deps.paymentsApi.createPayment.mockResolvedValueOnce({ success: true });
    await result.current.processPayment(
      { visit_id: 77, can_create_direct_payment: true },
      { amount: 150, method: 'cash', note: '' },
    );
    expect(deps.paymentsApi.createPayment).toHaveBeenCalledTimes(2);
  });

  it('confirmPayment: missing id → error notify, no confirm dialog, no API call', async () => {
    const deps = makeDeps();
    const { result } = renderActions(deps);
    await result.current.confirmPayment(undefined);
    expect(notify.error).toHaveBeenCalled();
    expect(deps.confirm).not.toHaveBeenCalled();
    expect(deps.paymentsApi.confirmPayment).not.toHaveBeenCalled();
  });

  it('confirmPayment: declined confirm → no API call; accepted → API + refresh', async () => {
    const deps = makeDeps();
    deps.confirm.mockResolvedValueOnce(false);
    const { result } = renderActions(deps);
    await result.current.confirmPayment(9);
    expect(deps.paymentsApi.confirmPayment).not.toHaveBeenCalled();

    deps.confirm.mockResolvedValueOnce(true);
    await result.current.confirmPayment(9);
    expect(deps.paymentsApi.confirmPayment).toHaveBeenCalledWith(9);
    expect(deps.worklist.bumpRefreshKey).toHaveBeenCalled();
  });

  it('handleCancelPayment: short reason → warning, no API call', async () => {
    const deps = makeDeps();
    const { result } = renderActions(deps, { cancelPaymentContext: { id: 9 }, cancelReason: 'short' });
    await result.current.handleCancelPayment();
    expect(notify.warning).toHaveBeenCalled();
    expect(deps.paymentsApi.cancelPayment).not.toHaveBeenCalled();
  });

  it('handleCancelPayment: valid reason → API, dialog reset, full reload', async () => {
    const deps = makeDeps();
    const { result } = renderActions(deps, {
      cancelPaymentContext: { id: 9, patient: 'X', amount: 5 },
      cancelReason: 'достаточно длинная причина',
    });
    await result.current.handleCancelPayment();
    expect(deps.paymentsApi.cancelPayment).toHaveBeenCalledWith(9, 'достаточно длинная причина');
    expect(deps.dialogs.resetCancelDialog).toHaveBeenCalled();
    expect(deps.worklist.triggerDataReload).toHaveBeenCalled();
    expect(notify.info).toHaveBeenCalled();
  });

  it('handleRefund: missing fields → warning; success → reset + notify.success + reload', async () => {
    const deps = makeDeps();
    const { result } = renderActions(deps, { refundAmount: '', refundReason: '' });
    await result.current.handleRefund();
    expect(notify.warning).toHaveBeenCalled();
    expect(deps.paymentsApi.refundPayment).not.toHaveBeenCalled();

    const { result: r2 } = renderActions(deps, { refundPaymentId: 3, refundAmount: '50', refundReason: 'ok reason' });
    await r2.current.handleRefund();
    expect(deps.paymentsApi.refundPayment).toHaveBeenCalledWith(3, {
      whole_remaining: false, amount: '50', reason: 'ok reason', client_request_id: expect.any(String),
    });
    expect(deps.dialogs.resetRefundDialog).toHaveBeenCalled();
    expect(notify.success).toHaveBeenCalled();
    expect(deps.worklist.triggerDataReload).toHaveBeenCalled();
  });

  it('binds retries to the same service and distinguishes a new target', async () => {
    const deps = makeDeps();
    const request = vi.mocked(deps.paymentsApi.refundPayment);
    request.mockResolvedValueOnce({ success: false, error: 'interrupted' });
    const { result } = renderActions(deps, { refundPaymentId: 4, refundAmount: '5', refundReason: 'test' });
    await result.current.handleRefund({ visit_service_id: 7 });
    await result.current.handleRefund({ visit_service_id: 7 });
    await result.current.handleRefund({ whole_remaining: true });
    expect(request.mock.calls[1]).toEqual(request.mock.calls[0]);
    expect(request.mock.calls[0][1]).toMatchObject({ visit_service_id: 7, whole_remaining: false, amount: '5' });
    expect(request.mock.calls[2][1]).toMatchObject({ whole_remaining: true });
    expect(request.mock.calls[2][1].client_request_id).not.toBe(request.mock.calls[0][1].client_request_id);
  });

  it('keeps an uncertain partial refund key across equivalent amount spellings until success', async () => {
    const deps = makeDeps();
    const request = vi.mocked(deps.paymentsApi.refundPayment);
    request.mockResolvedValueOnce({ success: false, error: 'interrupted' })
      .mockResolvedValueOnce({ success: false, error: 'interrupted' });
    const dialog = { refundPaymentId: 4, refundAmount: '10.00', refundReason: 'SYNTHETIC' };
    const { result, rerender } = renderActions(deps, dialog);
    for (const amount of ['10.00', '10.01', '0010', '10.0']) {
      dialog.refundAmount = amount;
      rerender();
      await act(async () => { await result.current.handleRefund({ visit_service_id: 7 }); });
    }
    const [original, changed, retry, next] = request.mock.calls.map(([, payload]) => payload.client_request_id);
    expect(original).toBeTruthy();
    expect(retry).toBe(original);
    expect(changed).not.toBe(original);
    expect(next).not.toBe(original);
  });

  it('handleRefund keeps the operation key on retry and prevents overlapping submissions', async () => {
    const deps = makeDeps();
    const request = vi.mocked(deps.paymentsApi.refundPayment);
    request.mockResolvedValueOnce({ success: false, error: 'SYNTHETIC connection interrupted' });
    const { result } = renderActions(deps, { refundPaymentId: 4, refundAmount: '1.25', refundReason: 'ok reason' });

    await act(async () => { await Promise.all([result.current.handleRefund(), result.current.handleRefund()]); });
    expect(request).toHaveBeenCalledTimes(1);
    await act(async () => { await result.current.handleRefund(); });
    expect(request).toHaveBeenCalledTimes(2);
    expect(request.mock.calls[1]).toEqual(request.mock.calls[0]);
    expect(deps.dialogs.resetRefundDialog).toHaveBeenCalledTimes(1);
  });

  it.each([
    { id: 5, status: 'paid' },
    { id: 6, total_amount: 0, amount: 90000 },
    { id: 7, amount: 90000, status: 'pending' },
  ])('requests authoritative PDF instead of building client-row receipt ($id)', async (row) => {
    const deps = makeDeps();
    deps.paymentsApi.getReceipt.mockResolvedValueOnce({ success: true, delivery: 'preview' });
    const { result } = renderActions(deps);
    await result.current.handlePrintReceipt(row as CashierPaymentRow);
    expect(deps.paymentsApi.getReceipt).toHaveBeenCalledExactlyOnceWith(row.id, { preview: true });
    expect(printPanelReceiptInBrowser).not.toHaveBeenCalled();
    expect(notify.success).toHaveBeenCalledWith('cashier.print_dialog_opened');
  });

  it('requires an exact member of a grouped row; never prints the first ID as aggregate', async () => {
    const deps = makeDeps();
    const { result } = renderActions(deps);
    await result.current.handlePrintReceipt({ id: 1, grouped_payments: [7, 8], total_amount: 60 });
    expect(deps.paymentsApi.getReceipt).not.toHaveBeenCalled();
    expect(printPanelReceiptInBrowser).not.toHaveBeenCalled();
    expect(notify.error).toHaveBeenCalled();
    deps.paymentsApi.getReceipt.mockResolvedValueOnce({ success: true, delivery: 'download' });
    await result.current.handlePrintReceipt(8);
    expect(deps.paymentsApi.getReceipt).toHaveBeenCalledExactlyOnceWith(8, { preview: true });
    expect(notify.warning).toHaveBeenCalledWith('cashier.print_dialog_failed');
  });

  it('never substitutes a local receipt when canonical PDF is unavailable', async () => {
    const deps = makeDeps();
    deps.paymentsApi.getReceipt.mockResolvedValueOnce({ success: false, error: 'SYNTHETIC receipt unavailable' });
    const { result } = renderActions(deps);
    await result.current.handlePrintReceipt({ id: 8, total_amount: 10 });
    expect(printPanelReceiptInBrowser).not.toHaveBeenCalled();
    expect(deps.paymentsApi.getReceipt).toHaveBeenCalledExactlyOnceWith(8, { preview: true });
    expect(notify.success).not.toHaveBeenCalled();
    expect(notify.error).toHaveBeenCalled();
  });

  it('does not create a second receipt request while one preview is pending', async () => {
    const deps = makeDeps();
    let release!: (value: { success: boolean; delivery: 'preview' }) => void;
    deps.paymentsApi.getReceipt.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    const { result } = renderActions(deps);
    const first = result.current.handlePrintReceipt(8);
    await result.current.handlePrintReceipt(9);
    expect(deps.paymentsApi.getReceipt).toHaveBeenCalledExactlyOnceWith(8, { preview: true });
    release({ success: true, delivery: 'preview' });
    await first;
  });

  it('handlePrintReceipt: no resolvable id → error notify', async () => {
    const deps = makeDeps();
    const { result } = renderActions(deps);
    await result.current.handlePrintReceipt(null);
    expect(notify.error).toHaveBeenCalled();
  });

  it('exportToCSV: failed export → error notify', async () => {
    const deps = makeDeps();
    deps.paymentsApi.exportPayments.mockResolvedValue({ success: false, error: 'boom' });
    const { result } = renderActions(deps);
    await result.current.exportToCSV();
    expect(deps.paymentsApi.exportPayments).toHaveBeenCalledWith({
      date_from: '2026-08-30', date_to: '2026-08-30', search: 'patient:7', status: 'paid',
    });
    expect(notify.error).toHaveBeenCalled();
  });

  it('loadHourlyStats: success → showHourlyStats with data', async () => {
    const deps = makeDeps();
    const { result } = renderActions(deps);
    await result.current.loadHourlyStats();
    expect(deps.dialogs.showHourlyStats).toHaveBeenCalledWith([{ hour: 9 }]);
  });

  it('openCancelDialog builds the context with id/patient/amount fallbacks', () => {
    const deps = makeDeps();
    const { result } = renderActions(deps);
    result.current.openCancelDialog({
      id: 11,
      patient_name: 'Иванов И.',
      amount: 70,
    } as CashierPaymentRow);
    expect(deps.dialogs.openCancelDialog).toHaveBeenCalledWith({
      id: 11,
      patient: 'Иванов И.',
      amount: 70,
    });
  });

  it('processingAction guards flow through state (anti-double-click)', async () => {
    const deps = makeDeps();
    let resolveApi: (v: unknown) => void = () => {};
    deps.paymentsApi.confirmPayment.mockImplementation(
      () => new Promise((res) => { resolveApi = res; }),
    );
    const { result } = renderActions(deps);
    deps.confirm.mockResolvedValueOnce(true);
    const promise = result.current.confirmPayment(9);
    await waitFor(() => expect(result.current.processingAction).toEqual({ type: 'confirm', id: 9 }));
    resolveApi({ success: true });
    await promise;
    await waitFor(() => expect(result.current.processingAction).toBeNull());
  });
});

describe('useCashierActions — client_request_id forwarding (issue 3859)', () => {
  // CSH-FE-008 remainder: the server-side idempotency key generated by
  // CashPaymentModal (one UUID per modal session) must reach BOTH payment
  // POST bodies. Losing it here re-opens the network-loss double-charge
  // window the backend dedup anchor is built to close.
  it('forwards client_request_id into the single-visit createPayment body', async () => {
    const deps = makeDeps();
    const { result } = renderActions(deps);
    await result.current.processPayment(
      { visit_id: 77, can_create_direct_payment: true },
      { amount: 150, method: 'cash', note: '', client_request_id: '0f0e0d0c-1b2a-4567-890a-bcdef0123456' },
    );
    expect(deps.paymentsApi.createPayment).toHaveBeenCalledWith(expect.objectContaining({
      visit_id: 77,
      client_request_id: '0f0e0d0c-1b2a-4567-890a-bcdef0123456',
    }));
  });

  it('forwards client_request_id into the grouped allocation payload', async () => {
    const deps = makeDeps();
    (createGroupedCashierPayment as ReturnType<typeof vi.fn>).mockResolvedValue({});
    const { result } = renderActions(deps);
    await result.current.processPayment(
      { can_create_grouped_payment: true, payment_visit_ids: [1, 2], patient_id: 5 },
      { amount: 200, method: 'card', client_request_id: '0f0e0d0c-1b2a-4567-890a-bcdef0123457' },
    );
    expect(createGroupedCashierPayment).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        client_request_id: '0f0e0d0c-1b2a-4567-890a-bcdef0123457',
      }),
    );
  });

  it('omits the field when the caller has no key (legacy callers stay compatible)', async () => {
    const deps = makeDeps();
    const { result } = renderActions(deps);
    await result.current.processPayment(
      { visit_id: 77, can_create_direct_payment: true },
      { amount: 150, method: 'cash', note: '' },
    );
    const body = (deps.paymentsApi.createPayment as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(body).not.toHaveProperty('client_request_id');
  });
});

describe('useCashierActions — lost partial payment', () => {
  const row = { visit_id: 77, patient_id: 45, can_create_direct_payment: true };
  const tender = { amount: 10, method: 'cash', client_request_id: 'd9d5124e-95de-43bd-9db3-35154012afd2' };

  it('keeps a pending intent per patient across modal close, refuses replacements, reuses the key on explicit retry', async () => {
    const deps = makeDeps();
    deps.paymentModal.selectedItem = row;
    deps.paymentsApi.createPayment.mockResolvedValueOnce({ success: false, outcomeUnknown: true });
    const { result, rerender } = renderActions(deps);
    await act(async () => { await result.current.processPayment(row, tender); });
    const original = result.current.recovery;
    expect(original?.payment).toEqual(tender);
    deps.paymentModal.selectedItem = null;
    rerender();
    expect(result.current.recovery).toBeUndefined();
    deps.paymentModal.selectedItem = { ...row, patient_id: 46 };
    rerender();
    expect(result.current.recovery).toBeUndefined();
    deps.paymentModal.selectedItem = { ...row, patient_id: '45' };
    rerender();
    expect(result.current.recovery).toBe(original);
    result.current.openPaymentWidget(row as never);
    expect(deps.paymentWidget.openModal).not.toHaveBeenCalled();
    await act(async () => {
      await result.current.processPayment(row, { ...tender, client_request_id: 'changed' });
      await result.current.processPayment({ ...row, visit_id: 78 }, original?.payment);
    });
    expect(deps.paymentsApi.createPayment).toHaveBeenCalledTimes(1);
    await act(async () => { await result.current.processPayment(row, original?.payment); });
    expect(deps.paymentsApi.createPayment).toHaveBeenCalledTimes(2);
    expect(deps.paymentsApi.createPayment.mock.calls[1]).toEqual(deps.paymentsApi.createPayment.mock.calls[0]);
    expect(deps.paymentsApi.createPayment).toHaveBeenCalledWith(expect.objectContaining({
      ...tender, patient_id: 45, visit_id: 77,
    }));
    expect(result.current.recovery).toBeUndefined();
  });

  it('refreshes a confirmed grouped payment without another submission', async () => {
    const deps = makeDeps();
    const grouped = { patient_id: 45, visit_ids: [77, 78], can_create_grouped_payment: true };
    deps.paymentModal.selectedItem = grouped;
    vi.mocked(createGroupedCashierPayment).mockRejectedValueOnce(new Error('lost response'));
    const { result } = renderActions(deps);
    await act(async () => { await result.current.processPayment(grouped, tender); });
    const original = result.current.recovery;
    expect(original).toMatchObject({ grouped: true, visitIds: [77, 78], patientId: 45 });
    if (!original) throw new Error('Missing pending payment');
    act(() => result.current.receiptConfirmed(original));
    expect(result.current.recovery).toBeUndefined();
    expect(deps.paymentModal.closeModal).toHaveBeenCalledOnce();
    expect(deps.worklist.bumpRefreshKey).toHaveBeenCalledOnce();
    expect(createGroupedCashierPayment).toHaveBeenCalledOnce();
  });
});
