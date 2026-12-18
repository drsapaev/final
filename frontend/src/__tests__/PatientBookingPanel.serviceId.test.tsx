import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ThemeProvider } from '@/contexts/ThemeContext';
import i18n from '../i18n';

const { apiGet, miniAppPost } = vi.hoisted(() => ({
  apiGet: vi.fn(),
  miniAppPost: vi.fn(),
}));
vi.mock('../api/client', () => ({ api: { get: apiGet } }));
vi.mock('../api/telegramMiniAppSession', () => ({
  telegramMiniAppApi: { post: miniAppPost },
}));

import PatientBookingPanel from '../components/patient/PatientBookingPanel';

const bookingOptions = {
  settings_version: 8,
  available: true,
  mode: 'registrar_request' as const,
  booking_horizon_days: 30,
  services: [{ slug: 'therapy-consultation', name: 'Консультация терапевта' }],
  doctors: [{ slug: 'doctor-therapy', name: 'Врач терапевт' }],
  compatible_pairs: [{ service_slug: 'therapy-consultation', doctor_slug: 'doctor-therapy' }],
};

function createResponse() {
  return {
    service_name_ru: 'Консультация терапевта',
    service_name_uz: 'Terapevt qabuli',
    doctor_display_name: 'Врач терапевт',
    appointment_date: '2026-12-20',
    appointment_time: '09:30:00',
    timezone: 'Asia/Tashkent' as const,
    status: 'pending' as const,
    created_at: '2026-12-13T09:00:00+05:00',
    updated_at: '2026-12-13T09:00:00+05:00',
    id: 'internal-request-id-must-not-render',
    patient_id: 999999,
  };
}

