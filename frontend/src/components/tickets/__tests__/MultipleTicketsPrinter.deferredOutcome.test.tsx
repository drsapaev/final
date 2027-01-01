/**
 * Real MultipleTicketsPrinter + panelPrint + printWindow. Only settings
 * transport and the native popup are fake; a deferred success is not mocked.
 * A native print() stub counts invocations, not physical paper delivery.
 */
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

describe('MultipleTicketsPrinter — deferred popup outcome', () => {
  it('closing the prepared popup before native invocation does not claim all tickets printed or remove retry', async () => {
    const popup = makeDeferredPopup();
    const open = vi.spyOn(window, 'open').mockReturnValue(popup as unknown as Window);
    const onAllPrinted = vi.fn();
    render(<MultipleTicketsPrinter tickets={tickets} onClose={vi.fn()} onAllPrinted={onAllPrinted} />);

    await beginBatch();
    expect(open).toHaveBeenCalledTimes(1);
    expect(popup.document.write).toHaveBeenCalledTimes(2);
    expect(popup.document.write.mock.calls[1][0]).toContain('№11');
    expect(popup.document.write.mock.calls[1][0]).toContain('№12');
    expect(popup.onload).toEqual(expect.any(Function));
    expect(popup.print).not.toHaveBeenCalled();
    expect(screen.queryByText('misc.mtp_vse_talony_napechatany')).not.toBeInTheDocument();
    expect(onAllPrinted).not.toHaveBeenCalled();

    // Simulate closing the real prepared popup before onload/fallback.
    popup.closed = true;
    await act(async () => { await vi.advanceTimersByTimeAsync(300); });
    expect(popup.print).not.toHaveBeenCalled();

    // Translation keys correspond to «Напечатан» and
    // «Все талоны напечатаны» on this baseline. Neither is true.
    expect(screen.queryByText('misc.mtp_vse_talony_napechatany')).not.toBeInTheDocument();
    expect(screen.queryAllByText('misc.mtp_napechatan')).toHaveLength(0);
    expect(onAllPrinted).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: /Печать всех/ })).toBeEnabled();
  });

  it('single cancelled popup leaves ticket eligible for an intentional retry', async () => {
    const first = makeDeferredPopup();
    const second = makeDeferredPopup();
    const open = vi.spyOn(window, 'open')
      .mockReturnValueOnce(first as unknown as Window)
      .mockReturnValueOnce(second as unknown as Window);
    const onAllPrinted = vi.fn();
    render(<MultipleTicketsPrinter tickets={[tickets[0]]} onClose={vi.fn()} onAllPrinted={onAllPrinted} />);

    const pressSingle = () => fireEvent.click(screen.getByRole('button', { name: 'misc.mtp_pechat_2' }));
    pressSingle();
    await act(async () => { await Promise.resolve(); });
    expect(first.onload).toEqual(expect.any(Function));
    expect(first.print).not.toHaveBeenCalled();
    expect(screen.queryByText('misc.mtp_napechatan')).not.toBeInTheDocument();
    first.closed = true;
    await act(async () => { await vi.advanceTimersByTimeAsync(300); });
    expect(first.print).not.toHaveBeenCalled();
    expect(onAllPrinted).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'misc.mtp_pechat_2' })).toBeEnabled();

    pressSingle();
    await act(async () => { await Promise.resolve(); });
    expect(second.onload).toEqual(expect.any(Function));
    const onload = second.onload;
    await act(async () => { onload?.(); });
    await act(async () => { await vi.advanceTimersByTimeAsync(300); });
    expect(second.print).toHaveBeenCalledTimes(1);
    expect(open).toHaveBeenCalledTimes(2);
    expect(screen.getByText('misc.mtp_napechatan')).toBeInTheDocument();
  });

  it('control: a ready deferred popup invokes native print only once, even after the fallback deadline', async () => {
    const popup = makeDeferredPopup();
    vi.spyOn(window, 'open').mockReturnValue(popup as unknown as Window);
    const onAllPrinted = vi.fn();
    render(<MultipleTicketsPrinter tickets={tickets} onClose={vi.fn()} onAllPrinted={onAllPrinted} />);

    await beginBatch();
    expect(popup.print).not.toHaveBeenCalled();
    const onload = popup.onload;
    expect(onload).toEqual(expect.any(Function));
    expect(onAllPrinted).not.toHaveBeenCalled();
    await act(async () => { onload?.(); });
    await act(async () => { await vi.advanceTimersByTimeAsync(300); });

    expect(popup.print).toHaveBeenCalledTimes(1);
    expect(popup.close).toHaveBeenCalledTimes(1);
    expect(onAllPrinted).toHaveBeenCalledTimes(1);
    // The positive control is invocation, not a claim of paper delivery.
  });
});
