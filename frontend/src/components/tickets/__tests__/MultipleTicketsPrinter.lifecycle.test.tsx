/**
 * Real MultipleTicketsPrinter + panelPrint + printWindow. Only settings
 * transport and the native popup are fake; a deferred success is not mocked.
 * Lifecycle-specific coverage; a print() stub counts invocations only.
 */
import { useState } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../i18n/useTranslation', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
  }),
}));

vi.mock('../../../api/adminSettings', () => ({
  fetchClinicSettings: vi.fn(),
}));

vi.mock('../../../api/ticketPrintSettings', async () => {
  const actual = await vi.importActual<typeof import('../../../api/ticketPrintSettings')>(
    '../../../api/ticketPrintSettings',
  );
  return { ...actual, fetchTicketPrintSettings: vi.fn() };
});

import { fetchClinicSettings } from '../../../api/adminSettings';
import { fetchTicketPrintSettings, TICKET_PRINT_SETTINGS_DEFAULTS } from '../../../api/ticketPrintSettings';
import MultipleTicketsPrinter from '../MultipleTicketsPrinter';

const tickets = [
  { queue_id: 'q1', queue_number: 11, patient_name: 'Synthetic A' },
  { queue_id: 'q2', queue_number: 12, patient_name: 'Synthetic B' },
];

function makeDeferredPopup() {
  const popup = {
    closed: false,
    onload: null as (() => void) | null,
    document: {
      open: vi.fn(),
      write: vi.fn(),
      close: vi.fn(),
      readyState: 'loading',
    },
    focus: vi.fn(),
    print: vi.fn(),
    close: vi.fn(() => { popup.closed = true; }),
  };
  return popup;
}

async function beginBatch() {
  fireEvent.click(screen.getByRole('button', { name: /Печать всех/ }));
  // React creates each next countdown timer in an effect, so advance
  // one second at a time. Stop before the 300ms print fallback.
  for (let i = 0; i < 5; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
  }
  await act(async () => { await Promise.resolve(); });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.mocked(fetchClinicSettings).mockReset().mockResolvedValue([]);
  vi.mocked(fetchTicketPrintSettings).mockReset().mockResolvedValue({ ...TICKET_PRINT_SETTINGS_DEFAULTS });
});

