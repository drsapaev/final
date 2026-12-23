import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PropsWithChildren } from 'react';
import { MemoryRouter } from 'react-router-dom';

const { printCapture, share, prefs } = vi.hoisted(() => ({
  printCapture: { html: '' },
  share: vi.fn().mockResolvedValue(undefined),
  prefs: { language: 'ru' },
}));

vi.mock('../../api/client', () => ({ api: { get: vi.fn() } }));
vi.mock('../../utils/printWindow', () => ({
  openPrintableWindow: vi.fn(({ html }: { html: string }) => { printCapture.html = html; }),
}));
vi.mock('../../services/notify', () => ({ notify: { info: vi.fn(), success: vi.fn(), error: vi.fn() } }));
vi.mock('../../i18n/useTranslation', () => ({
  useTranslation: () => ({ language: prefs.language, t: (key: string) => key }),
}));
vi.mock('../../components/ui/macos', () => ({
  Alert: ({ children }: PropsWithChildren) => <div>{children}</div>,
  Badge: ({ children }: PropsWithChildren) => <span>{children}</span>,
  Button: ({ children, onClick, disabled }: PropsWithChildren<{ onClick?: () => void; disabled?: boolean }>) => (
    <button type="button" onClick={onClick} disabled={disabled}>{children}</button>
  ),
  Card: ({ children }: PropsWithChildren) => <section>{children}</section>,
  CardContent: ({ children }: PropsWithChildren) => <div>{children}</div>,
}));

import { api } from '../../api/client';
import PaymentSuccess from '../PaymentSuccess';

const paid = { payment_id: 123, amount: 150000, currency: 'UZS', status: 'paid', provider: 'payme', description: 'SYNTHETIC-receipt', created_at: '2026-11-20T10:00:00Z' };
let data: Record<string, unknown>;

beforeEach(() => {
  vi.clearAllMocks();
  printCapture.html = '';
  prefs.language = 'ru';
  data = { ...paid };
  vi.mocked(api.get).mockImplementation((url: string) => Promise.resolve(
    url === '/payments/123' ? { data } : { data: {} },
  ));
  Object.defineProperty(navigator, 'share', { configurable: true, value: share });
});

async function renderPage() {
  render(<MemoryRouter initialEntries={['/payment/success?payment_id=123']}><PaymentSuccess /></MemoryRouter>);
  return (await screen.findByText('misc.ps_summa')).nextElementSibling;
}

function expected(value: number, currency: string, locale = 'ru') {
  return new Intl.NumberFormat(locale, {
    style: 'currency', currency, minimumFractionDigits: 0, maximumFractionDigits: 2,
  }).format(value);
}

describe('PATSUCC-FE-001/003 — receipt amount and print truth', () => {
  it.each([
    [150000, 'UZS', 'ru'], [150000.25, 'KZT', 'ru'],
    [125.50, 'USD', 'en'], [125.50, 'EUR', 'en'],
    [150000.25, 'UZS', 'uz-Latn'],
  ])('preserves %s %s as major units in %s', async (amount, currency, locale) => {
    data = { ...data, amount, currency };
    prefs.language = locale;
    expect((await renderPage())?.textContent).toBe(expected(amount, currency, locale));
  });
  it.each([[null, 'UZS'], ['', 'UZS'], [150000, null], [150000, ''], ['invalid', 'UZS'], [150000, 'bad currency']])(
    'does not invent a currency or amount for %s %s', async (amount, currency) => {
      data = { ...data, amount, currency };
      expect((await renderPage())?.textContent).toBe('—');
    },
  );
  it('prints translated headings and the actual amount, treating descriptions as text', async () => {
    data = { ...data, description: 'SYNTHETIC A < B & C' };
    await renderPage();
    fireEvent.click(screen.getByRole('button', { name: 'misc.ps_receipt_print' }));
    expect(printCapture.html).not.toContain('{t(');
    const document = new DOMParser().parseFromString(printCapture.html, 'text/html');
    expect(document.querySelector('h1')?.textContent).toBe('misc.ps_kvitantsiya_ob_oplate');
    expect(document.querySelector('.meta')?.textContent).toContain('misc.ps_platezh');
    expect(document.querySelector('.meta')?.textContent).toContain('misc.ps_status');
    expect(document.querySelector('pre')?.textContent).toContain(expected(150000, 'UZS'));
    expect(document.querySelector('pre')?.textContent).toContain('misc.ps_nomer_platezha: 123');
    expect(document.querySelector('pre')?.textContent).toContain('misc.ps_data_i_vremya');
    expect(document.querySelector('pre')?.textContent).toContain('misc.ps_sposob_oplaty: Payme');
    expect(document.querySelector('pre')?.textContent).toContain('misc.ps_thank_you');
    expect(document.querySelector('pre')?.textContent).toContain('SYNTHETIC A < B & C');
    expect(printCapture.html).toContain('A &lt; B &amp; C');
  });
  it('uses localized headings, actions and date formatting', async () => {
    prefs.language = 'en';
    await renderPage();
    expect(screen.getByRole('heading', { name: 'misc.ps_paid_title' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'misc.ps_download_receipt' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'misc.ps_go_home' })).toBeInTheDocument();
    expect(screen.getByText(new Date(paid.created_at).toLocaleString('en'))).toBeInTheDocument();
  });
  it('shares the actual status and the actual currency amount without claiming pending payments succeeded', async () => {
    data = { ...data, status: 'pending' };
    await renderPage();
    fireEvent.click(screen.getByRole('button', { name: 'misc.ps_share' }));
    await waitFor(() => expect(share).toHaveBeenCalledOnce());
    expect(share.mock.calls[0][0].text).toContain(expected(150000, 'UZS'));
    expect(share.mock.calls[0][0].text).toContain('misc.ps_ozhidaet');
    expect(share.mock.calls[0][0].text).not.toContain('formatamount');
  });
});
