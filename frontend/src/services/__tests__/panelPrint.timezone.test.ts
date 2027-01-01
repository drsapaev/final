import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import i18n from '../../i18n';
import type { BackendModule } from 'i18next';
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

beforeEach(async () => {
  await i18n.changeLanguage('ru');
  // eslint-disable-next-line no-restricted-properties -- UI language preference, not an auth token.
  localStorage.setItem('language', 'ru');
  clinicSettings.mockReset();
  ticketSettings.mockResolvedValue({ ...TICKET_PRINT_SETTINGS_DEFAULTS, show_printed_at: true, show_price: true });
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2027-01-02T19:30:00Z'));
});
afterEach(async () => {
  vi.useRealTimers();
  await i18n.changeLanguage('ru');
  localStorage.removeItem('language');
});

describe('clinic timezone in printed tickets', () => {
  it('uses a human-readable fallback while a lazy locale is not yet registered', async () => {
    zone('Asia/Dubai');
    // The canonical Russian bundle is initialized synchronously; Kazakh is
    // lazy-loaded and must not be treated as available merely because a
    // language was requested. Keep the actual i18n instance and hold its
    // resource response, not the print renderer or translation function.
    expect(i18n.hasResourceBundle('kk', 'translation')).toBe(false);
    const { default: kazakh } = await import('../../i18n/locales/kk');
    const backend: BackendModule = i18n.services.backendConnector.backend;
    const read = backend.read.bind(backend);
    let releaseLocale: (() => void) | undefined;
    const reader = vi.spyOn(backend, 'read').mockImplementation((language, namespace, callback) => {
      if (language === 'kk' && namespace === 'translation') {
        releaseLocale = () => callback(null, kazakh);
      } else {
        read(language, namespace, callback);
      }
    });
    const changing = i18n.changeLanguage('kk');
    try {
      await vi.waitFor(() => expect(releaseLocale).toBeTypeOf('function'));
      expect(i18n.hasResourceBundle('kk', 'translation')).toBe(false);
      const [pending] = pages(await buildPanelTicketPrintableHtml({ queue_number: 71 }));
      expect(pending.textContent).toContain('Подготовлен к печати:');
      expect(pending.textContent).not.toContain('registrarPanel.rp_ticket_prepared_at');
      expect(pending.textContent).not.toContain('Выдан:');
    } finally {
      releaseLocale?.();
      reader.mockRestore();
      await changing;
    }
    expect(i18n.hasResourceBundle('kk', 'translation')).toBe(true);
    const [loaded] = pages(await buildPanelTicketPrintableHtml({ queue_number: 71 }));
    expect(loaded.textContent).toContain('Басып шығаруға дайындалды:');
    expect(loaded.textContent).not.toContain('registrarPanel.rp_ticket_prepared_at');
  });

  it('escapes localization markup and never emits the raw key for an unavailable label', async () => {
    zone('Asia/Dubai');
    const key = 'registrarPanel.rp_ticket_prepared_at';
    const original = i18n.getResource('ru', 'translation', key);
    const label = '<span data-synthetic-label>Тест</span>';
    expect(original).toBe('Подготовлен к печати');
    try {
      i18n.addResource('ru', 'translation', key, label);
      const [escaped] = pages(await buildPanelTicketPrintableHtml({ queue_number: 71 }));
      expect(escaped.textContent).toContain(label + ':');
      expect(escaped.querySelector('[data-synthetic-label]')).toBeNull();

      i18n.addResource('ru', 'translation', key, '');
      const [missing] = pages(await buildPanelTicketPrintableHtml({ queue_number: 71 }));
      expect(missing.textContent).toContain('Подготовлен к печати:');
      expect(missing.textContent).not.toContain(key);
    } finally {
      i18n.addResource('ru', 'translation', key, original);
    }
  });

  it.each([
    ['ru', 'Подготовлен к печати'],
    ['uz-Latn', 'Chop etishga tayyorlandi'],
    ['uz-Cyrl', 'Чоп этишга тайёрланди'],
    ['en', 'Prepared for printing'],
    ['kk', 'Басып шығаруға дайындалды'],
  ])('renders a localized preparation label in %s without changing the issued ticket', async (language, label) => {
    zone('Asia/Dubai');
    await i18n.changeLanguage(language);
    expect(i18n.getResource(language, 'translation', 'registrarPanel.rp_ticket_prepared_at')).toBe(label);
    const row = { queue_id: 10, queue_number: 71, visit_date: '2027-01-02', visit_time: '23:40' };
    const [ticket] = pages(await buildPanelTicketPrintableHtml(row));
    expect(ticket.textContent).toContain(`${label}:`);
    expect(ticket.textContent).toContain('Очередь №71');
    expect(ticket.textContent).toContain('Дата и время: 02.01.2027 23:40');
    expect(ticket.textContent).not.toContain('registrarPanel.rp_ticket_prepared_at');
    expect(ticket.textContent).not.toContain('Выдан:');
  });

  it('converts appointment and preparation instants across midnight, preserving civil time and per-ticket data', async () => {
    zone('Asia/Dubai');
    const html = await buildPanelTicketsBatchPrintableHtml([
      { queue_number: 1, queue_name: 'SYNTHETIC UTC', appointment_time: '2027-01-02T19:30:00Z', service_price: 83000, qr_payload: 'SYNTHETIC-1' },
      { queue_number: 2, queue_name: 'SYNTHETIC Civil', visit_date: '2027-01-02', visit_time: '23:40', service_price: 0 },
      { queue_number: 3, queue_time: '2027-01-02T20:30:00+01:00' },
    ]);
    const [first, second, third] = pages(html);
    expect(first.textContent).toContain('Дата и время: 02.01.2027 23:30');
    expect(first.textContent).toContain('Подготовлен к печати: 02.01.2027 23:30');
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
    expect(instant.textContent).toContain('Подготовлен к печати: —');
    expect(instant.textContent).not.toContain('03.01.2027 00:30');
    expect(civil.textContent).toContain('Дата и время: 02.01.2027 23:40');
  });

  it('does not relabel a skewed device clock as first issuance on repeat renders', async () => {
    zone('Asia/Dubai');
    // A fixed server instant and immutable ticket rows. The device clock is
    // simulated independently, first two hours slow, then two hours fast.
    // The local preparation time may differ; neither render proves issuance.
    const registered = {
      queue_id: 10, queue_number: 71, queue_time: '2027-01-02T19:30:00Z',
    };
    const scheduled = {
      queue_id: 20, queue_number: 72, visit_date: '2027-01-02', visit_time: '23:40',
    };
    const assignedWithoutTimestamp = { queue_id: 30, queue_number: 73 };
    const cases = [
      { deviceNow: '2027-01-02T17:30:00Z', prepared: '02.01.2027 21:30' },
      { deviceNow: '2027-01-02T21:30:00Z', prepared: '03.01.2027 01:30' },
    ];
    const renderings = [];
    for (const { deviceNow, prepared } of cases) {
      vi.setSystemTime(new Date(deviceNow));
      // Both the individual worklist and the batch invoice/assignment renderer
      // consume the same fixed rows; no clock or real print request is issued.
      const [single] = pages(await buildPanelTicketPrintableHtml(registered));
      const batch = pages(await buildPanelTicketsBatchPrintableHtml([
        registered, scheduled, assignedWithoutTimestamp,
      ]));
      renderings.push({ single, batch, prepared });
    }

    // Prove the server-originated data is independent of the device clock,
    // across both generated documents, including missing issuance evidence.
    for (const { single, batch } of renderings) {
      expect(batch).toHaveLength(3);
      for (const registeredPage of [single, batch[0]]) {
        expect(registeredPage.textContent).toContain('Очередь №71');
        expect(registeredPage.textContent).toContain('Время регистрации: 02.01.2027 23:30');
        expect(registeredPage.textContent).not.toContain('Дата и время:');
      }
      expect(batch[1].textContent).toContain('Очередь №72');
      expect(batch[1].textContent).toContain('Дата и время: 02.01.2027 23:40');
      expect(batch[2].textContent).toContain('Очередь №73');
      expect(batch[2].textContent).not.toContain('Дата и время:');
      expect(batch[2].textContent).not.toContain('Время регистрации:');
    }

    // The only changing timestamp describes local preparation, never the
    // server's registration, first issue, or actual paper delivery time.
    for (const { single, batch, prepared } of renderings) {
      for (const page of [single, ...batch]) {
        expect(page.textContent).toContain(`Подготовлен к печати: ${prepared}`);
        expect(page.textContent).not.toContain('Выдан:');
      }
    }
  });
});