afterEach(() => {
  cleanup();
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function ReopenHarness({ onAllPrinted }: { onAllPrinted: () => void }) {
  const [visible, setVisible] = useState(true);
  return visible
    ? <MultipleTicketsPrinter tickets={tickets} onClose={() => setVisible(false)} onAllPrinted={onAllPrinted} />
    : <button onClick={() => setVisible(true)}>Reopen printer</button>;
}

describe('MultipleTicketsPrinter — lifecycle of an in-flight print', () => {
  it('closing the printer during countdown closes the owned placeholder and cancels the countdown', async () => {
    const popup = makeDeferredPopup();
    vi.spyOn(window, 'open').mockReturnValue(popup as unknown as Window);
    const onAllPrinted = vi.fn();
    render(<ReopenHarness onAllPrinted={onAllPrinted} />);

    fireEvent.click(screen.getByRole('button', { name: /Печать всех/ }));
    expect(popup.document.write).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'Close tickets printer' }));
    await act(async () => { await vi.advanceTimersByTimeAsync(6000); });

    expect(popup.print).not.toHaveBeenCalled();
    expect(onAllPrinted).not.toHaveBeenCalled();
    expect(popup.close).toHaveBeenCalledTimes(1);
    expect(popup.closed).toBe(true);
  });

  it('closing and reopening with the same keys cannot let the old deferred popup print or acknowledge the new instance', async () => {
    const oldPopup = makeDeferredPopup();
    const newPopup = makeDeferredPopup();
    const open = vi.spyOn(window, 'open')
      .mockReturnValueOnce(oldPopup as unknown as Window)
      .mockReturnValueOnce(newPopup as unknown as Window);
    const onAllPrinted = vi.fn();
    render(<ReopenHarness onAllPrinted={onAllPrinted} />);

    await beginBatch();
    const lateOldLoad = oldPopup.onload;
    expect(lateOldLoad).toEqual(expect.any(Function));
    expect(oldPopup.print).not.toHaveBeenCalled();
    expect(onAllPrinted).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Close tickets printer' }));
    fireEvent.click(screen.getByRole('button', { name: 'Reopen printer' }));

    // Simulate an already-queued load from the old popup, even if its
    // handler was detached during cleanup. The reopened same keys do
    // not make the old operation valid.
    await act(async () => { lateOldLoad?.(); });
    await act(async () => { await vi.advanceTimersByTimeAsync(300); });
    expect(oldPopup.print).not.toHaveBeenCalled();
    expect(onAllPrinted).not.toHaveBeenCalled();
    expect(oldPopup.closed).toBe(true);
    expect(screen.getByRole('button', { name: /Печать всех/ })).toBeEnabled();

    await beginBatch();
    const newLoad = newPopup.onload;
    expect(newLoad).toEqual(expect.any(Function));
    await act(async () => { newLoad?.(); });
    await act(async () => { await vi.advanceTimersByTimeAsync(300); });
    expect(newPopup.print).toHaveBeenCalledTimes(1);
    expect(onAllPrinted).toHaveBeenCalledTimes(1);
    expect(open).toHaveBeenCalledTimes(2);
  });

  it('closing during outstanding settings preparation cannot resurrect or print the old popup', async () => {
    let completeSettings: ((value: typeof TICKET_PRINT_SETTINGS_DEFAULTS) => void) | undefined;
    vi.mocked(fetchTicketPrintSettings).mockImplementationOnce(() => new Promise((resolve) => {
      completeSettings = resolve;
    }));
    const popup = makeDeferredPopup();
    vi.spyOn(window, 'open').mockReturnValue(popup as unknown as Window);
    const onAllPrinted = vi.fn();
    render(<ReopenHarness onAllPrinted={onAllPrinted} />);

    await beginBatch();
    expect(completeSettings).toEqual(expect.any(Function));
    expect(popup.document.write).toHaveBeenCalledTimes(1); // only placeholder
    fireEvent.click(screen.getByRole('button', { name: 'Close tickets printer' }));
    fireEvent.click(screen.getByRole('button', { name: 'Reopen printer' }));

    await act(async () => { completeSettings?.({ ...TICKET_PRINT_SETTINGS_DEFAULTS }); });
    await act(async () => { await vi.advanceTimersByTimeAsync(300); });
    expect(popup.document.write).toHaveBeenCalledTimes(1);
    expect(popup.print).not.toHaveBeenCalled();
    expect(onAllPrinted).not.toHaveBeenCalled();
    expect(popup.closed).toBe(true);
  });

  it('control: a changed mounted ticket set must not be acknowledged by completion of the old set', async () => {
    const oldPopup = makeDeferredPopup();
    vi.spyOn(window, 'open').mockReturnValue(oldPopup as unknown as Window);
    const onAllPrinted = vi.fn();
    const onClose = vi.fn();
    const view = render(<MultipleTicketsPrinter tickets={tickets} onClose={onClose} onAllPrinted={onAllPrinted} />);
    await beginBatch();
    const oldLoad = oldPopup.onload;
    expect(oldLoad).toEqual(expect.any(Function));

    const changed = [{ queue_id: 'other', queue_number: 21, patient_name: 'Synthetic C' }];
    view.rerender(<MultipleTicketsPrinter tickets={changed} onClose={onClose} onAllPrinted={onAllPrinted} />);
    await act(async () => { oldLoad?.(); });
    await act(async () => { await vi.advanceTimersByTimeAsync(300); });

    // The original source was removed, so the queued invocation must
    // no longer execute. An addition-only refresh remains a separate
    // positive control in MultipleTicketsPrinter.printedState.test.tsx.
    expect(oldPopup.print).not.toHaveBeenCalled();
    expect(oldPopup.closed).toBe(true);
    expect(onAllPrinted).not.toHaveBeenCalled();
    expect(screen.queryByText('misc.mtp_vse_talony_napechatany')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Печать всех/ })).toBeEnabled();
  });

  it('replacing an explicit source entry with the same queue key cannot let the old operation finish', async () => {
    const oldPopup = makeDeferredPopup();
    vi.spyOn(window, 'open').mockReturnValue(oldPopup as unknown as Window);
    const onAllPrinted = vi.fn();
    const onClose = vi.fn();
    const original = [{ ...tickets[0], queue_entry_id: 100, visit_id: 200 }];
    const replacement = [{ ...tickets[0], queue_entry_id: 101, visit_id: 201 }];
    const view = render(<MultipleTicketsPrinter tickets={original} onClose={onClose} onAllPrinted={onAllPrinted} />);
    await beginBatch();
    const oldLoad = oldPopup.onload;
    expect(oldLoad).toEqual(expect.any(Function));

    view.rerender(<MultipleTicketsPrinter tickets={replacement} onClose={onClose} onAllPrinted={onAllPrinted} />);
    await act(async () => { oldLoad?.(); });
    await act(async () => { await vi.advanceTimersByTimeAsync(300); });
    expect(oldPopup.print).not.toHaveBeenCalled();
    expect(oldPopup.closed).toBe(true);
    expect(onAllPrinted).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: /Печать всех/ })).toBeEnabled();
  });
});