describe('PatientBookingPanel Registrar-reviewed requests', () => {
  beforeEach(() => {
    apiGet.mockReset();
    apiGet.mockImplementation((url: string) => {
      if (url.startsWith('/public-site/booking-options')) {
        return Promise.resolve({ data: bookingOptions });
      }
      if (url.startsWith('/public-site/availability')) {
        return Promise.resolve({ data: { settings_version: 8, slots: ['09:30:00'] } });
      }
      return Promise.resolve({ data: {} });
    });
    miniAppPost.mockReset();
    miniAppPost.mockImplementation((url: string) => {
      if (url.endsWith('/booking-requests/list')) {
        return Promise.resolve({ data: { items: [] } });
      }
      if (url.endsWith('/booking-requests')) {
        return Promise.resolve({ data: createResponse() });
      }
      return Promise.resolve({ data: {} });
    });
    (window as unknown as { Telegram?: unknown }).Telegram = {
      WebApp: { initData: 'test-init-data-payload' },
    };
  });

  afterEach(() => {
    delete (window as unknown as { Telegram?: unknown }).Telegram;
  });

  it.each([
    ['ru', 'ru'],
    ['uz-Latn', 'uz-Latn'],
    ['uz-Cyrl', 'uz-Latn'],
    ['en', 'ru'],
    ['kk', 'ru'],
  ])('requests booking options for %s using %s without changing the UI language', async (language, locale) => {
    const previousLanguage = i18n.language;
    await i18n.changeLanguage(language);
    const { unmount } = render(
      <ThemeProvider>
        <PatientBookingPanel />
      </ThemeProvider>,
    );
    try {
      await waitFor(() => expect(apiGet).toHaveBeenCalledWith(`/public-site/booking-options?locale=${locale}`));
      expect(i18n.language).toBe(language);
    } finally {
      unmount();
      await i18n.changeLanguage(previousLanguage);
    }
  });

  it('submits a non-reserving request with the active Mini App identity and idempotency key', async () => {
    render(
      <ThemeProvider>
        <PatientBookingPanel />
      </ThemeProvider>,
    );

    const serviceSelector = await screen.findByLabelText('Услуга');
    fireEvent.click(serviceSelector);
    fireEvent.click(await screen.findByRole('option', { name: 'Консультация терапевта' }));

    const doctorSelector = await screen.findByLabelText('Врач');
    await waitFor(() => expect(doctorSelector).toBeEnabled());
    fireEvent.click(doctorSelector);
    fireEvent.click(await screen.findByRole('option', { name: 'Врач терапевт' }));

    const timeSelector = await screen.findByLabelText('Доступное время');
    await waitFor(() => expect(timeSelector).toBeEnabled());
    fireEvent.click(timeSelector);
    fireEvent.click(await screen.findByRole('option', { name: '09:30' }));

    fireEvent.click(screen.getByRole('button', { name: 'Проверить заявку' }));
    expect(await screen.findByTestId('booking-request-preview')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Отправить заявку' }));

    await waitFor(() => {
      expect(miniAppPost).toHaveBeenCalledWith(
        '/telegram/mini-app/booking-requests',
        expect.objectContaining({
          initData: 'test-init-data-payload',
          service_slug: 'therapy-consultation',
          doctor_slug: 'doctor-therapy',
          appointment_time: '09:30',
          expected_settings_version: 8,
        }),
        expect.objectContaining({
          headers: { 'Idempotency-Key': expect.any(String) },
        }),
      );
    });
    expect(miniAppPost).toHaveBeenCalledWith(
      '/telegram/mini-app/booking-requests/list',
      { initData: 'test-init-data-payload' },
      expect.any(Object),
    );
    expect(await screen.findByText(/Заявка отправлена/)).toBeInTheDocument();
    expect(screen.queryByText(/internal-request-id-must-not-render|999999/)).not.toBeInTheDocument();
    expect(miniAppPost).not.toHaveBeenCalledWith(
      '/telegram/mini-app/appointments',
      expect.anything(),
      expect.anything(),
    );
  });

  it('limits doctors to service-compatible pairs', async () => {
    const options = {
      ...bookingOptions,
      services: [
        { slug: 'therapy-consultation', name: 'Консультация терапевта' },
        { slug: 'cardiology-consultation', name: 'Консультация кардиолога' },
      ],
      doctors: [
        { slug: 'doctor-therapy', name: 'Врач терапевт' },
        { slug: 'doctor-cardio', name: 'Врач кардиолог' },
      ],
      compatible_pairs: [
        { service_slug: 'therapy-consultation', doctor_slug: 'doctor-therapy' },
        { service_slug: 'cardiology-consultation', doctor_slug: 'doctor-cardio' },
      ],
    };
    apiGet.mockImplementation((url: string) => Promise.resolve({
      data: url.startsWith('/public-site/booking-options')
        ? options
        : { settings_version: 8, slots: ['09:30:00'] },
    }));
    render(
      <ThemeProvider>
        <PatientBookingPanel />
      </ThemeProvider>,
    );

    fireEvent.click(await screen.findByLabelText('Услуга'));
    fireEvent.click(await screen.findByRole('option', { name: 'Консультация кардиолога' }));
    fireEvent.click(await screen.findByLabelText('Врач'));

    expect(await screen.findByRole('option', { name: 'Врач кардиолог' })).toBeInTheDocument();
    expect(screen.queryByRole('option', { name: 'Врач терапевт' })).not.toBeInTheDocument();
  });

  it('does not offer patient submissions when public booking is not in Registrar-request mode', async () => {
    apiGet.mockResolvedValue({
      data: { ...bookingOptions, mode: 'confirmed_appointment' },
    });
    render(
      <ThemeProvider>
        <PatientBookingPanel />
      </ThemeProvider>,
    );

    expect(await screen.findByText(/Онлайн-заявки сейчас недоступны/)).toBeInTheDocument();
    expect(screen.queryByLabelText('Услуга')).not.toBeInTheDocument();
    expect(miniAppPost).not.toHaveBeenCalledWith(
      '/telegram/mini-app/booking-requests',
      expect.anything(),
      expect.anything(),
    );
  });

  it('hides and ignores a delayed request list after the Mini App identity changes', async () => {
    let resolvePatientA!: (value: { data: { items: ReturnType<typeof createResponse>[] } }) => void;
    const patientAResponse = new Promise<{ data: { items: ReturnType<typeof createResponse>[] } }>(
      (resolve) => { resolvePatientA = resolve; },
    );
    miniAppPost.mockImplementation((url: string, body: { initData?: string }) => {
      if (!url.endsWith('/booking-requests/list')) return Promise.resolve({ data: {} });
      if (body.initData === 'patient-A') return patientAResponse;
      return Promise.resolve({ data: { items: [] } });
    });

    const view = render(
      <ThemeProvider>
        <PatientBookingPanel authPayload={{ initData: 'patient-A' }} />
      </ThemeProvider>,
    );
    await waitFor(() => expect(miniAppPost).toHaveBeenCalledWith(
      '/telegram/mini-app/booking-requests/list',
      { initData: 'patient-A' },
      expect.any(Object),
    ));

    view.rerender(
      <ThemeProvider>
        <PatientBookingPanel authPayload={{ initData: 'patient-B' }} />
      </ThemeProvider>,
    );
    expect(await screen.findByText('У вас пока нет заявок на запись.')).toBeInTheDocument();

    resolvePatientA({
      data: {
        items: [{ ...createResponse(), service_name_ru: 'СИНТЕТИЧЕСКАЯ ЗАЯВКА ПАЦИЕНТА A' }],
      },
    });
    await waitFor(() => expect(screen.queryByText('СИНТЕТИЧЕСКАЯ ЗАЯВКА ПАЦИЕНТА A')).not.toBeInTheDocument());
  });

  it('resets a pending booking attempt when the Mini App identity changes', async () => {
    type DeferredCreateResponse = {
      data: Omit<ReturnType<typeof createResponse>, 'status'> & { status: 'pending' | 'rejected' };
    };
    let resolvePatientACreate!: (value: DeferredCreateResponse) => void;
    const patientACreate = new Promise<DeferredCreateResponse>(
      (resolve) => { resolvePatientACreate = resolve; },
    );
    miniAppPost.mockImplementation((url: string, body: { initData?: string }) => {
      if (url.endsWith('/booking-requests/list')) return Promise.resolve({ data: { items: [] } });
      if (url.endsWith('/booking-requests') && body.initData === 'patient-A') return patientACreate;
      if (url.endsWith('/booking-requests') && body.initData === 'patient-B') {
        return Promise.resolve({ data: { ...createResponse(), status: 'pending' as const } });
      }
      return Promise.resolve({ data: {} });
    });

    const view = render(
      <ThemeProvider>
        <PatientBookingPanel authPayload={{ initData: 'patient-A' }} />
      </ThemeProvider>,
    );

    fireEvent.click(await screen.findByLabelText('Услуга'));
    fireEvent.click(await screen.findByRole('option', { name: 'Консультация терапевта' }));
    const doctorSelector = await screen.findByLabelText('Врач');
    await waitFor(() => expect(doctorSelector).toBeEnabled());
    fireEvent.click(doctorSelector);
    fireEvent.click(await screen.findByRole('option', { name: 'Врач терапевт' }));
    const timeSelector = await screen.findByLabelText('Доступное время');
    await waitFor(() => expect(timeSelector).toBeEnabled());
    fireEvent.click(timeSelector);
    fireEvent.click(await screen.findByRole('option', { name: '09:30' }));
    fireEvent.click(screen.getByRole('button', { name: 'Проверить заявку' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Отправить заявку' }));

    await waitFor(() => expect(miniAppPost).toHaveBeenCalledWith(
      '/telegram/mini-app/booking-requests',
      expect.objectContaining({ initData: 'patient-A' }),
      expect.any(Object),
    ));
    const patientAConfig = miniAppPost.mock.calls.find((call) => (
      call[0] === '/telegram/mini-app/booking-requests' && call[1]?.initData === 'patient-A'
    ))?.[2];
    const patientAKey = patientAConfig?.headers?.['Idempotency-Key'];

    view.rerender(
      <ThemeProvider>
        <PatientBookingPanel authPayload={{ initData: 'patient-B' }} />
      </ThemeProvider>,
    );
    expect(await screen.findByText('У вас пока нет заявок на запись.')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Проверить заявку' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Отправить заявку' }));
    expect(await screen.findByText('Ожидает проверки')).toBeInTheDocument();
    const patientBConfig = miniAppPost.mock.calls.find((call) => (
      call[0] === '/telegram/mini-app/booking-requests' && call[1]?.initData === 'patient-B'
    ))?.[2];
    expect(patientBConfig?.headers?.['Idempotency-Key']).not.toBe(patientAKey);

    resolvePatientACreate({
      data: { ...createResponse(), status: 'rejected', service_name_ru: 'ЗАЯВКА ПАЦИЕНТА A' },
    });
    await waitFor(() => expect(screen.getByText('Ожидает проверки')).toBeInTheDocument());
    expect(screen.queryByText('Отклонена')).not.toBeInTheDocument();
    expect(screen.queryByText('ЗАЯВКА ПАЦИЕНТА A')).not.toBeInTheDocument();
  });
});
