import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StrictMode } from 'react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { ThemeProvider } from '@/contexts/ThemeContext';

const { apiPost, apiGet } = vi.hoisted(() => ({ apiPost: vi.fn(), apiGet: vi.fn() }));
vi.mock('../../api/client', () => ({ api: { post: apiPost, get: apiGet } }));
vi.mock('../../api/telegramMiniAppSession', () => ({
  telegramMiniAppApi: { post: apiPost },
  telegramMiniAppSessions: { list: vi.fn().mockResolvedValue({ sessions: [], total: 0 }) },
}));

import TelegramMiniAppPatientShell from '../TelegramMiniAppPatientShell';

const MANIFEST_URL = '/telegram/mini-app/patient/manifest';
const BOOKING_OPTIONS_URL = '/public-site/booking-options?locale=ru';

const linkedManifest = {
  scope: { type: 'linked' },
  language: { code: 'ru' },
  capabilities: {
    appointments: { preview_enabled: true, create_enabled: false },
    visits: {},
    queue: {},
    forms: {},
    cabinet: {},
    payments: {},
    results: {},
  },
};

const onboardingManifest = {
  scope: { type: 'onboarding' },
  language: { code: 'ru' },
  onboarding: { request: { status: 'not_found' } },
  capabilities: {
    appointments: { preview_enabled: false, create_enabled: false, onboarding_request_enabled: true },
    visits: {},
    queue: {},
    forms: {},
    cabinet: {},
    payments: {},
    results: {},
  },
};

const bookingOptions = {
  settings_version: 8,
  available: true,
  mode: 'registrar_request',
  booking_horizon_days: 30,
  services: [{ slug: 'therapy-consultation', name: 'Консультация терапевта' }],
  doctors: [{ slug: 'doctor-therapy', name: 'Врач терапевт' }],
  compatible_pairs: [{ service_slug: 'therapy-consultation', doctor_slug: 'doctor-therapy' }],
};

function renderBookSurface(search: string, strict = false) {
  const surface = (
    <ThemeProvider>
      <MemoryRouter initialEntries={['/telegram/mini-app/patient' + search]}>
        <Routes>
          <Route path="/telegram/mini-app/patient" element={<TelegramMiniAppPatientShell />} />
        </Routes>
      </MemoryRouter>
    </ThemeProvider>
  );
  return render(strict ? <StrictMode>{surface}</StrictMode> : surface);
}

