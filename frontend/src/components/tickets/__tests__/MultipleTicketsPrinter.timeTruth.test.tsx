import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../i18n/useTranslation', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('../../../api/adminSettings', () => ({
  fetchClinicSettings: vi.fn(async () => [{ key: 'clinic_timezone', value: 'Asia/Dubai' }]),
}));
vi.mock('../../../api/ticketPrintSettings', async () => {
  const actual = await vi.importActual<typeof import('../../../api/ticketPrintSettings')>('../../../api/ticketPrintSettings');
  return {
    ...actual,
    fetchTicketPrintSettings: vi.fn(async () => ({
      ...actual.TICKET_PRINT_SETTINGS_DEFAULTS,
      show_price: true,
      show_qr_code: true,
    })),
  };
});

import MultipleTicketsPrinter from '../MultipleTicketsPrinter';

const tickets = [
  { queue_id: 10, queue_number: 11, queue_name: 'ECG', cabinet: '6', visit_date: '2027-01-02', visit_time: '09:30', service_price: 83000 },
  { queue_id: 20, queue_number: 12, queue_name: 'Lab', cabinet: '9', visit_date: '2027-01-02', visit_time: '14:15', qr_payload: 'SYNTHETIC-QR', service_price: 55000 },
  { queue_id: 20, queue_number: 13, queue_name: 'Lab', cabinet: '9', queue_time: '2027-01-02T10:05:00+05:00', service_price: 0 },
];

const openMock = vi.fn();
let written: string[];
let print: ReturnType<typeof vi.fn>;

const pages = () => Array.from(new DOMParser().parseFromString(written.at(-1) ?? '', 'text/html').querySelectorAll('.ticket-page'));
const checkTicket = (page: Element, number: number, label: string, time: string, cabinet: string, price: string) => {
  expect(page.querySelector('.queue-number')?.textContent).toBe(`Очередь №${number}`);
  expect(page.textContent).toContain(`${label}: ${time}`);
  expect(page.textContent).toContain(`Кабинет: ${cabinet}`);
  expect(page.textContent?.replace(/\s/g, ' ')).toContain(`Цена: ${price} UZS`);
};

beforeEach(() => {
  vi.useFakeTimers();
  written = [];
  print = vi.fn();
  openMock.mockReset().mockImplementation(() => ({
    closed: false,
    document: { open: vi.fn(), write: (html: string) => written.push(html), close: vi.fn(), readyState: 'complete' },
    focus: vi.fn(),
    print,
    close: vi.fn(),
  }));
  vi.stubGlobal('open', openMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('MultipleTicketsPrinter — actual ticket renderer preserves source times', () => {
  it('single-ticket button keeps its own appointment time and charge', async () => {
    const { container } = render(<MultipleTicketsPrinter tickets={tickets} onClose={() => {}} />);
    expect(container.querySelectorAll('.ticket-card .visit-info')[1].textContent).toBe('02.01.2027 • 14:15');
    fireEvent.click(container.querySelectorAll('button.print-single-btn')[1]);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(openMock).toHaveBeenCalledTimes(1);
    expect(print).toHaveBeenCalledTimes(1);
    const rendered = pages();
    expect(rendered).toHaveLength(1);
    checkTicket(rendered[0], 12, 'Дата и время', '02.01.2027 14:15', '9', '55 000');
    expect(rendered[0].querySelector('.qr-wrap svg')).not.toBeNull();
    expect(rendered[0].textContent).not.toContain('09:30');
  });

  it('batch click keeps ordered separate appointment and walk-in registration times', async () => {
    const onAllPrinted = vi.fn();
    render(<MultipleTicketsPrinter tickets={tickets} onClose={() => {}} onAllPrinted={onAllPrinted} />);
    fireEvent.click(screen.getByRole('button', { name: /Печать всех/ }));
    expect(openMock).toHaveBeenCalledTimes(1);
    expect(print).not.toHaveBeenCalled();
    for (let second = 0; second < 7; second += 1) {
      // Each tick lets React commit the next countdown effect.
      await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    }
    expect(openMock).toHaveBeenCalledTimes(1);
    expect(print).toHaveBeenCalledTimes(1);
    expect(onAllPrinted).toHaveBeenCalledTimes(1);
    const rendered = pages();
    expect(rendered).toHaveLength(3);
    checkTicket(rendered[0], 11, 'Дата и время', '02.01.2027 09:30', '6', '83 000');
    checkTicket(rendered[1], 12, 'Дата и время', '02.01.2027 14:15', '9', '55 000');
    checkTicket(rendered[2], 13, 'Время регистрации', '02.01.2027 09:05', '9', '0');
    expect(rendered[0].textContent).not.toContain('14:15');
    expect(rendered[1].textContent).not.toContain('09:30');
    expect(rendered[2].textContent).not.toContain('Дата и время');
    expect(rendered[1].querySelector('.qr-wrap svg')).not.toBeNull();
  });
});
