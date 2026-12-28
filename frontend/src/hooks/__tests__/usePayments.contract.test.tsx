import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { act, renderHook } from '@testing-library/react';

import { usePayments } from '../usePayments';

const api = vi.hoisted(() => ({
  get: vi.fn(),
  post: vi.fn(),
}));

vi.mock('../../api/client', () => ({ api }));

vi.mock('../../utils/logger', () => ({
  default: {
    error: vi.fn(),
    warn: vi.fn(),
    info: vi.fn(),
    log: vi.fn(),
    debug: vi.fn(),
  },
}));

// Cast api through unknown so we can call vitest mock methods on its
// members (the hoisted stub is replaced at runtime; the static type
// doesn't include mockResolvedValueOnce).
const apiMock = api as unknown as {
  get: ReturnType<typeof vi.fn>;
  post: ReturnType<typeof vi.fn>;
};

describe('usePayments cashier payment history contract', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('exports the search and status that scope the history', async () => {
    apiMock.get.mockRejectedValueOnce(new Error('offline'));
    const { result } = renderHook(() => usePayments());
    await act(async () => {
      await result.current.exportPayments({ search: 'patient:9', status: 'paid' });
    });
    expect(api.get).toHaveBeenCalledWith('/cashier/payments/export', {
      params: { search: 'patient:9', status: 'paid' }, responseType: 'blob',
    });
  });

  it('passes the backend status query alias for payment history filters', async () => {
    apiMock.get.mockResolvedValueOnce({
      data: {
        items: [],
        total: 0,
        page: 1,
        size: 20,
        pages: 0,
      },
    });

    const { result } = renderHook(() => usePayments());

    await act(async () => {
      await result.current.getPayments({
        date_from: '2026-05-01',
        date_to: '2026-05-25',
        page: 2,
        search: 'Karimov',
        status: 'refunded',
      });
    });

    expect(apiMock.get).toHaveBeenCalledWith('/cashier/payments', {
      params: {
        page: 2,
        size: 20,
        date_from: '2026-05-01',
        date_to: '2026-05-25',
        search: 'Karimov',
        status: 'refunded',
      },
    });
  });
});


describe('canonical cashier receipt delivery', () => {
  const fakePdf = (prefix = '%PDF-') => {
    const blob = new Blob([prefix], { type: 'application/pdf' });
    // jsdom Blob does not implement text() on every supported test runner.
    vi.spyOn(blob, 'slice').mockReturnValue({ text: async () => prefix } as Blob);
    return blob;
  };
  const createObjectURL = vi.fn(() => 'blob:synthetic-receipt');
  const revokeObjectURL = vi.fn();
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.stubGlobal('URL', Object.assign(class extends URL {}, { createObjectURL, revokeObjectURL }));
  });
  afterEach(() => {
    vi.runOnlyPendingTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });
  it('opens the PDF preview synchronously and navigates only after exact server response', async () => {
    const replace = vi.fn();
    const target = { closed: false, opener: window, location: { replace }, close: vi.fn() };
    const open = vi.spyOn(window, 'open').mockReturnValue(target as unknown as Window);
    let resolveResponse!: (value: {data: Blob}) => void;
    apiMock.get.mockImplementationOnce(() => new Promise(resolve => { resolveResponse = resolve; }));
    const { result } = renderHook(() => usePayments());
    const pending = result.current.getReceipt(201, { preview: true });
    expect(open).toHaveBeenCalledTimes(1);
    expect(replace).not.toHaveBeenCalled();
    expect(apiMock.get).toHaveBeenCalledWith('/cashier/payments/201/receipt', { responseType: 'blob' });
    resolveResponse({ data: fakePdf() });
    await expect(pending).resolves.toEqual({ success: true, delivery: 'preview' });
    expect(target.opener).toBeNull();
    expect(replace).toHaveBeenCalledWith('blob:synthetic-receipt');
    expect(revokeObjectURL).not.toHaveBeenCalled();
    target.closed = true;
    await vi.advanceTimersByTimeAsync(1000);
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:synthetic-receipt');
  });
  it('downloads the server PDF when preview is blocked, without claiming print success', async () => {
    vi.spyOn(window, 'open').mockReturnValue(null);
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    apiMock.get.mockResolvedValueOnce({ data: fakePdf() });
    const { result } = renderHook(() => usePayments());
    await expect(result.current.getReceipt(202, { preview: true })).resolves.toEqual({ success: true, delivery: 'download' });
    expect(click).toHaveBeenCalledTimes(1);
  });
  it('closes the blank window on non-PDF response or rejected receipt', async () => {
    const replace = vi.fn();
    const target = { closed: false, opener: window, location: { replace }, close: vi.fn() };
    vi.spyOn(window, 'open').mockReturnValue(target as unknown as Window);
    const { result } = renderHook(() => usePayments());
    apiMock.get.mockResolvedValueOnce({ data: fakePdf('<html') });
    await expect(result.current.getReceipt(203, { preview: true })).resolves.toMatchObject({ success: false });
    apiMock.get.mockRejectedValueOnce(new Error('SYNTHETIC unavailable'));
    await expect(result.current.getReceipt(203, { preview: true })).resolves.toMatchObject({ success: false });
    expect(target.close).toHaveBeenCalledTimes(2);
    expect(replace).not.toHaveBeenCalled();
    expect(createObjectURL).not.toHaveBeenCalled();
  });
});