describe('TelegramMiniAppPatientShell Registrar-reviewed booking entry', () => {
  const sdkSelector = 'script[data-telegram-web-app-sdk="true"]';

  beforeEach(() => {
    apiPost.mockReset();
    apiPost.mockImplementation((url: string) => {
      if (url === MANIFEST_URL) return Promise.resolve({ data: linkedManifest });
      if (url.endsWith('/booking-requests/list')) return Promise.resolve({ data: { items: [] } });
      return Promise.resolve({ data: {} });
    });
    apiGet.mockReset();
    apiGet.mockImplementation((url: string) => {
      if (url.startsWith('/public-site/booking-options')) return Promise.resolve({ data: bookingOptions });
      if (url.startsWith('/public-site/availability')) {
        return Promise.resolve({ data: { settings_version: 8, slots: ['09:30:00'] } });
      }
      return Promise.resolve({ data: [] });
    });
    delete window.Telegram;
  });

  afterEach(() => {
    document.querySelectorAll(sdkSelector).forEach((script) => script.remove());
    delete window.Telegram;
  });

  it('waits for Telegram SDK initialization before loading the protected request panel', async () => {
    renderBookSurface('?section=appointments', true);
    const script = document.querySelector(sdkSelector)!;
    expect(script).not.toBeNull();
    expect(apiPost).not.toHaveBeenCalled();
    expect(apiGet).not.toHaveBeenCalled();

    await act(async () => {
      (window as unknown as { Telegram?: unknown }).Telegram = {
        WebApp: { initData: 'synthetic-init-data', ready: vi.fn(), expand: vi.fn() },
      };
      script.dispatchEvent(new Event('load'));
    });

    expect(await screen.findByTestId('telegram-booking-request-panel')).toBeInTheDocument();
    expect(apiPost).toHaveBeenCalledWith(
      MANIFEST_URL,
      { initData: 'synthetic-init-data', section: 'appointments' },
      expect.anything(),
    );
    await waitFor(() => expect(apiGet).toHaveBeenCalledWith(BOOKING_OPTIONS_URL));
    expect(apiPost).toHaveBeenCalledWith(
      '/telegram/mini-app/booking-requests/list',
      { initData: 'synthetic-init-data' },
      expect.anything(),
    );
    expect(apiPost).not.toHaveBeenCalledWith(
      '/telegram/mini-app/appointments',
      expect.anything(),
      expect.anything(),
    );
    expect(apiPost).not.toHaveBeenCalledWith(
      '/telegram/mini-app/booking/departments',
      expect.anything(),
      expect.anything(),
    );
  });

  it('keeps the booking request surface unavailable after SDK failure until retry succeeds', async () => {
    renderBookSurface('?section=appointments');
    const firstScript = document.querySelector(sdkSelector)!;
    await act(async () => { firstScript.dispatchEvent(new Event('error')); });
    expect(await screen.findByText('Сессия Telegram недоступна. Данные пациента не загружаются.')).toBeInTheDocument();
    expect(apiPost).not.toHaveBeenCalled();
    expect(apiGet).not.toHaveBeenCalled();

    await act(async () => {
      (window as unknown as { Telegram?: unknown }).Telegram = {
        WebApp: { initData: 'retry-synthetic-init-data' },
      };
      screen.getByRole('button', { name: 'Проверить снова' }).click();
    });
    expect(document.querySelector(sdkSelector)).toBeNull();

    expect(await screen.findByTestId('telegram-booking-request-panel')).toBeInTheDocument();
    await waitFor(() => expect(apiGet).toHaveBeenCalledWith(BOOKING_OPTIONS_URL));
  });

  it('prefers signed initData after a WebView opens an entry-token link', async () => {
    renderBookSurface('?section=appointments&entryToken=synthetic-entry-token#tgWebAppData=synthetic-launch');
    const script = document.querySelector(sdkSelector)!;
    expect(script).not.toBeNull();
    expect(apiPost).not.toHaveBeenCalled();

    await act(async () => {
      (window as unknown as { Telegram?: unknown }).Telegram = {
        WebApp: { initData: 'signed-synthetic-init-data' },
      };
      script.dispatchEvent(new Event('load'));
    });

    expect(await screen.findByTestId('telegram-booking-request-panel')).toBeInTheDocument();
    expect(apiPost).toHaveBeenCalledWith(
      MANIFEST_URL,
      { initData: 'signed-synthetic-init-data', section: 'appointments' },
      expect.anything(),
    );
    expect(apiPost).not.toHaveBeenCalledWith(
      MANIFEST_URL,
      expect.objectContaining({ entryToken: 'synthetic-entry-token' }),
      expect.anything(),
    );
  });

  it('does not start requests after unmount while the Telegram SDK is loading', async () => {
    const view = renderBookSurface('?section=appointments');
    const script = document.querySelector(sdkSelector)!;
    view.unmount();
    await act(async () => {
      (window as unknown as { Telegram?: unknown }).Telegram = {
        WebApp: { initData: 'late-synthetic-init-data' },
      };
      script.dispatchEvent(new Event('load'));
    });
    expect(apiPost).not.toHaveBeenCalled();
    expect(apiGet).not.toHaveBeenCalled();
  });

  it('does not enable protected request submission from an entry-token-only launch', async () => {
    renderBookSurface('?section=appointments&entryToken=synthetic-entry-token');
    expect(await screen.findByText('Откройте Mini App из Telegram, чтобы отправить заявку на запись.')).toBeInTheDocument();
    expect(document.querySelector(sdkSelector)).toBeNull();
    expect(apiGet).not.toHaveBeenCalled();
    expect(apiPost).not.toHaveBeenCalledWith(
      '/telegram/mini-app/booking-requests/list',
      expect.anything(),
      expect.anything(),
    );
    expect(apiPost).not.toHaveBeenCalledWith(
      '/telegram/mini-app/booking-requests',
      expect.anything(),
      expect.anything(),
    );
  });

  it('keeps the unlinked onboarding request as a non-booking flow', async () => {
    apiPost.mockImplementation((url: string) => {
      if (url === MANIFEST_URL) return Promise.resolve({ data: onboardingManifest });
      if (url.endsWith('/onboarding/requests')) {
        return Promise.resolve({ data: { request: { status: 'pending_review' } } });
      }
      return Promise.resolve({ data: {} });
    });
    renderBookSurface('?section=appointments&entryToken=synthetic-onboarding-token');

    const form = await screen.findByRole('textbox', { name: 'Телефон' });
    expect(document.querySelector(sdkSelector)).toBeNull();
    fireEvent.change(form, { target: { value: '0000000000' } });
    fireEvent.change(screen.getByRole('textbox', { name: 'Услуга или направление' }), { target: { value: 'SYNTHETIC CHECK' } });
    fireEvent.click(screen.getByRole('button', { name: 'Отправить заявку' }));

    await waitFor(() => expect(apiPost).toHaveBeenCalledWith(
      '/telegram/mini-app/onboarding/requests',
      expect.objectContaining({
        entryToken: 'synthetic-onboarding-token',
        contactPhone: '0000000000',
        desiredService: 'SYNTHETIC CHECK',
      }),
      expect.anything(),
    ));
    expect(apiPost).not.toHaveBeenCalledWith(
      '/telegram/mini-app/booking-requests',
      expect.anything(),
      expect.anything(),
    );
    expect(apiPost).not.toHaveBeenCalledWith(
      '/telegram/mini-app/appointments',
      expect.anything(),
      expect.anything(),
    );
  });
});
