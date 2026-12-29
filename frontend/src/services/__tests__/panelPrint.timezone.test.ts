import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchClinicSettings } from '../../api/adminSettings';
import { fetchTicketPrintSettings, TICKET_PRINT_SETTINGS_DEFAULTS } from '../../api/ticketPrintSettings';
import { buildPanelTicketPrintableHtml, buildPanelTicketsBatchPrintableHtml } from '../panelPrint';

vi.mock('../../api/adminSettings', () => ({ fetchClinicSettings: vi.fn() }));
vi.mock('../../api/ticketPrintSettings', async () => ({
  ...await vi.importActual<typeof import('../../api/ticketPrintSettings')>('../../api/ticketPrintSettings'),
  fetchTicketPrintSettings: vi.fn(),
}));

const clinicSettings = vi.mocked(fetchClinicSettings);
const ticketSettings = vi.mocked(fetchTicketPrintSettings);
const pages = (html: string) => [...new DOMParser().parseFromString(html, 'text/html').querySelectorAll('.ticket-page')];
const zone = (value: string) => clinicSettings.mockResolvedValue([{ key: 'clinic_timezone', value }]);

beforeEach(() => {
  // eslint-disable-next-line no-restricted-properties -- UI language preference, not an auth token.
  localStorage.setItem('language', 'ru');
  clinicSettings.mockReset();
  ticketSettings.mockResolvedValue({ ...TICKET_PRINT_SETTINGS_DEFAULTS, show_printed_at: true, show_price: true });
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2027-01-02T19:30:00Z'));
});
afterEach(() => {
  vi.useRealTimers();
  localStorage.removeItem('language');
});

describe('clinic timezone in printed tickets', () => {
  it('converts appointment and issue instants across midnight, preserving civil time and per-ticket data', async () => {
    zone('Asia/Dubai');
    const html = await buildPanelTicketsBatchPrintableHtml([
      { queue_number: 1, queue_name: 'SYNTHETIC UTC', appointment_time: '2027-01-02T19:30:00Z', service_price: 83000, qr_payload: 'SYNTHETIC-1' },
      { queue_number: 2, queue_name: 'SYNTHETIC Civil', visit_date: '2027-01-02', visit_time: '23:40', service_price: 0 },
      { queue_number: 3, queue_time: '2027-01-02T20:30:00+01:00' },
    ]);
    const [first, second, third] = pages(html);
    expect(first.textContent).toContain('Дата и время: 02.01.2027 23:30');
    expect(first.textContent).toContain('Выдан: 02.01.2027 23:30');
    expect(first.textContent).toContain('Очередь №1');
    expect(first.textContent).toMatch(/83[\s\u00a0]000 UZS/);
    expect(first.querySelector('svg')).not.toBeNull();
    expect(second.textContent).toContain('Дата и время: 02.01.2027 23:40');
    expect(second.textContent).toContain('Цена: 0 UZS');
    expect(third.textContent).toContain('Время регистрации: 02.01.2027 23:30');
    expect(third.textContent).not.toContain('Дата и время:');
    expect(clinicSettings).toHaveBeenCalledExactlyOnceWith('clinic');
  });

  it('uses the new configuration and respects Berlin DST on both sides of the transition', async () => {
    zone('Europe/Berlin');
    const html = await buildPanelTicketsBatchPrintableHtml([
      { queue_number: 4, appointment_time: '2027-03-28T00:30:00Z' },
      { visit_id: 5, visit_datetime: '2027-03-28T01:30:00Z' },
    ]);
    const [before, after] = pages(html);
    expect(before.textContent).toContain('28.03.2027 01:30');
    expect(after.textContent).toContain('28.03.2027 03:30');
    zone('UTC');
    const updated = await buildPanelTicketPrintableHtml({ queue_number: 6, appointment_time: '2027-03-28T01:30:00Z' });
    expect(pages(updated)[0].textContent).toContain('28.03.2027 01:30');
  });

  it.each(['missing', 'invalid', 'unavailable'])('does not guess the time zone when settings are %s', async (kind) => {
    if (kind === 'missing') clinicSettings.mockResolvedValue([]);
    if (kind === 'invalid') zone('Not/AZone');
    if (kind === 'unavailable') clinicSettings.mockRejectedValue(new Error('unavailable'));
    const html = await buildPanelTicketsBatchPrintableHtml([
      { queue_number: 7, appointment_time: '2027-01-02T19:30:00Z' },
      { queue_number: 8, visit_date: '2027-01-02', visit_time: '23:40' },
    ]);
    const [instant, civil] = pages(html);
    expect(instant.textContent).toContain('Дата и время: —');
    expect(instant.textContent).toContain('Выдан: —');
    expect(instant.textContent).not.toContain('03.01.2027 00:30');
    expect(civil.textContent).toContain('Дата и время: 02.01.2027 23:40');
  });
});
