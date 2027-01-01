import { afterEach, describe, expect, it, vi } from 'vitest';
import { finalizePrintableWindow } from '../printWindow';

const logger = { log: () => {}, warn: () => {} };
function fakeWindow() {
  const popup = {
    closed: false,
    onload: null as (() => void) | null,
    document: { readyState: 'loading', open: () => {}, write: () => {}, close: () => {} },
    focus: vi.fn(),
    // Native print returns void both after OK and Cancel. This mock only
    // models return from a dialog, not a successful physical print.
    print: vi.fn(() => undefined),
    close: vi.fn(),
  };
  return { popup, win: popup as unknown as Window };
}

describe('existing untracked printable window resource cleanup', () => {
  afterEach(() => vi.useRealTimers());

  it('releases its deferred fallback and handler when load wins and native print returns', () => {
    vi.useFakeTimers();
    const { popup, win } = fakeWindow();
    expect(finalizePrintableWindow(win, '<html></html>', logger)).toEqual({
      opened: true, printInvoked: false, deferred: true,
    });
    expect(vi.getTimerCount()).toBe(1);
    const load = popup.onload;
    load?.();
    expect(popup.print).toHaveBeenCalledTimes(1);
    expect(popup.close).toHaveBeenCalledTimes(1);
    expect(popup.onload).toBe(null);
    expect(vi.getTimerCount()).toBe(0);
    load?.();
    vi.runAllTimers();
    expect(popup.print).toHaveBeenCalledTimes(1);
  });

  it('releases its handler if the timeout wins and does not print a second time on a late load', () => {
    vi.useFakeTimers();
    const { popup, win } = fakeWindow();
    finalizePrintableWindow(win, '<html></html>', logger);
    const load = popup.onload;
    vi.advanceTimersByTime(300);
    expect(popup.print).toHaveBeenCalledTimes(1);
    expect(popup.close).toHaveBeenCalledTimes(1);
    expect(popup.onload).toBe(null);
    expect(vi.getTimerCount()).toBe(0);
    load?.();
    expect(popup.print).toHaveBeenCalledTimes(1);
  });

  it('does not print a window already closed before its deferred callback and releases fallback', () => {
    vi.useFakeTimers();
    const { popup, win } = fakeWindow();
    finalizePrintableWindow(win, '<html></html>', logger);
    popup.closed = true;
    popup.onload?.();
    expect(popup.print).not.toHaveBeenCalled();
    expect(popup.close).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('leaves an unrelated replacement onload handler intact', () => {
    vi.useFakeTimers();
    const { popup, win } = fakeWindow();
    finalizePrintableWindow(win, '<html></html>', logger);
    const other = vi.fn();
    popup.onload = other;
    vi.advanceTimersByTime(300);
    expect(popup.onload).toBe(other);
    expect(popup.print).toHaveBeenCalledTimes(1);
  });
});
