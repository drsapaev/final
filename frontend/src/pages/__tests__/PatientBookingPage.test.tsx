import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../api/client', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../api/client')>(),
  getAuthSessionGeneration: vi.fn(),
}));

vi.mock('../../api/publicBooking', async () => {
  const actual = await vi.importActual<typeof import('../../api/publicBooking')>('../../api/publicBooking');
  return {
    ...actual,
    getPublicBookingOptions: vi.fn(),
    getPublicBookingAvailability: vi.fn(),
    getPatientPublicBookingAttemptRecovery: vi.fn(),
    listPatientPublicBookingRequests: vi.fn(),
    createPatientPublicBookingAttemptRecovery: vi.fn(),
    resolvePatientPublicBookingAttemptRecovery: vi.fn(),
    submitPatientPublicBookingAttemptRecovery: vi.fn(),
    createPatientConfirmedPublicBookingAppointment: vi.fn(),
    createPatientPublicBookingRequest: vi.fn(),
    resubmitPatientPublicBookingRequest: vi.fn(),
  };
});

vi.mock('../../stores/auth', () => ({
  getState: vi.fn(() => ({ token: 'patient-token', profile: { role: 'Patient' } })),
}));

import { getAuthSessionGeneration } from '../../api/client';
import {
  clearPendingPublicBookingSelection,
  createPatientConfirmedPublicBookingAppointment,
  createPatientPublicBookingRequest,
  resubmitPatientPublicBookingRequest,
  getPendingPublicBookingLocale,
  getPublicBookingAvailability,
  getPublicBookingOptions,
  getPatientPublicBookingAttemptRecovery,
  listPatientPublicBookingRequests,
  createPatientPublicBookingAttemptRecovery,
  resolvePatientPublicBookingAttemptRecovery,
  submitPatientPublicBookingAttemptRecovery,
  PUBLIC_BOOKING_SELECTION_TTL_MS,
  savePublicBookingSelection,
} from '../../api/publicBooking';
import { getState } from '../../stores/auth';
import PatientBookingPage from '../PatientBookingPage';

const mockedOptions = vi.mocked(getPublicBookingOptions);
const mockedAvailability = vi.mocked(getPublicBookingAvailability);
const mockedCreateAppointment = vi.mocked(createPatientConfirmedPublicBookingAppointment);
const mockedCreateRequest = vi.mocked(createPatientPublicBookingRequest);
const mockedResubmitRequest = vi.mocked(resubmitPatientPublicBookingRequest);
const mockedGetRecovery = vi.mocked(getPatientPublicBookingAttemptRecovery);
const mockedListRequests = vi.mocked(listPatientPublicBookingRequests);
const mockedCreateRecovery = vi.mocked(createPatientPublicBookingAttemptRecovery);
const mockedResolveRecovery = vi.mocked(resolvePatientPublicBookingAttemptRecovery);
const mockedSubmitRecovery = vi.mocked(submitPatientPublicBookingAttemptRecovery);
const mockedAuthState = vi.mocked(getState);
const mockedAuthSessionGeneration = vi.mocked(getAuthSessionGeneration);

const OPTIONS = {
  settings_version: 1,
  available: true,
  mode: 'registrar_request' as const,
  booking_horizon_days: 90,
  services: [{ slug: 'cardiology', name: 'Кардиология' }],
  doctors: [
    { slug: 'doctor-one', name: 'Врач Один' },
    { slug: 'doctor-two', name: 'Врач Два' },
  ],
  compatible_pairs: [{ service_slug: 'cardiology', doctor_slug: 'doctor-one' }],
};

function todayInTashkent() {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Tashkent', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(new Date());
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return `${values.year}-${values.month}-${values.day}`;
}

function nextCalendarDay(date: string) {
  const next = new Date(`${date}T00:00:00.000Z`);
  next.setUTCDate(next.getUTCDate() + 1);
  return next.toISOString().slice(0, 10);
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolvePromise) => { resolve = resolvePromise; });
  return { promise, resolve };
}

function renderPage(path = '/ru/booking', state?: unknown) {
  const LocationProbe = () => {
    const location = useLocation();
    return <output data-testid="current-path">{location.pathname + location.search}</output>;
  };
  return render(
    <MemoryRouter initialEntries={[state ? { pathname: path, state } : path]}>
      <LocationProbe />
      <PatientBookingPage />
    </MemoryRouter>,
  );
}

async function chooseSlot(locale: 'ru' | 'uz-Latn' = 'ru') {
  const labels = locale === 'ru'
    ? { service: 'Услуга', doctor: 'Врач', date: 'Дата' }
    : { service: 'Xizmat', doctor: 'Shifokor', date: 'Sana' };
  await screen.findByLabelText(labels.service);
  fireEvent.change(screen.getByLabelText(labels.service), { target: { value: 'cardiology' } });
  fireEvent.change(screen.getByLabelText(labels.doctor), { target: { value: 'doctor-one' } });
  fireEvent.change(screen.getByLabelText(labels.date), { target: { value: todayInTashkent() } });
  fireEvent.click(await screen.findByLabelText('09:00'));
}

describe('PatientBookingPage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockedAuthSessionGeneration.mockReturnValue(1);
    clearPendingPublicBookingSelection();
    mockedAuthState.mockReturnValue({ token: 'patient-token', profile: { role: 'Patient' } } as never);
    mockedOptions.mockResolvedValue(OPTIONS as never);
    mockedGetRecovery.mockResolvedValue(null);
    mockedCreateRecovery.mockImplementation(async (input) => ({
      id: 'recovery-id',
      operation: input.operation,
      request_id: input.requestId ?? null,
      idempotency_key: input.idempotencyKey,
      request_body: input.requestBody,
      expires_at: new Date(Date.now() + 15 * 60_000).toISOString(),
    }) as never);
    mockedResolveRecovery.mockResolvedValue(undefined);
    mockedSubmitRecovery.mockImplementation(async (attempt, sessionGeneration) => {
      const body = JSON.parse(attempt.request_body);
      if (attempt.operation === 'resubmit_request') {
        await mockedResubmitRequest(attempt.request_id!, body as never, attempt.idempotency_key, sessionGeneration);
      } else if (attempt.operation === 'confirmed_appointment') {
        await mockedCreateAppointment(body as never, attempt.idempotency_key, sessionGeneration);
      } else {
        await mockedCreateRequest(body as never, attempt.idempotency_key, sessionGeneration);
      }
    });
    mockedAvailability.mockImplementation(async ({ date }) => ({
      date,
      timezone: 'Asia/Tashkent',
      settings_version: 1,
      slots: ['09:00:00'],
    }) as never);
    mockedCreateRequest.mockResolvedValue({ id: 'request-id' } as never);
    mockedCreateAppointment.mockResolvedValue({
      id: 42,
      appointment_date: todayInTashkent(),
      appointment_time: '09:00:00',
      status: 'scheduled',
      timezone: 'Asia/Tashkent',
    } as never);
    mockedResubmitRequest.mockResolvedValue({ id: 'request-id', status: 'pending' } as never);
  });

  it.each([
    { path: '/ru/booking', locale: 'ru', serviceLabel: 'Услуга', title: 'Онлайн-запись' },
    { path: '/booking', locale: 'uz-Latn', serviceLabel: 'Xizmat', title: 'Onlayn yozilish' },
  ])('sets the $locale document language and title on $path and restores both on unmount', async ({
    path, locale, serviceLabel, title,
  }) => {
    const root = document.documentElement;
    const originalLanguage = root.getAttribute('lang');
    const originalTitle = document.title;
    root.setAttribute('lang', 'en');
    document.title = 'Clinic OS';
    try {
      const page = renderPage(path);
      try {
        await screen.findByLabelText(serviceLabel);
        expect(root).toHaveAttribute('lang', locale);
        expect(document.title).toBe(title);
      } finally {
        page.unmount();
      }
      expect(root).toHaveAttribute('lang', 'en');
      expect(document.title).toBe('Clinic OS');
    } finally {
      document.title = originalTitle;
      if (originalLanguage === null) root.removeAttribute('lang');
      else root.setAttribute('lang', originalLanguage);
    }
  });

  it('shows only service/doctor pairs approved by the current public policy', async () => {
    renderPage();
    await screen.findByLabelText('Услуга');
    fireEvent.change(screen.getByLabelText('Услуга'), { target: { value: 'cardiology' } });

    const doctorSelect = screen.getByLabelText('Врач') as HTMLSelectElement;
    expect(Array.from(doctorSelect.options).map((option) => option.value)).toEqual(['', 'doctor-one']);
    expect(screen.getAllByRole('main')).toHaveLength(1);
  });

  it('revalidates settings and slots before submitting a non-reserving request', async () => {
    renderPage();
    await chooseSlot();
    fireEvent.click(screen.getByRole('button', { name: 'Отправить заявку' }));

    await screen.findByRole('heading', { name: /Заявка отправлена регистратору/ });
    expect(mockedCreateRequest).toHaveBeenCalledTimes(1);
    const [body, key, sessionGeneration] = mockedCreateRequest.mock.calls[0];
    expect(body).toEqual({
      service_slug: 'cardiology',
      doctor_slug: 'doctor-one',
      appointment_date: todayInTashkent(),
      appointment_time: '09:00',
      expected_settings_version: 1,
    });
    expect(key).toMatch(/^[0-9a-f-]{36}$/i);
    expect(sessionGeneration).toBe(1);
    expect(body).not.toHaveProperty('patient_id');
    expect(screen.getByText(/не резервирует время/i)).toBeInTheDocument();
  });

  it.each([
    { mode: 'registrar_request', locale: 'ru', russian: 'Заявка отправлена регистратору. Это ещё не подтверждённая запись.', uzbek: 'So‘rov registratorga yuborildi. Bu hali tasdiqlangan qabul emas.' },
    { mode: 'registrar_request', locale: 'uz-Latn', russian: 'Заявка отправлена регистратору. Это ещё не подтверждённая запись.', uzbek: 'So‘rov registratorga yuborildi. Bu hali tasdiqlangan qabul emas.' },
    { mode: 'confirmed_appointment', locale: 'ru', russian: 'Запись подтверждена.', uzbek: 'Qabul tasdiqlandi.' },
    { mode: 'confirmed_appointment', locale: 'uz-Latn', russian: 'Запись подтверждена.', uzbek: 'Qabul tasdiqlandi.' },
    { mode: 'resubmit', locale: 'ru', russian: 'Новое время отправлено регистратору в рамках вашей прежней заявки.', uzbek: 'Yangi vaqt avvalgi so‘rovingiz doirasida registratorga yuborildi.' },
    { mode: 'resubmit', locale: 'uz-Latn', russian: 'Новое время отправлено регистратору в рамках вашей прежней заявки.', uzbek: 'Yangi vaqt avvalgi so‘rovingiz doirasida registratorga yuborildi.' },
  ] as const)('localizes a completed $mode after changing from $locale without another submission', async ({ mode, locale, russian, uzbek }) => {
    const ru = locale === 'ru';
    const before = ru ? russian : uzbek;
    const after = ru ? uzbek : russian;
    const requestId = '3d7bdb53-c26e-46ed-81ec-9e7bdebd12ab';
    if (mode === 'confirmed_appointment') mockedOptions.mockResolvedValue({ ...OPTIONS, mode } as never);
    renderPage(ru ? '/ru/booking' : '/booking', mode === 'resubmit' ? {
      publicBookingResubmit: {
        requestId, expectedVersion: 4, serviceSlug: 'cardiology', doctorSlug: 'doctor-one',
      },
    } : undefined);
    if (mode === 'resubmit') {
      fireEvent.change(await screen.findByLabelText(ru ? 'Дата' : 'Sana'), { target: { value: todayInTashkent() } });
      fireEvent.click(await screen.findByLabelText('09:00'));
    } else {
      await chooseSlot(locale);
    }
    const submitLabel = (russianLocale: boolean) => mode === 'confirmed_appointment' ? (russianLocale ? 'Подтвердить запись' : 'Yozilishni tasdiqlash')
      : mode === 'resubmit' ? (russianLocale ? 'Отправить новое время' : 'Yangi vaqtni yuborish')
      : (russianLocale ? 'Отправить заявку' : 'So‘rov yuborish');
    const noticeWithText = (message: string) => screen.getAllByRole('status')
      .filter((status) => status.tagName === 'P' && status.textContent === message);

    fireEvent.click(screen.getByRole('button', { name: submitLabel(ru) }));
    await screen.findByRole('heading', { name: before });
    expect(noticeWithText(before)).toHaveLength(1);
    expect(mockedSubmitRecovery).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('link', { name: ru ? 'O‘zbekcha' : 'Русский' }));
    await screen.findByRole('heading', { name: after });
    expect(noticeWithText(after)).toHaveLength(1);
    expect(noticeWithText(before)).toHaveLength(0);
    expect(screen.queryAllByText(before, { exact: true })).toHaveLength(0);
    expect(document.documentElement).toHaveAttribute('lang', ru ? 'uz-Latn' : 'ru');
    expect(screen.getByTestId('current-path')).toHaveTextContent(ru ? '/booking' : '/ru/booking');
    expect(screen.queryByRole('button', { name: submitLabel(ru) })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: submitLabel(!ru) })).not.toBeInTheDocument();
    expect(screen.queryByLabelText(ru ? 'Xizmat' : 'Услуга')).not.toBeInTheDocument();
    expect(mockedSubmitRecovery).toHaveBeenCalledTimes(1);
    expect(mockedCreateRequest).toHaveBeenCalledTimes(mode === 'registrar_request' ? 1 : 0);
    expect(mockedCreateAppointment).toHaveBeenCalledTimes(mode === 'confirmed_appointment' ? 1 : 0);
    expect(mockedResubmitRequest).toHaveBeenCalledTimes(mode === 'resubmit' ? 1 : 0);
  });

  it.each([
    { locale: 'ru', russian: 'Выбор устарел и был очищен. Проверьте актуальные варианты и выберите время заново.', uzbek: 'Tanlov eskirdi va tozalandi. Joriy variantlarni tekshirib, vaqtni qayta tanlang.' },
    { locale: 'uz-Latn', russian: 'Выбор устарел и был очищен. Проверьте актуальные варианты и выберите время заново.', uzbek: 'Tanlov eskirdi va tozalandi. Joriy variantlarni tekshirib, vaqtni qayta tanlang.' },
  ] as const)('localizes an expired selection notice when switching from $locale', async ({ locale, russian, uzbek }) => {
    const ru = locale === 'ru';
    const before = ru ? russian : uzbek;
    const after = ru ? uzbek : russian;
    savePublicBookingSelection({
      locale,
      serviceSlug: 'cardiology',
      doctorSlug: 'doctor-one',
      date: todayInTashkent(),
      time: '09:00',
      settingsVersion: 1,
      createdAt: Date.now() - PUBLIC_BOOKING_SELECTION_TTL_MS - 1,
    });
    renderPage(ru ? '/ru/booking' : '/booking');
    expect(await screen.findByText(before, { exact: true })).toHaveAttribute('role', 'status');
    expect(await screen.findByLabelText(ru ? 'Услуга' : 'Xizmat')).toHaveValue('');

    fireEvent.click(screen.getByRole('link', { name: ru ? 'O‘zbekcha' : 'Русский' }));
    expect(await screen.findByLabelText(ru ? 'Xizmat' : 'Услуга')).toHaveValue('');
    expect(await screen.findByText(after, { exact: true })).toHaveAttribute('role', 'status');
    expect(screen.queryByText(before, { exact: true })).not.toBeInTheDocument();
    expect(screen.getByLabelText(ru ? 'Shifokor' : 'Врач')).toHaveValue('');
    expect(screen.getByLabelText(ru ? 'Sana' : 'Дата')).toHaveValue('');
    expect(document.documentElement).toHaveAttribute('lang', ru ? 'uz-Latn' : 'ru');
    expect(mockedCreateRecovery).not.toHaveBeenCalled();
    expect(mockedSubmitRecovery).not.toHaveBeenCalled();
  });

  it.each([
    { locale: 'ru', russian: 'Условия записи изменились. Проверьте текущие варианты и подтвердите продолжение.', uzbek: 'Yozilish shartlari o‘zgardi. Joriy variantlarni tekshiring va davom etishni tasdiqlang.' },
    { locale: 'uz-Latn', russian: 'Условия записи изменились. Проверьте текущие варианты и подтвердите продолжение.', uzbek: 'Yozilish shartlari o‘zgardi. Joriy variantlarni tekshiring va davom etishni tasdiqlang.' },
  ] as const)('keeps the policy explanation in the selected language without bypassing review from $locale', async ({ locale, russian, uzbek }) => {
    const ru = locale === 'ru';
    const before = ru ? russian : uzbek;
    const after = ru ? uzbek : russian;
    const policyAck = (russianLocale: boolean) => russianLocale
      ? 'Я проверил(а) обновлённые условия и хочу продолжить.'
      : 'Yangilangan shartlarni tekshirdim va davom etmoqchiman.';
    renderPage(ru ? '/ru/booking' : '/booking');
    await chooseSlot(locale);
    const liveRegion = document.getElementById('booking-policy-status');
    expect(liveRegion).toHaveAttribute('role', 'status');
    expect(liveRegion).toBeEmptyDOMElement();
    mockedOptions.mockResolvedValue({ ...OPTIONS, mode: 'confirmed_appointment', settings_version: 2 } as never);
    mockedAvailability.mockImplementation(async ({ date }) => ({
      date,
      timezone: 'Asia/Tashkent',
      settings_version: 2,
      slots: ['09:00:00'],
    }) as never);

    fireEvent.click(screen.getByRole('button', { name: ru ? 'Отправить заявку' : 'So‘rov yuborish' }));
    const checkbox = await screen.findByRole('checkbox', { name: policyAck(ru) });
    expect(checkbox).not.toBeChecked();
    expect(checkbox).toHaveAccessibleDescription(before);
    expect(document.getElementById('booking-policy-status')).toBe(liveRegion);
    expect(liveRegion).toHaveTextContent(before);
    expect(screen.getAllByText(before, { exact: true })).toHaveLength(1);

    fireEvent.click(screen.getByRole('link', { name: ru ? 'O‘zbekcha' : 'Русский' }));
    const translatedCheckbox = await screen.findByRole('checkbox', { name: policyAck(!ru) });
    expect(translatedCheckbox).not.toBeChecked();
    expect(translatedCheckbox).toHaveAccessibleDescription(after);
    expect(document.getElementById('booking-policy-status')).toBe(liveRegion);
    expect(liveRegion).toHaveTextContent(after);
    expect(screen.getAllByText(after, { exact: true })).toHaveLength(1);
    expect(screen.queryByText(before, { exact: true })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: ru ? 'Yozilishni tasdiqlash' : 'Подтвердить запись' })).toBeDisabled();
    expect(mockedCreateRecovery).not.toHaveBeenCalled();
    expect(mockedSubmitRecovery).not.toHaveBeenCalled();
  });

  it.each(['ru', 'uz-Latn'] as const)('uses only the identical policy alert as acknowledgement description in %s', async (locale) => {
    const ru = locale === 'ru';
    const policy = ru ? 'Условия записи изменились. Проверьте текущие варианты и подтвердите продолжение.'
      : 'Yozilish shartlari o‘zgardi. Joriy variantlarni tekshiring va davom etishni tasdiqlang.';
    renderPage(ru ? '/ru/booking' : '/booking');
    await chooseSlot(locale);
    const languageLink = screen.getByRole('link', { name: ru ? 'O‘zbekcha' : 'Русский' });
    languageLink.focus();
    expect(languageLink).toHaveFocus();
    const liveRegion = document.getElementById('booking-policy-status');
    expect(liveRegion).toBeEmptyDOMElement();
    mockedAvailability.mockImplementation(async ({ date }) => ({
      date, timezone: 'Asia/Tashkent', settings_version: 2, slots: ['09:00:00'],
    }) as never);
    fireEvent.click(screen.getByRole('button', { name: ru ? 'Отправить заявку' : 'So‘rov yuborish' }));
    const checkbox = await screen.findByRole('checkbox', { name: ru ? 'Я проверил(а) обновлённые условия и хочу продолжить.'
      : 'Yangilangan shartlarni tekshirdim va davom etmoqchiman.' });
    expect(checkbox).not.toBeChecked();
    expect(checkbox).toHaveAccessibleDescription(policy);
    expect(screen.getByRole('alert')).toHaveTextContent(policy);
    expect(screen.getAllByText(policy, { exact: true })).toHaveLength(1);
    expect(document.getElementById('booking-policy-status')).toBe(liveRegion);
    expect(liveRegion).toBeEmptyDOMElement();
    expect(languageLink).toHaveFocus();
    expect(mockedCreateRecovery).not.toHaveBeenCalled();
    expect(mockedSubmitRecovery).not.toHaveBeenCalled();
  });

  it.each([
    { locale: 'ru', failure: 'preflight' },
    { locale: 'uz-Latn', failure: 'preflight' },
    { locale: 'ru', failure: 'definitive' },
    { locale: 'uz-Latn', failure: 'definitive' },
  ] as const)('localizes a delayed $failure form error after switching from $locale', async ({ locale, failure }) => {
    const ru = locale === 'ru';
    const russian = failure === 'preflight'
      ? 'Не удалось проверить расписание. Повторите попытку.'
      : 'У вас уже есть активная заявка на эти услугу, врача и время. Новая заявка не создана; свяжитесь с регистратором, если нужна помощь.';
    const uzbek = failure === 'preflight'
      ? 'Jadvalni tekshirib bo‘lmadi. Qayta urinib ko‘ring.'
      : 'Bu xizmat, shifokor va vaqt uchun faol so‘rovingiz bor. Yangi so‘rov yaratilmadi; yordam uchun registratorga murojaat qiling.';
    const before = ru ? russian : uzbek;
    const after = ru ? uzbek : russian;
    const response = deferred<void>();
    renderPage(ru ? '/ru/booking' : '/booking');
    await chooseSlot(locale);
    const optionsBeforeSubmit = mockedOptions.mock.calls.length;
    if (failure === 'preflight') {
      mockedOptions.mockImplementationOnce(async () => {
        await response.promise;
        throw new Error('synthetic unavailable read');
      });
    } else {
      mockedCreateRequest.mockImplementationOnce(async () => {
        await response.promise;
        throw {
          isAxiosError: true,
          response: { status: 409, data: { detail: { code: 'booking_request_duplicate' } } },
        };
      });
    }

    fireEvent.click(screen.getByRole('button', { name: ru ? 'Отправить заявку' : 'So‘rov yuborish' }));
    if (failure === 'preflight') {
      await waitFor(() => expect(mockedOptions).toHaveBeenCalledTimes(optionsBeforeSubmit + 1));
      expect(mockedSubmitRecovery).not.toHaveBeenCalled();
    } else {
      await waitFor(() => expect(mockedCreateRequest).toHaveBeenCalledTimes(1));
    }
    fireEvent.click(screen.getByRole('link', { name: ru ? 'O‘zbekcha' : 'Русский' }));
    expect(await screen.findByLabelText(ru ? 'Xizmat' : 'Услуга')).toBeDisabled();
    expect(document.documentElement).toHaveAttribute('lang', ru ? 'uz-Latn' : 'ru');
    expect(mockedOptions).toHaveBeenLastCalledWith(ru ? 'uz-Latn' : 'ru');

    await act(async () => { response.resolve(); });
    expect(await screen.findByText(after, { exact: true })).toHaveAttribute('role', 'alert');
    expect(screen.queryByText(before, { exact: true })).not.toBeInTheDocument();
    expect(screen.getByLabelText(ru ? 'Xizmat' : 'Услуга')).toBeEnabled();
    expect(mockedCreateRecovery).toHaveBeenCalledTimes(failure === 'definitive' ? 1 : 0);
    expect(mockedSubmitRecovery).toHaveBeenCalledTimes(failure === 'definitive' ? 1 : 0);
    expect(mockedCreateRequest).toHaveBeenCalledTimes(failure === 'definitive' ? 1 : 0);
    expect(mockedCreateAppointment).not.toHaveBeenCalled();
    expect(mockedResubmitRequest).not.toHaveBeenCalled();
  });

  it.each([
    { locale: 'ru', changeLanguage: true },
    { locale: 'uz-Latn', changeLanguage: true },
    { locale: 'ru', changeLanguage: false },
  ] as const)('keeps the newest catalog after a delayed 409 policy refresh from $locale (switch: $changeLanguage)', async ({ locale, changeLanguage }) => {
    const ru = locale === 'ru';
    const oldCatalog: Awaited<ReturnType<typeof getPublicBookingOptions>> = {
      ...OPTIONS,
      settings_version: 2,
      services: [{ slug: 'cardiology', name: 'SYNTHETIC old service' }],
      doctors: [{ slug: 'doctor-one', name: 'SYNTHETIC old doctor' }],
    };
    const newCatalog: Awaited<ReturnType<typeof getPublicBookingOptions>> = {
      ...OPTIONS,
      settings_version: 3,
      services: [{ slug: 'cardiology', name: 'SYNTHETIC current service' }],
      doctors: [{ slug: 'doctor-one', name: 'SYNTHETIC current doctor' }],
    };
    const oldRefresh = deferred<Awaited<ReturnType<typeof getPublicBookingOptions>>>();
    renderPage(ru ? '/ru/booking' : '/booking');
    await chooseSlot(locale);
    const beforeSubmit = mockedOptions.mock.calls.length;
    mockedOptions.mockResolvedValueOnce(OPTIONS as never).mockReturnValueOnce(oldRefresh.promise);
    mockedCreateRequest.mockRejectedValueOnce({
      isAxiosError: true,
      response: { status: 409, data: { detail: { code: 'booking_settings_version_conflict' } } },
    });

    fireEvent.click(screen.getByRole('button', { name: ru ? 'Отправить заявку' : 'So‘rov yuborish' }));
    await waitFor(() => expect(mockedOptions).toHaveBeenCalledTimes(beforeSubmit + 2));
    expect(mockedOptions).toHaveBeenLastCalledWith(locale);
    expect(mockedCreateRequest).toHaveBeenCalledTimes(1);
    const finalRu = changeLanguage ? !ru : ru;

    mockedAvailability.mockImplementation(async ({ date }) => ({
      date,
      timezone: 'Asia/Tashkent',
      settings_version: changeLanguage ? 3 : 2,
      slots: ['09:00:00'],
    }) as never);
    if (changeLanguage) {
      mockedOptions.mockResolvedValue(newCatalog);
      fireEvent.click(screen.getByRole('link', { name: ru ? 'O‘zbekcha' : 'Русский' }));
      const currentService = await screen.findByLabelText(finalRu ? 'Услуга' : 'Xizmat');
      expect(currentService).toHaveTextContent('SYNTHETIC current service');
      expect(mockedOptions).toHaveBeenLastCalledWith(finalRu ? 'ru' : 'uz-Latn');
    }

    await act(async () => { oldRefresh.resolve(oldCatalog); });
    const service = await screen.findByLabelText(finalRu ? 'Услуга' : 'Xizmat');
    const doctor = screen.getByLabelText(finalRu ? 'Врач' : 'Shifokor');
    expect(service).toHaveTextContent(changeLanguage ? 'SYNTHETIC current service' : 'SYNTHETIC old service');
    expect(doctor).toHaveTextContent(changeLanguage ? 'SYNTHETIC current doctor' : 'SYNTHETIC old doctor');
    if (changeLanguage) {
      expect(service).not.toHaveTextContent('SYNTHETIC old service');
      expect(doctor).not.toHaveTextContent('SYNTHETIC old doctor');
    }
    const ack = await screen.findByRole('checkbox', { name: finalRu
      ? 'Я проверил(а) обновлённые условия и хочу продолжить.'
      : 'Yangilangan shartlarni tekshirdim va davom etmoqchiman.' });
    expect(ack).not.toBeChecked();
    expect(screen.getByRole('button', { name: finalRu ? 'Отправить заявку' : 'So‘rov yuborish' })).toBeDisabled();
    expect(mockedSubmitRecovery).toHaveBeenCalledTimes(1);
    expect(mockedCreateRequest).toHaveBeenCalledTimes(1);
  });

  it('keeps the newest Russian catalog when a pending 409 refresh spans RU to UZ to RU', async () => {
    const catalog = (settings_version: number, label: string): Awaited<ReturnType<typeof getPublicBookingOptions>> => ({
      ...OPTIONS,
      settings_version,
      services: [{ slug: 'cardiology', name: `SYNTHETIC ${label} service` }],
      doctors: [{ slug: 'doctor-one', name: `SYNTHETIC ${label} doctor` }],
    });
    const oldRefresh = deferred<Awaited<ReturnType<typeof getPublicBookingOptions>>>();
    renderPage('/ru/booking');
    await chooseSlot();
    const beforeSubmit = mockedOptions.mock.calls.length;
    mockedOptions.mockResolvedValueOnce(OPTIONS as never).mockReturnValueOnce(oldRefresh.promise);
    mockedCreateRequest.mockRejectedValueOnce({
      isAxiosError: true,
      response: { status: 409, data: { detail: { code: 'booking_settings_version_conflict' } } },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Отправить заявку' }));
    await waitFor(() => expect(mockedOptions).toHaveBeenCalledTimes(beforeSubmit + 2));
    expect(mockedOptions).toHaveBeenLastCalledWith('ru');

    mockedOptions.mockResolvedValueOnce(catalog(3, 'intermediate UZ')).mockResolvedValue(catalog(4, 'current RU'));
    mockedAvailability.mockImplementation(async ({ date }) => ({
      date,
      timezone: 'Asia/Tashkent',
      settings_version: mockedOptions.mock.calls.at(-1)?.[0] === 'ru' ? 4 : 3,
      slots: ['09:00:00'],
    }) as never);

    fireEvent.click(screen.getByRole('link', { name: 'O‘zbekcha' }));
    expect(await screen.findByLabelText('Xizmat')).toHaveTextContent('SYNTHETIC intermediate UZ service');
    expect(screen.getByLabelText('Shifokor')).toHaveTextContent('SYNTHETIC intermediate UZ doctor');
    fireEvent.click(screen.getByRole('link', { name: 'Русский' }));
    expect(await screen.findByLabelText('Услуга')).toHaveTextContent('SYNTHETIC current RU service');
    expect(screen.getByLabelText('Врач')).toHaveTextContent('SYNTHETIC current RU doctor');

    await act(async () => { oldRefresh.resolve(catalog(2, 'obsolete RU')); });
    expect(screen.getByLabelText('Услуга')).toHaveTextContent('SYNTHETIC current RU service');
    expect(screen.getByLabelText('Врач')).toHaveTextContent('SYNTHETIC current RU doctor');
    expect(screen.getByLabelText('Услуга')).not.toHaveTextContent('SYNTHETIC obsolete RU service');
    expect(screen.getByRole('checkbox', { name: 'Я проверил(а) обновлённые условия и хочу продолжить.' })).not.toBeChecked();
    expect(screen.getByRole('button', { name: 'Отправить заявку' })).toBeDisabled();
    expect(mockedOptions.mock.calls.slice(beforeSubmit).map(([requestedLocale]) => requestedLocale)).toEqual(['ru', 'ru', 'uz-Latn', 'ru']);
    expect(mockedSubmitRecovery).toHaveBeenCalledTimes(1);
    expect(mockedCreateRequest).toHaveBeenCalledTimes(1);
  });

  it('does not start a policy options read for a 409 received after the booking page unmounts', async () => {
    const lateResponse = deferred<void>();
    const { unmount } = renderPage('/ru/booking');
    await chooseSlot();
    mockedCreateRequest.mockImplementationOnce(async () => {
      await lateResponse.promise;
      throw {
        isAxiosError: true,
        response: { status: 409, data: { detail: { code: 'booking_settings_version_conflict' } } },
      };
    });
    fireEvent.click(screen.getByRole('button', { name: 'Отправить заявку' }));
    await waitFor(() => expect(mockedCreateRequest).toHaveBeenCalledTimes(1));
    const optionsReads = mockedOptions.mock.calls.length;
    expect(mockedResolveRecovery).not.toHaveBeenCalled();

    unmount();
    await act(async () => { lateResponse.resolve(); });

    // The already sent definitive attempt still has its exact recovery record
    // resolved. Leaving the page must not start a now-unowned options refresh.
    expect(mockedResolveRecovery).toHaveBeenCalledTimes(1);
    expect(mockedSubmitRecovery).toHaveBeenCalledTimes(1);
    expect(mockedCreateRequest).toHaveBeenCalledTimes(1);
    expect(mockedOptions).toHaveBeenCalledTimes(optionsReads);
  });

  it('keeps remounted StrictMode booking options independent of the old 409 and refreshes the live page normally', async () => {
    const lateResponse = deferred<void>();
    const first = renderPage('/ru/booking');
    await chooseSlot();
    const policyConflict = {
      isAxiosError: true,
      response: { status: 409, data: { detail: { code: 'booking_settings_version_conflict' } } },
    };
    mockedCreateRequest.mockImplementationOnce(async () => {
      await lateResponse.promise;
      throw policyConflict;
    });
    fireEvent.click(screen.getByRole('button', { name: 'Отправить заявку' }));
    await waitFor(() => expect(mockedCreateRequest).toHaveBeenCalledTimes(1));

    first.unmount();
    render(
      <React.StrictMode>
        <MemoryRouter initialEntries={['/booking']}>
          <PatientBookingPage />
        </MemoryRouter>
      </React.StrictMode>,
    );
    await chooseSlot('uz-Latn');
    const liveReads = mockedOptions.mock.calls.length;
    await act(async () => { lateResponse.resolve(); });
    expect(mockedOptions).toHaveBeenCalledTimes(liveReads);
    expect(mockedResolveRecovery).toHaveBeenCalledTimes(1);
    expect(mockedSubmitRecovery).toHaveBeenCalledTimes(1);
    expect(screen.getByLabelText('Xizmat')).toHaveValue('cardiology');

    const currentCatalog: Awaited<ReturnType<typeof getPublicBookingOptions>> = {
      ...OPTIONS,
      settings_version: 2,
      services: [{ slug: 'cardiology', name: 'SYNTHETIC remounted current service' }],
      doctors: [{ slug: 'doctor-one', name: 'SYNTHETIC remounted current doctor' }],
    };
    mockedOptions.mockResolvedValueOnce(OPTIONS as never).mockResolvedValueOnce(currentCatalog);
    mockedCreateRequest.mockRejectedValueOnce(policyConflict);
    const submit = screen.getByRole('button', { name: 'So‘rov yuborish' });
    await waitFor(() => expect(submit).toBeEnabled());
    fireEvent.click(submit);
    await waitFor(() => expect(screen.getByLabelText('Xizmat')).toHaveTextContent('SYNTHETIC remounted current service'));
    expect(screen.getByLabelText('Shifokor')).toHaveTextContent('SYNTHETIC remounted current doctor');
    expect(mockedOptions.mock.calls.slice(liveReads).map(([requestedLocale]) => requestedLocale)).toEqual(['uz-Latn', 'uz-Latn']);
    expect(screen.getByRole('checkbox', { name: 'Yangilangan shartlarni tekshirdim va davom etmoqchiman.' })).not.toBeChecked();
    expect(screen.getByRole('button', { name: 'So‘rov yuborish' })).toBeDisabled();
    expect(mockedResolveRecovery).toHaveBeenCalledTimes(2);
    expect(mockedSubmitRecovery).toHaveBeenCalledTimes(2);
    expect(mockedCreateRequest).toHaveBeenCalledTimes(2);
  });

  it.each([
    { locale: 'ru', stage: 'options', policyChanged: true },
    { locale: 'uz-Latn', stage: 'options', policyChanged: true },
    { locale: 'ru', stage: 'availability', policyChanged: true },
    { locale: 'uz-Latn', stage: 'availability', policyChanged: true },
    { locale: 'ru', stage: 'options', policyChanged: false },
    { locale: 'uz-Latn', stage: 'availability', policyChanged: false },
  ] as const)('does not submit the stale $stage preflight from $locale after switching language (policy changed: $policyChanged)', async ({ locale, stage, policyChanged }) => {
    const ru = locale === 'ru';
    const currentCatalog: Awaited<ReturnType<typeof getPublicBookingOptions>> = {
      ...OPTIONS,
      settings_version: policyChanged ? 2 : 1,
      services: [{ slug: 'cardiology', name: 'SYNTHETIC current service' }],
      doctors: [{ slug: 'doctor-one', name: 'SYNTHETIC current doctor' }],
    };
    const oldAvailability: Awaited<ReturnType<typeof getPublicBookingAvailability>> = {
      date: todayInTashkent(), timezone: 'Asia/Tashkent', settings_version: 1, slots: ['09:00:00'],
    };
    const optionsResponse = deferred<Awaited<ReturnType<typeof getPublicBookingOptions>>>();
    const availabilityResponse = deferred<Awaited<ReturnType<typeof getPublicBookingAvailability>>>();
    renderPage(ru ? '/ru/booking' : '/booking');
    await chooseSlot(locale);
    const optionsReads = mockedOptions.mock.calls.length;
    const availabilityReads = mockedAvailability.mock.calls.length;
    if (stage === 'options') {
      mockedOptions.mockReturnValueOnce(optionsResponse.promise);
    } else {
      mockedAvailability.mockReturnValueOnce(availabilityResponse.promise);
    }
    fireEvent.click(screen.getByRole('button', { name: ru ? 'Отправить заявку' : 'So‘rov yuborish' }));
    await waitFor(() => {
      expect(mockedOptions).toHaveBeenCalledTimes(optionsReads + 1);
      expect(mockedAvailability).toHaveBeenCalledTimes(availabilityReads + (stage === 'availability' ? 1 : 0));
    });

    mockedOptions.mockResolvedValue(currentCatalog);
    const currentAvailability = { ...oldAvailability, settings_version: currentCatalog.settings_version };
    mockedAvailability.mockResolvedValue(currentAvailability);
    fireEvent.click(screen.getByRole('link', { name: ru ? 'O‘zbekcha' : 'Русский' }));
    const currentService = await screen.findByLabelText(ru ? 'Xizmat' : 'Услуга');
    expect(currentService).toHaveTextContent('SYNTHETIC current service');
    expect(screen.getByLabelText(ru ? 'Shifokor' : 'Врач')).toHaveTextContent('SYNTHETIC current doctor');
    expect(await screen.findByLabelText('09:00')).toBeChecked();

    // In the old path this is the response for the original preflight, not
    // the new locale's already accepted availability read.
    if (stage === 'options') {
      mockedAvailability.mockResolvedValue(oldAvailability);
      await act(async () => { optionsResponse.resolve(OPTIONS as never); });
    } else {
      await act(async () => { availabilityResponse.resolve(oldAvailability); });
    }
    expect(screen.getByLabelText(ru ? 'Xizmat' : 'Услуга')).toHaveTextContent('SYNTHETIC current service');
    expect(screen.getByLabelText(ru ? 'Shifokor' : 'Врач')).toHaveTextContent('SYNTHETIC current doctor');
    expect(await screen.findByText(ru ? 'Jadvalni tekshirib bo‘lmadi. Qayta urinib ko‘ring.'
      : 'Не удалось проверить расписание. Повторите попытку.', { exact: true })).toHaveAttribute('role', 'alert');
    expect(mockedCreateRecovery).not.toHaveBeenCalled();
    expect(mockedSubmitRecovery).not.toHaveBeenCalled();
    expect(mockedCreateRequest).not.toHaveBeenCalled();

    // A changed policy requires explicit acknowledgement before even a new click;
    // switching language alone must not be mistaken for accepting it.
    mockedAvailability.mockResolvedValue(currentAvailability);
    const submit = screen.getByRole('button', { name: ru ? 'So‘rov yuborish' : 'Отправить заявку' });
    const acknowledgement = ru ? 'Yangilangan shartlarni tekshirdim va davom etmoqchiman.'
      : 'Я проверил(а) обновлённые условия и хочу продолжить.';
    if (policyChanged) {
      const checkbox = screen.getByRole('checkbox', { name: acknowledgement });
      const policy = ru ? 'Yozilish shartlari o‘zgardi. Joriy variantlarni tekshiring va davom etishni tasdiqlang.'
        : 'Условия записи изменились. Проверьте текущие варианты и подтвердите продолжение.';
      expect(checkbox).toHaveAccessibleDescription(policy);
      expect(document.getElementById('booking-policy-status')).toHaveTextContent(policy);
      expect(screen.getByRole('alert')).not.toHaveTextContent(policy);
      expect(checkbox).not.toBeChecked();
      expect(submit).toBeDisabled();
      fireEvent.click(submit);
      expect(mockedCreateRecovery).not.toHaveBeenCalled();
      expect(mockedSubmitRecovery).not.toHaveBeenCalled();
      fireEvent.click(checkbox);
      expect(checkbox).toBeChecked();
    } else {
      expect(screen.queryByRole('checkbox', { name: acknowledgement })).not.toBeInTheDocument();
    }
    await waitFor(() => expect(submit).toBeEnabled());
    fireEvent.click(submit);
    await screen.findByRole('heading', { name: ru ? /So‘rov registratorga yuborildi/ : /Заявка отправлена регистратору/ });
    expect(mockedCreateRecovery).toHaveBeenCalledTimes(1);
    expect(mockedSubmitRecovery).toHaveBeenCalledTimes(1);
    expect(mockedCreateRequest).toHaveBeenCalledTimes(1);
    expect(mockedCreateRequest.mock.calls[0][0].expected_settings_version).toBe(currentCatalog.settings_version);
    expect(mockedCreateAppointment).not.toHaveBeenCalled();
    expect(mockedResubmitRequest).not.toHaveBeenCalled();
  });

  it('requires policy acknowledgement when the old preflight settles before the new locale catalog arrives', async () => {
    const oldRead = deferred<Awaited<ReturnType<typeof getPublicBookingOptions>>>();
    const newRead = deferred<Awaited<ReturnType<typeof getPublicBookingOptions>>>();
    renderPage('/ru/booking');
    await chooseSlot();
    const reads = mockedOptions.mock.calls.length;
    mockedOptions.mockReturnValueOnce(oldRead.promise).mockReturnValueOnce(newRead.promise);
    fireEvent.click(screen.getByRole('button', { name: 'Отправить заявку' }));
    await waitFor(() => expect(mockedOptions).toHaveBeenCalledTimes(reads + 1));
    fireEvent.click(screen.getByRole('link', { name: 'O‘zbekcha' }));
    await waitFor(() => expect(mockedOptions).toHaveBeenCalledTimes(reads + 2));

    await act(async () => { oldRead.resolve(OPTIONS as never); });
    expect(mockedCreateRecovery).not.toHaveBeenCalled();
    expect(mockedSubmitRecovery).not.toHaveBeenCalled();

    mockedAvailability.mockImplementation(async ({ date }) => ({
      date,
      timezone: 'Asia/Tashkent',
      settings_version: 2,
      slots: ['09:00:00'],
    }) as never);
    await act(async () => { newRead.resolve({ ...OPTIONS, settings_version: 2 } as never); });
    expect(await screen.findByRole('checkbox', { name: 'Yangilangan shartlarni tekshirdim va davom etmoqchiman.' })).not.toBeChecked();
    expect(screen.getByRole('button', { name: 'So‘rov yuborish' })).toBeDisabled();
    expect(mockedCreateRequest).not.toHaveBeenCalled();
  });

  it.each([
    { locale: 'ru', stage: 'options', exit: 'switch' },
    { locale: 'uz-Latn', stage: 'availability', exit: 'switch' },
    { locale: 'ru', stage: 'options', exit: 'unmount' },
    { locale: 'uz-Latn', stage: 'availability', exit: 'unmount' },
  ] as const)('does not replace the current error or send after a stale $stage rejection on $exit from $locale', async ({ locale, stage, exit }) => {
    const ru = locale === 'ru';
    const response = deferred<void>();
    const { unmount } = renderPage(ru ? '/ru/booking' : '/booking');
    await chooseSlot(locale);
    const optionsReads = mockedOptions.mock.calls.length;
    const availabilityReads = mockedAvailability.mock.calls.length;
    const rejectOldRead = async () => {
      await response.promise;
      throw new Error('synthetic old preflight rejected');
    };
    if (stage === 'options') mockedOptions.mockImplementationOnce(rejectOldRead);
    else mockedAvailability.mockImplementationOnce(rejectOldRead);
    fireEvent.click(screen.getByRole('button', { name: ru ? 'Отправить заявку' : 'So‘rov yuborish' }));
    await waitFor(() => {
      expect(mockedOptions).toHaveBeenCalledTimes(optionsReads + 1);
      expect(mockedAvailability).toHaveBeenCalledTimes(availabilityReads + (stage === 'availability' ? 1 : 0));
    });

    const currentError = ru ? 'Yozilish variantlarini yuklab bo‘lmadi. Qayta urinib ko‘ring.'
      : 'Не удалось загрузить варианты записи. Повторите попытку.';
    if (exit === 'switch') {
      mockedOptions.mockRejectedValueOnce(new Error('synthetic current catalog unavailable'));
      fireEvent.click(screen.getByRole('link', { name: ru ? 'O‘zbekcha' : 'Русский' }));
      expect(await screen.findByText(currentError, { exact: true })).toHaveAttribute('role', 'alert');
    } else {
      unmount();
    }
    const reads = mockedOptions.mock.calls.length;
    const slotReads = mockedAvailability.mock.calls.length;
    await act(async () => { response.resolve(); });
    if (exit === 'switch') {
      expect(screen.getByText(currentError, { exact: true })).toHaveAttribute('role', 'alert');
      expect(screen.queryByText(ru ? 'Jadvalni tekshirib bo‘lmadi. Qayta urinib ko‘ring.'
        : 'Не удалось проверить расписание. Повторите попытку.', { exact: true })).not.toBeInTheDocument();
    }
    expect(mockedOptions).toHaveBeenCalledTimes(reads);
    expect(mockedAvailability).toHaveBeenCalledTimes(slotReads);
    expect(mockedCreateRecovery).not.toHaveBeenCalled();
    expect(mockedSubmitRecovery).not.toHaveBeenCalled();
    expect(mockedCreateRequest).not.toHaveBeenCalled();
  });

  it.each([
    { reason: 'horizon', changed: true },
    { reason: 'pair', changed: true },
    { reason: 'slot', changed: true },
    { reason: 'unavailable', changed: true },
    { reason: 'slot', changed: false },
  ] as const)('does not lose acknowledgement after $reason rejects a preflight (policy changed: $changed)', async ({ reason, changed }) => {
    renderPage('/ru/booking');
    await chooseSlot();
    if (reason === 'horizon') {
      fireEvent.change(screen.getByLabelText('Дата'), { target: { value: nextCalendarDay(nextCalendarDay(todayInTashkent())) } });
      fireEvent.click(await screen.findByLabelText('09:00'));
    }
    const version = changed ? 2 : 1;
    const freshCatalog: Awaited<ReturnType<typeof getPublicBookingOptions>> = {
      ...OPTIONS,
      settings_version: version,
      booking_horizon_days: reason === 'horizon' ? 1 : OPTIONS.booking_horizon_days,
      compatible_pairs: reason === 'pair' ? [{ service_slug: 'cardiology', doctor_slug: 'doctor-two' }] : OPTIONS.compatible_pairs,
    };
    mockedOptions.mockResolvedValue(reason === 'unavailable'
      ? { ...freshCatalog, available: false, services: [], doctors: [], compatible_pairs: [] }
      : freshCatalog);
    mockedAvailability.mockImplementation(async ({ date }) => ({
      date,
      timezone: 'Asia/Tashkent',
      settings_version: version,
      slots: [reason === 'slot' ? '10:00:00' : '09:00:00'],
    }) as never);

    fireEvent.click(screen.getByRole('button', { name: 'Отправить заявку' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(reason === 'unavailable'
      ? 'Онлайн-запись сейчас недоступна.'
      : 'Выбранное время уже недоступно.');
    expect(mockedCreateRecovery).not.toHaveBeenCalled();
    expect(mockedSubmitRecovery).not.toHaveBeenCalled();

    const useUzbek = reason === 'unavailable';
    if (useUzbek) {
      // Public eligibility can recover without another version bump; reopening
      // the locale must not discard the review already required by v2.
      mockedOptions.mockResolvedValue(freshCatalog);
      fireEvent.click(screen.getByRole('link', { name: 'O‘zbekcha' }));
      await chooseSlot('uz-Latn');
    } else if (reason === 'pair') {
      fireEvent.change(await screen.findByLabelText('Услуга'), { target: { value: 'cardiology' } });
      fireEvent.change(screen.getByLabelText('Врач'), { target: { value: 'doctor-two' } });
      fireEvent.change(screen.getByLabelText('Дата'), { target: { value: todayInTashkent() } });
      fireEvent.click(await screen.findByLabelText('09:00'));
    } else if (reason === 'horizon') {
      fireEvent.change(screen.getByLabelText('Дата'), { target: { value: todayInTashkent() } });
      fireEvent.click(await screen.findByLabelText('09:00'));
    } else {
      fireEvent.click(await screen.findByLabelText('10:00'));
    }

    const submit = screen.getByRole('button', { name: useUzbek ? 'So‘rov yuborish' : 'Отправить заявку' });
    const acknowledgement = useUzbek ? 'Yangilangan shartlarni tekshirdim va davom etmoqchiman.'
      : 'Я проверил(а) обновлённые условия и хочу продолжить.';
    if (changed) {
      const checkbox = await screen.findByRole('checkbox', { name: acknowledgement });
      expect(checkbox).not.toBeChecked();
      expect(submit).toBeDisabled();
      fireEvent.click(submit);
      expect(mockedCreateRecovery).not.toHaveBeenCalled();
      expect(mockedSubmitRecovery).not.toHaveBeenCalled();
      fireEvent.click(checkbox);
      expect(checkbox).toBeChecked();
    } else {
      expect(screen.queryByRole('checkbox', { name: acknowledgement })).not.toBeInTheDocument();
    }
    await waitFor(() => expect(submit).toBeEnabled());
    fireEvent.click(submit);
    await screen.findByRole('heading', { name: useUzbek ? /So‘rov registratorga yuborildi/ : /Заявка отправлена регистратору/ });
    expect(mockedCreateRecovery).toHaveBeenCalledTimes(1);
    expect(mockedSubmitRecovery).toHaveBeenCalledTimes(1);
    expect(mockedCreateRequest).toHaveBeenCalledTimes(1);
    expect(mockedCreateRequest.mock.calls[0][0].expected_settings_version).toBe(version);
  });

  it('persists the exact serialized request before sending the mutation', async () => {
    const order: string[] = [];
    mockedCreateRecovery.mockImplementationOnce(async (input) => {
      order.push('persist');
      return {
        id: 'persisted-attempt',
        operation: input.operation,
        request_id: input.requestId ?? null,
        idempotency_key: input.idempotencyKey,
        request_body: input.requestBody,
        expires_at: new Date(Date.now() + 15 * 60_000).toISOString(),
      } as never;
    });
    mockedSubmitRecovery.mockImplementationOnce(async () => { order.push('submit'); });

    renderPage();
    await chooseSlot();
    fireEvent.click(screen.getByRole('button', { name: 'Отправить заявку' }));
    await screen.findByRole('heading', { name: /Заявка отправлена регистратору/ });

    expect(order).toEqual(['persist', 'submit']);
    const stored = mockedCreateRecovery.mock.calls[0][0];
    expect(stored.operation).toBe('create_request');
    expect(stored.idempotencyKey).toMatch(/^[0-9a-f-]{36}$/i);
    expect(stored.requestBody).toBe(JSON.stringify({
      service_slug: 'cardiology',
      doctor_slug: 'doctor-one',
      appointment_date: todayInTashkent(),
      appointment_time: '09:00',
      expected_settings_version: 1,
    }));
    expect(mockedSubmitRecovery.mock.calls[0][0].request_body).toBe(stored.requestBody);
    expect(mockedSubmitRecovery.mock.calls[0][0].idempotency_key).toBe(stored.idempotencyKey);
  });

  describe('reopening a time change', () => {
    const requestId = '3d7bdb53-c26e-46ed-81ec-9e7bdebd12ab';
    const request = { id: requestId, version: 4, status: 'needs_new_time' };
    const body = { expected_version: 4, appointment_date: todayInTashkent(), appointment_time: '09:00', expected_settings_version: 1 };
    beforeEach(() => {
      mockedGetRecovery.mockResolvedValue({
        id: 'server-attempt-id',
        operation: 'resubmit_request',
        request_id: requestId,
        idempotency_key: 'original-exact-key',
        request_body: JSON.stringify(body),
        expires_at: new Date(Date.now() + 900_000).toISOString(),
      } as never);
    });

    it.each([
      [{ ...request, status: 'pending', version: 5 }],
      [{ ...request, status: 'confirmed' }],
      [{ ...request, version: 6 }],
      [{ ...request, id: 'unrelated' }],
    ])('keeps replay hidden unless the original version still needs a time change (%o)', async (item) => {
      mockedListRequests.mockResolvedValueOnce([item] as never);
      renderPage();
      expect(await screen.findByRole('link', { name: 'Проверить заявку в личном кабинете' })).toHaveAttribute('href', '/patient');
      expect(screen.queryByRole('button', { name: 'Повторить ту же отправку' })).not.toBeInTheDocument();
      expect(mockedSubmitRecovery).not.toHaveBeenCalled();
      expect(mockedResolveRecovery).not.toHaveBeenCalled();
    });

    it('does not offer replay while checking a later page and preserves the original key', async () => {
      const pending = deferred<Awaited<ReturnType<typeof listPatientPublicBookingRequests>>>();
      mockedListRequests.mockResolvedValueOnce(Array(100).fill({ ...request, id: 'other' }))
        .mockReturnValueOnce(pending.promise);
      renderPage();
      await waitFor(() => expect(mockedListRequests).toHaveBeenCalledWith({ limit: 100, offset: 100 }));
      expect(screen.queryByRole('button', { name: 'Повторить ту же отправку' })).not.toBeInTheDocument();
      await act(async () => pending.resolve([request] as never));
      fireEvent.click(await screen.findByRole('button', { name: 'Повторить ту же отправку' }));
      await waitFor(() => expect(mockedResubmitRequest).toHaveBeenCalledWith(requestId, body, 'original-exact-key', 1));
    });

    it('keeps submission locked if the status check fails', async () => {
      mockedListRequests.mockRejectedValueOnce(new Error('offline'));
      renderPage();
      await screen.findByText(/Не удалось проверить незавершённую отправку/);
      expect(screen.queryByRole('button', { name: 'Повторить ту же отправку' })).not.toBeInTheDocument();
      expect(mockedSubmitRecovery).not.toHaveBeenCalled();
    });
  });

  it('restores and retries a server-owned attempt after the page is reopened', async () => {
    const record = {
      id: 'server-attempt-id',
      operation: 'create_request',
      request_id: null,
      idempotency_key: 'original-exact-key',
      request_body: '{ "service_slug" : "cardiology", "service_extra":1 }',
      expires_at: new Date(Date.now() + 15 * 60_000).toISOString(),
    } as const;
    mockedGetRecovery.mockResolvedValueOnce(record as never);
    mockedSubmitRecovery.mockResolvedValueOnce();

    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Повторить ту же отправку' }));
    await screen.findByRole('heading', { name: /Заявка отправлена регистратору/ });

    expect(mockedCreateRecovery).not.toHaveBeenCalled();
    expect(mockedSubmitRecovery).toHaveBeenCalledWith(record, 1);
    expect(mockedResolveRecovery).toHaveBeenCalledWith(record.id, 1);
  });

  it.each([
    { locale: 'ru', operation: 'create_request', originalAvailable: true },
    { locale: 'uz-Latn', operation: 'confirmed_appointment', originalAvailable: true },
    { locale: 'ru', operation: 'create_request', originalAvailable: false },
  ] as const)('summarizes only the successful restored $operation in $locale (original pair available: $originalAvailable)', async ({ locale, operation, originalAvailable }) => {
    const ru = locale === 'ru';
    const date = todayInTashkent();
    const pendingDate = nextCalendarDay(date);
    // B is an independent post-login selection, not the server-owned attempt A.
    savePublicBookingSelection({
      locale, serviceSlug: 'cardiology', doctorSlug: 'doctor-one', date: pendingDate,
      time: '09:00', settingsVersion: 1, createdAt: Date.now(),
    });
    const originalBody = JSON.stringify({
      service_slug: 'echo', doctor_slug: 'doctor-two', appointment_date: date,
      appointment_time: '10:00:00', expected_settings_version: 1,
    });
    const record = {
      id: 'synthetic-recovery-a', operation, request_id: null,
      idempotency_key: 'original-exact-key', request_body: originalBody,
      expires_at: new Date(Date.now() + 900_000).toISOString(),
    } as const;
    const catalog = (russian: boolean) => ({
      ...OPTIONS,
      services: [{ slug: 'cardiology', name: 'SYNTHETIC unrelated B service' },
        ...(originalAvailable ? [{ slug: 'echo', name: russian ? 'SYNTHETIC A service RU' : 'SYNTHETIC A service UZ' }] : [])],
      doctors: [{ slug: 'doctor-one', name: 'SYNTHETIC unrelated B doctor' },
        ...(originalAvailable ? [{ slug: 'doctor-two', name: russian ? 'SYNTHETIC A doctor RU' : 'SYNTHETIC A doctor UZ' }] : [])],
      compatible_pairs: [{ service_slug: 'cardiology', doctor_slug: 'doctor-one' },
        ...(originalAvailable ? [{ service_slug: 'echo', doctor_slug: 'doctor-two' }] : [])],
    });
    mockedOptions.mockResolvedValue(catalog(ru));
    mockedGetRecovery.mockResolvedValueOnce(record);
    mockedSubmitRecovery.mockResolvedValueOnce();
    renderPage(ru ? '/ru/booking' : '/booking');
    const retry = await screen.findByRole('button', { name: ru ? 'Повторить ту же отправку' : 'Ayni yuborishni takrorlash' });
    expect(await screen.findByLabelText(ru ? 'Дата' : 'Sana')).toHaveValue(pendingDate);
    expect(mockedSubmitRecovery).not.toHaveBeenCalled();
    fireEvent.click(retry);
    const heading = operation === 'confirmed_appointment'
      ? (ru ? 'Запись подтверждена.' : 'Qabul tasdiqlandi.')
      : (ru ? /Заявка отправлена регистратору/ : /So‘rov registratorga yuborildi/);
    await screen.findByRole('heading', { name: heading });
    const summary = (russian: boolean) => 'SYNTHETIC A service ' + (russian ? 'RU' : 'UZ')
      + ' · SYNTHETIC A doctor ' + (russian ? 'RU' : 'UZ') + ' · ' + date + ' 10:00';
    expect(screen.queryByText(/SYNTHETIC unrelated B service ·/)).not.toBeInTheDocument();
    if (originalAvailable) expect(await screen.findByText(summary(ru), { exact: true })).toBeInTheDocument();
    else expect(screen.queryByText(/SYNTHETIC A service/)).not.toBeInTheDocument();

    mockedOptions.mockResolvedValue(catalog(!ru));
    fireEvent.click(screen.getByRole('link', { name: ru ? 'O‘zbekcha' : 'Русский' }));
    await screen.findByRole('heading', { name: operation === 'confirmed_appointment'
      ? (ru ? 'Qabul tasdiqlandi.' : 'Запись подтверждена.')
      : (ru ? /So‘rov registratorga yuborildi/ : /Заявка отправлена регистратору/) });
    if (originalAvailable) expect(await screen.findByText(summary(!ru), { exact: true })).toBeInTheDocument();
    expect(screen.queryByText(/SYNTHETIC unrelated B service ·/)).not.toBeInTheDocument();
    expect(mockedSubmitRecovery).toHaveBeenCalledExactlyOnceWith(record, 1);
    expect(mockedResolveRecovery).toHaveBeenCalledExactlyOnceWith(record.id, 1);
    expect(mockedCreateRecovery).not.toHaveBeenCalled();
  });

  it('does not borrow an unrelated pair to summarize a restored time change', async () => {
    const originalId = '3d7bdb53-c26e-46ed-81ec-9e7bdebd12ab';
    const date = todayInTashkent();
    savePublicBookingSelection({
      locale: 'ru', serviceSlug: 'cardiology', doctorSlug: 'doctor-one', date,
      time: '09:00', settingsVersion: 1, createdAt: Date.now(),
    });
    const record = {
      id: 'synthetic-recovery-a', operation: 'resubmit_request', request_id: originalId,
      idempotency_key: 'original-exact-key',
      request_body: JSON.stringify({ expected_version: 4, appointment_date: date, appointment_time: '10:00', expected_settings_version: 1 }),
      expires_at: new Date(Date.now() + 900_000).toISOString(),
    } as const;
    mockedGetRecovery.mockResolvedValueOnce(record);
    mockedListRequests.mockResolvedValueOnce([{ id: originalId, status: 'needs_new_time', version: 4 }] as never);
    mockedSubmitRecovery.mockResolvedValueOnce();
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Повторить ту же отправку' }));
    await screen.findByRole('heading', { name: /Новое время отправлено регистратору/ });
    expect(screen.queryByText(/Кардиология · Врач Один/)).not.toBeInTheDocument();
    expect(mockedSubmitRecovery).toHaveBeenCalledExactlyOnceWith(record, 1);
    expect(mockedResolveRecovery).toHaveBeenCalledExactlyOnceWith(record.id, 1);
    expect(mockedCreateRecovery).not.toHaveBeenCalled();
  });

  it('still summarizes a fresh successful booking from its own exact payload', async () => {
    renderPage();
    await chooseSlot();
    fireEvent.click(screen.getByRole('button', { name: 'Отправить заявку' }));
    await screen.findByRole('heading', { name: /Заявка отправлена регистратору/ });
    expect(screen.getByText('Кардиология · Врач Один · ' + todayInTashkent() + ' 09:00', { exact: true })).toBeInTheDocument();
    expect(mockedSubmitRecovery).toHaveBeenCalledTimes(1);
    expect(mockedCreateRecovery).toHaveBeenCalledTimes(1);
  });

  it.each([
    { outcome: 'resolved', switchOwner: true },
    { outcome: 'rejected', switchOwner: true },
    { outcome: 'resolved', switchOwner: false },
    { outcome: 'rejected', switchOwner: false },
  ] as const)('guards definitive completion while cleanup is $outcome (session switched: $switchOwner)', async ({ outcome, switchOwner }) => {
    const date = todayInTashkent();
    const recordA = {
      id: 'synthetic-recovery-a', operation: 'create_request', request_id: null,
      idempotency_key: 'key-a',
      request_body: JSON.stringify({ service_slug: 'cardiology', doctor_slug: 'doctor-one',
        appointment_date: date, appointment_time: '10:00', expected_settings_version: 1 }),
      expires_at: new Date(Date.now() + 900_000).toISOString(),
    } as const;
    const recordB = { ...recordA, id: 'synthetic-recovery-b', idempotency_key: 'key-b' };
    let finishCleanup!: () => void;
    let failCleanup!: (error: Error) => void;
    const cleanup = new Promise<void>((resolve, reject) => { finishCleanup = resolve; failCleanup = reject; });
    mockedGetRecovery.mockResolvedValueOnce(recordA);
    mockedSubmitRecovery.mockResolvedValueOnce();
    mockedResolveRecovery.mockReturnValueOnce(cleanup);
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Повторить ту же отправку' }));
    await waitFor(() => expect(mockedResolveRecovery).toHaveBeenCalledExactlyOnceWith(recordA.id, 1));
    if (switchOwner) {
      mockedAuthSessionGeneration.mockReturnValue(2);
      mockedAuthState.mockReturnValue({ token: 'synthetic-other-patient', profile: { role: 'Patient' } } as never);
      mockedGetRecovery.mockResolvedValue(recordB);
      fireEvent.click(screen.getByRole('link', { name: 'O‘zbekcha' }));
      await waitFor(() => expect(mockedGetRecovery).toHaveBeenCalledWith(2));
    }
    await act(async () => {
      if (outcome === 'resolved') finishCleanup();
      else failCleanup(new Error('synthetic cleanup unavailable'));
    });
    if (switchOwner) {
      expect(screen.queryByRole('heading', { name: /So‘rov registratorga yuborildi/ })).not.toBeInTheDocument();
      expect(screen.queryByText(/Кардиология · Врач Один/)).not.toBeInTheDocument();
      expect(await screen.findByRole('button', { name: 'Ayni yuborishni takrorlash' })).toBeEnabled();
      expect(mockedSubmitRecovery).toHaveBeenCalledExactlyOnceWith(recordA, 1);
      expect(mockedCreateRecovery).not.toHaveBeenCalled();
      // Current patient B can explicitly retry their own record, never A.
      fireEvent.click(screen.getByRole('button', { name: 'Ayni yuborishni takrorlash' }));
      await waitFor(() => expect(mockedSubmitRecovery).toHaveBeenLastCalledWith(recordB, 2));
    } else {
      await screen.findByRole('heading', { name: /Заявка отправлена регистратору/ });
      expect(screen.getByText('Кардиология · Врач Один · ' + date + ' 10:00', { exact: true })).toBeInTheDocument();
      expect(mockedSubmitRecovery).toHaveBeenCalledExactlyOnceWith(recordA, 1);
      expect(mockedCreateRecovery).not.toHaveBeenCalled();
    }
  });

  it('hides a previously definitive completion after a patient session changes on the retained page', async () => {
    renderPage();
    await chooseSlot();
    fireEvent.click(screen.getByRole('button', { name: 'Отправить заявку' }));
    await screen.findByRole('heading', { name: /Заявка отправлена регистратору/ });
    expect(screen.getByText(/Кардиология · Врач Один/)).toBeInTheDocument();
    mockedAuthSessionGeneration.mockReturnValue(2);
    mockedAuthState.mockReturnValue({ token: 'synthetic-other-patient', profile: { role: 'Patient' } } as never);
    fireEvent.click(screen.getByRole('link', { name: 'O‘zbekcha' }));
    await waitFor(() => expect(mockedGetRecovery).toHaveBeenCalledWith(2));
    expect(screen.queryByRole('heading', { name: /So‘rov registratorga yuborildi/ })).not.toBeInTheDocument();
    expect(screen.queryByText(/Кардиология · Врач Один/)).not.toBeInTheDocument();
    expect(await screen.findByLabelText('Xizmat')).toBeEnabled();
    expect(mockedSubmitRecovery).toHaveBeenCalledTimes(1);
    expect(mockedCreateRecovery).toHaveBeenCalledTimes(1);
  });

  it.each(['authStateChanged', 'authSessionEnded'] as const)('invalidates a completed result by %s alone, without navigation or interaction', async (eventName) => {
    renderPage();
    await chooseSlot();
    fireEvent.click(screen.getByRole('button', { name: 'Отправить заявку' }));
    await screen.findByRole('heading', { name: /Заявка отправлена регистратору/ });
    expect(screen.getByText(/Кардиология · Врач Один/)).toBeInTheDocument();
    const recordB = {
      id: 'synthetic-recovery-b', operation: 'create_request', request_id: null, idempotency_key: 'key-b',
      request_body: JSON.stringify({ service_slug: 'cardiology', doctor_slug: 'doctor-one',
        appointment_date: todayInTashkent(), appointment_time: '10:00', expected_settings_version: 1 }),
      expires_at: new Date(Date.now() + 900_000).toISOString(),
    } as const;
    if (eventName === 'authSessionEnded') {
      mockedAuthSessionGeneration.mockReturnValue(2);
      mockedAuthState.mockReturnValue({ token: null, profile: { role: 'Patient' } } as never);
      await act(async () => { window.dispatchEvent(new Event('authSessionEnded')); });
      expect(screen.queryByRole('heading', { name: /Заявка отправлена регистратору/ })).not.toBeInTheDocument();
      expect(screen.queryByText(/Кардиология · Врач Один/)).not.toBeInTheDocument();
    }
    const generationB = eventName === 'authSessionEnded' ? 3 : 2;
    mockedAuthSessionGeneration.mockReturnValue(generationB);
    mockedAuthState.mockReturnValue({ token: 'synthetic-other-patient', profile: { role: 'Patient' } } as never);
    mockedGetRecovery.mockResolvedValue(recordB);
    await act(async () => { window.dispatchEvent(new Event('authStateChanged')); });
    expect(screen.queryByRole('heading', { name: /Заявка отправлена регистратору/ })).not.toBeInTheDocument();
    expect(screen.queryByText(/Кардиология · Врач Один/)).not.toBeInTheDocument();
    expect(await screen.findByRole('button', { name: 'Повторить ту же отправку' })).toBeEnabled();
    expect(mockedGetRecovery).toHaveBeenCalledWith(generationB);
    expect(screen.getByTestId('current-path')).toHaveTextContent('/ru/booking');
    expect(mockedSubmitRecovery).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'Повторить ту же отправку' }));
    await waitFor(() => expect(mockedSubmitRecovery).toHaveBeenLastCalledWith(recordB, generationB));
    expect(mockedCreateRecovery).toHaveBeenCalledTimes(1);
  });

  it.each(['resolved', 'rejected'] as const)('does not overwrite B recovery when A definitive error cleanup is %s', async (outcome) => {
    const date = todayInTashkent();
    const recordA = {
      id: 'synthetic-recovery-a', operation: 'create_request', request_id: null,
      idempotency_key: 'key-a', request_body: JSON.stringify({ service_slug: 'cardiology', doctor_slug: 'doctor-one',
        appointment_date: date, appointment_time: '10:00', expected_settings_version: 1 }),
      expires_at: new Date(Date.now() + 900_000).toISOString(),
    } as const;
    const recordB = { ...recordA, id: 'synthetic-recovery-b', idempotency_key: 'key-b' };
    let finishCleanup!: () => void;
    let failCleanup!: (error: Error) => void;
    const cleanup = new Promise<void>((resolve, reject) => { finishCleanup = resolve; failCleanup = reject; });
    mockedGetRecovery.mockResolvedValueOnce(recordA);
    mockedSubmitRecovery.mockRejectedValueOnce({ isAxiosError: true,
      response: { status: 409, data: { detail: { code: 'booking_request_duplicate' } } } });
    mockedResolveRecovery.mockReturnValueOnce(cleanup);
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Повторить ту же отправку' }));
    await waitFor(() => expect(mockedResolveRecovery).toHaveBeenCalledExactlyOnceWith(recordA.id, 1));
    mockedAuthSessionGeneration.mockReturnValue(2);
    mockedAuthState.mockReturnValue({ token: 'synthetic-other-patient', profile: { role: 'Patient' } } as never);
    mockedGetRecovery.mockResolvedValue(recordB);
    // Keep the existing route and force no navigation. The new recovery
    // must be read as a consequence of the actual auth notification.
    await act(async () => { window.dispatchEvent(new Event('authStateChanged')); });
    await waitFor(() => expect(mockedGetRecovery).toHaveBeenCalledWith(2));
    await act(async () => {
      if (outcome === 'resolved') finishCleanup();
      else failCleanup(new Error('synthetic old cleanup unavailable'));
    });
    expect(screen.queryByText(/У вас уже есть активная заявка/)).not.toBeInTheDocument();
    const retry = await screen.findByRole('button', { name: 'Повторить ту же отправку' });
    expect(retry).toBeEnabled();
    expect(mockedSubmitRecovery).toHaveBeenCalledExactlyOnceWith(recordA, 1);
    expect(mockedCreateRecovery).not.toHaveBeenCalled();
    fireEvent.click(retry);
    await waitFor(() => expect(mockedSubmitRecovery).toHaveBeenLastCalledWith(recordB, 2));
    expect(mockedCreateRecovery).not.toHaveBeenCalled();
  });

  it.each([
    { stage: 'prepare', outcome: 'resolved' },
    { stage: 'prepare', outcome: 'rejected' },
    { stage: 'submit', outcome: 'resolved' },
    { stage: 'submit', outcome: 'rejected' },
  ] as const)('keeps B recovery when old A $stage is $outcome before cleanup', async ({ stage, outcome }) => {
    const date = todayInTashkent();
    const recordA = {
      id: 'synthetic-recovery-a', operation: 'create_request', request_id: null,
      idempotency_key: 'key-a', request_body: JSON.stringify({ service_slug: 'cardiology', doctor_slug: 'doctor-one',
        appointment_date: date, appointment_time: '10:00', expected_settings_version: 1 }),
      expires_at: new Date(Date.now() + 900_000).toISOString(),
    } as const;
    const recordB = { ...recordA, id: 'synthetic-recovery-b', idempotency_key: 'key-b' };
    let finishPreparation!: (value: NonNullable<Awaited<ReturnType<typeof getPatientPublicBookingAttemptRecovery>>>) => void;
    let failPreparation!: (error: unknown) => void;
    const preparation = new Promise<NonNullable<Awaited<ReturnType<typeof getPatientPublicBookingAttemptRecovery>>>>((resolve, reject) => { finishPreparation = resolve; failPreparation = reject; });
    let finishSubmission!: () => void;
    let failSubmission!: (error: unknown) => void;
    const submission = new Promise<void>((resolve, reject) => { finishSubmission = resolve; failSubmission = reject; });
    if (stage === 'prepare') {
      mockedCreateRecovery.mockReturnValueOnce(preparation);
      renderPage();
      await chooseSlot();
      fireEvent.click(screen.getByRole('button', { name: 'Отправить заявку' }));
      await waitFor(() => expect(mockedCreateRecovery).toHaveBeenCalledTimes(1));
    } else {
      mockedGetRecovery.mockResolvedValueOnce(recordA);
      mockedSubmitRecovery.mockReturnValueOnce(submission);
      renderPage();
      fireEvent.click(await screen.findByRole('button', { name: 'Повторить ту же отправку' }));
      await waitFor(() => expect(mockedSubmitRecovery).toHaveBeenCalledExactlyOnceWith(recordA, 1));
    }
    const priorReadCount = mockedGetRecovery.mock.calls.length;
    mockedAuthSessionGeneration.mockReturnValue(2);
    mockedAuthState.mockReturnValue({ token: 'synthetic-other-patient', profile: { role: 'Patient' } } as never);
    mockedGetRecovery.mockResolvedValue(recordB);
    await act(async () => { window.dispatchEvent(new Event('authStateChanged')); });
    await waitFor(() => expect(mockedGetRecovery).toHaveBeenCalledWith(2));
    await act(async () => {
      if (stage === 'prepare') {
        if (outcome === 'resolved') {
          // The mocked response carries precisely the original create request bytes.
          const original = mockedCreateRecovery.mock.calls[0][0];
          finishPreparation({
            ...recordA, idempotency_key: original.idempotencyKey,
            request_body: original.requestBody,
          });
        } else failPreparation({ isAxiosError: true, request: {} });
      } else if (outcome === 'resolved') finishSubmission();
      else failSubmission({ isAxiosError: true, request: {} });
    });
    expect(mockedGetRecovery).toHaveBeenCalledTimes(priorReadCount + 1);
    expect(mockedSubmitRecovery).toHaveBeenCalledTimes(stage === 'submit' ? 1 : 0);
    expect(mockedResolveRecovery).not.toHaveBeenCalled();
    expect(screen.queryByRole('heading', { name: /Заявка отправлена регистратору/ })).not.toBeInTheDocument();
    const retry = await screen.findByRole('button', { name: 'Повторить ту же отправку' });
    expect(retry).toBeEnabled();
    fireEvent.click(retry);
    await waitFor(() => expect(mockedSubmitRecovery).toHaveBeenLastCalledWith(recordB, 2));
    expect(mockedCreateRecovery).toHaveBeenCalledTimes(stage === 'prepare' ? 1 : 0);
    expect(mockedResolveRecovery).not.toHaveBeenCalledWith(recordA.id, 1);
  });

  it('does not transfer a stale failed preparation error to a new patient without a pending attempt', async () => {
    let failPreparation!: (error: unknown) => void;
    mockedCreateRecovery.mockReturnValueOnce(new Promise((_resolve, reject) => { failPreparation = reject; }));
    renderPage();
    await chooseSlot();
    fireEvent.click(screen.getByRole('button', { name: 'Отправить заявку' }));
    await waitFor(() => expect(mockedCreateRecovery).toHaveBeenCalledTimes(1));
    const priorReadCount = mockedGetRecovery.mock.calls.length;
    mockedAuthSessionGeneration.mockReturnValue(2);
    mockedAuthState.mockReturnValue({ token: 'synthetic-other-patient', profile: { role: 'Patient' } } as never);
    mockedGetRecovery.mockResolvedValue(null);
    await act(async () => { window.dispatchEvent(new Event('authStateChanged')); });
    await waitFor(() => expect(mockedGetRecovery).toHaveBeenCalledWith(2));
    await act(async () => { failPreparation({ isAxiosError: true, request: {} }); });
    expect(mockedGetRecovery).toHaveBeenCalledTimes(priorReadCount + 1);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByLabelText('Услуга')).toBeEnabled();
    expect(mockedCreateRecovery).toHaveBeenCalledTimes(1);
    expect(mockedSubmitRecovery).not.toHaveBeenCalled();
    expect(mockedResolveRecovery).not.toHaveBeenCalled();
  });

  it('preserves same-owner recovery of a lost preparation response and the original serialized key', async () => {
    let stored: Awaited<ReturnType<typeof getPatientPublicBookingAttemptRecovery>> = null;
    mockedCreateRecovery.mockImplementationOnce(async (input) => {
      stored = {
        id: 'synthetic-prepared-a', operation: input.operation, request_id: input.requestId ?? null,
        idempotency_key: input.idempotencyKey, request_body: input.requestBody,
        expires_at: new Date(Date.now() + 900_000).toISOString(),
      };
      mockedGetRecovery.mockResolvedValue(stored);
      throw { isAxiosError: true, request: {} };
    });
    renderPage();
    await chooseSlot();
    fireEvent.click(screen.getByRole('button', { name: 'Отправить заявку' }));
    const retry = await screen.findByRole('button', { name: 'Повторить ту же отправку' });
    expect(retry).toBeEnabled();
    expect(mockedGetRecovery).toHaveBeenCalledTimes(2);
    expect(mockedCreateRecovery).toHaveBeenCalledTimes(1);
    expect(mockedSubmitRecovery).not.toHaveBeenCalled();
    fireEvent.click(retry);
    await screen.findByRole('heading', { name: /Заявка отправлена регистратору/ });
    expect(stored).not.toBeNull();
    expect(mockedSubmitRecovery).toHaveBeenCalledExactlyOnceWith(stored, 1);
    expect(mockedCreateRecovery).toHaveBeenCalledTimes(1);
  });

  it('retires the completed A selection on an event-only switch to B', async () => {
    renderPage();
    await chooseSlot();
    fireEvent.click(screen.getByRole('button', { name: 'Отправить заявку' }));
    await screen.findByRole('heading', { name: /Заявка отправлена регистратору/ });
    mockedAuthSessionGeneration.mockReturnValue(2);
    mockedAuthState.mockReturnValue({ token: 'synthetic-other-patient', profile: { role: 'Patient' } } as never);
    await act(async () => { window.dispatchEvent(new Event('authStateChanged')); });
    const service = await screen.findByLabelText('Услуга');
    expect(service).toBeEnabled();
    expect(service).toHaveValue('');
    expect(screen.getByLabelText('Врач')).toHaveValue('');
    expect(screen.getByLabelText('Дата')).toHaveValue('');
    expect(screen.queryByLabelText('09:00')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Отправить заявку' })).toBeDisabled();
    expect(mockedSubmitRecovery).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])('preserves an anonymous choice at first login (previous patient retired: %s)', async (hadPatient) => {
    if (!hadPatient) {
      mockedAuthState.mockReturnValue({ token: null, profile: null } as never);
    }
    renderPage();
    if (hadPatient) {
      await chooseSlot();
      mockedAuthSessionGeneration.mockReturnValue(2);
      mockedAuthState.mockReturnValue({ token: null, profile: null } as never);
      await act(async () => { window.dispatchEvent(new Event('authSessionEnded')); });
      expect(screen.getByLabelText('Услуга')).toHaveValue('');
    }
    await chooseSlot();
    const generation = hadPatient ? 3 : 2;
    mockedAuthSessionGeneration.mockReturnValue(generation);
    mockedAuthState.mockReturnValue({ token: 'synthetic-patient-b', profile: { role: 'Patient' } } as never);
    await act(async () => { window.dispatchEvent(new Event('authStateChanged')); });
    expect(screen.getByLabelText('Услуга')).toHaveValue('cardiology');
    expect(screen.getByLabelText('Врач')).toHaveValue('doctor-one');
    expect(screen.getByLabelText('Дата')).toHaveValue(todayInTashkent());
    expect(screen.getByLabelText('09:00')).toBeChecked();
    expect(await screen.findByRole('button', { name: 'Отправить заявку' })).toBeEnabled();
    expect(mockedCreateRecovery).not.toHaveBeenCalled();
    expect(mockedSubmitRecovery).not.toHaveBeenCalled();
  });

  it.each(['preflight', 'submit'] as const)('allows B recovery before old A $stage settles and keeps B pending when A returns', async (stage) => {
    const date = todayInTashkent();
    const recordA = {
      id: 'synthetic-recovery-a', operation: 'create_request', request_id: null, idempotency_key: 'key-a',
      request_body: JSON.stringify({ service_slug: 'cardiology', doctor_slug: 'doctor-one',
        appointment_date: date, appointment_time: '10:00', expected_settings_version: 1 }),
      expires_at: new Date(Date.now() + 900_000).toISOString(),
    } as const;
    const recordB = { ...recordA, id: 'synthetic-recovery-b', idempotency_key: 'key-b' };
    const oldResponse = deferred<void>();
    const oldOptions = deferred<Awaited<ReturnType<typeof getPublicBookingOptions>>>();
    const newResponse = deferred<void>();
    if (stage === 'preflight') {
      renderPage();
      await chooseSlot();
      const reads = mockedOptions.mock.calls.length;
      mockedOptions.mockReturnValueOnce(oldOptions.promise);
      fireEvent.click(screen.getByRole('button', { name: 'Отправить заявку' }));
      await waitFor(() => expect(mockedOptions).toHaveBeenCalledTimes(reads + 1));
    } else {
      mockedGetRecovery.mockResolvedValueOnce(recordA);
      mockedSubmitRecovery.mockReturnValueOnce(oldResponse.promise);
      renderPage();
      fireEvent.click(await screen.findByRole('button', { name: 'Повторить ту же отправку' }));
      await waitFor(() => expect(mockedSubmitRecovery).toHaveBeenCalledExactlyOnceWith(recordA, 1));
    }
    mockedAuthSessionGeneration.mockReturnValue(2);
    mockedAuthState.mockReturnValue({ token: 'synthetic-other-patient', profile: { role: 'Patient' } } as never);
    mockedGetRecovery.mockResolvedValue(recordB);
    await act(async () => { window.dispatchEvent(new Event('authStateChanged')); });
    await waitFor(() => expect(mockedGetRecovery).toHaveBeenCalledWith(2));
    const retryB = screen.getByRole('button', { name: 'Повторить ту же отправку' });
    expect(retryB).toBeEnabled();
    mockedSubmitRecovery.mockReturnValueOnce(newResponse.promise);
    fireEvent.click(retryB);
    await waitFor(() => expect(mockedSubmitRecovery).toHaveBeenLastCalledWith(recordB, 2));
    expect(retryB).toBeDisabled();
    await act(async () => {
      if (stage === 'preflight') oldOptions.resolve(OPTIONS as never);
      else oldResponse.resolve();
    });
    expect(retryB).toBeDisabled();
    expect(mockedSubmitRecovery).toHaveBeenCalledTimes(stage === 'submit' ? 2 : 1);
    expect(mockedCreateRecovery).not.toHaveBeenCalled();
    expect(mockedResolveRecovery).not.toHaveBeenCalledWith(recordA.id, 1);
    await act(async () => { newResponse.resolve(); });
    await screen.findByRole('heading', { name: /Заявка отправлена регистратору/ });
    expect(mockedResolveRecovery).toHaveBeenCalledExactlyOnceWith(recordB.id, 2);
  });

  it('expires the prior patient resubmit route instead of reusing its request after an account switch', async () => {
    const requestId = '3d7bdb53-c26e-46ed-81ec-9e7bdebd12ab';
    renderPage('/ru/booking', {
      publicBookingResubmit: { requestId, expectedVersion: 4, serviceSlug: 'cardiology', doctorSlug: 'doctor-one' },
    });
    fireEvent.change(await screen.findByLabelText('Дата'), { target: { value: todayInTashkent() } });
    fireEvent.click(await screen.findByLabelText('09:00'));
    expect(screen.getByRole('button', { name: 'Отправить новое время' })).toBeEnabled();
    mockedAuthSessionGeneration.mockReturnValue(2);
    mockedAuthState.mockReturnValue({ token: 'synthetic-other-patient', profile: { role: 'Patient' } } as never);
    await act(async () => { window.dispatchEvent(new Event('authStateChanged')); });
    expect(await screen.findByText(/Данные для изменения прежней заявки устарели или потеряны/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Отправить новое время' })).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Дата')).not.toBeInTheDocument();
    expect(mockedCreateRecovery).not.toHaveBeenCalled();
    expect(mockedSubmitRecovery).not.toHaveBeenCalled();
  });

  it.each(['resolved', 'rejected'] as const)('reloads current patient catalog while the old 409 refresh is pending and ignores it when %s', async (outcome) => {
    const oldCatalog = { ...OPTIONS, settings_version: 2,
      services: [{ slug: 'cardiology', name: 'SYNTHETIC stale A service' }] };
    const newCatalog = { ...OPTIONS, settings_version: 3,
      services: [{ slug: 'cardiology', name: 'SYNTHETIC current B service' }] };
    let finish!: (result: Awaited<ReturnType<typeof getPublicBookingOptions>>) => void;
    let fail!: (error: Error) => void;
    const pending = new Promise<Awaited<ReturnType<typeof getPublicBookingOptions>>>((resolve, reject) => { finish = resolve; fail = reject; });
    renderPage();
    await chooseSlot();
    const reads = mockedOptions.mock.calls.length;
    mockedOptions.mockResolvedValueOnce(OPTIONS as never).mockReturnValueOnce(pending);
    mockedCreateRequest.mockRejectedValueOnce({ isAxiosError: true,
      response: { status: 409, data: { detail: { code: 'booking_settings_version_conflict' } } } });
    fireEvent.click(screen.getByRole('button', { name: 'Отправить заявку' }));
    await waitFor(() => expect(mockedOptions).toHaveBeenCalledTimes(reads + 2));
    mockedOptions.mockResolvedValue(newCatalog);
    mockedAuthSessionGeneration.mockReturnValue(2);
    mockedAuthState.mockReturnValue({ token: 'synthetic-other-patient', profile: { role: 'Patient' } } as never);
    await act(async () => { window.dispatchEvent(new Event('authStateChanged')); });
    await waitFor(() => expect(mockedOptions).toHaveBeenCalledTimes(reads + 3));
    expect(await screen.findByLabelText('Услуга')).toHaveTextContent('SYNTHETIC current B service');
    expect(screen.getByLabelText('Услуга')).toBeEnabled();
    await act(async () => {
      if (outcome === 'resolved') finish(oldCatalog);
      else fail(new Error('synthetic old refresh failed'));
    });
    expect(screen.getByLabelText('Услуга')).toHaveTextContent('SYNTHETIC current B service');
    expect(screen.getByLabelText('Услуга')).not.toHaveTextContent('SYNTHETIC stale A service');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByLabelText('Услуга')).toBeEnabled();
    expect(mockedCreateRecovery).toHaveBeenCalledTimes(1);
    expect(mockedSubmitRecovery).toHaveBeenCalledTimes(1);
  });

  it.each(['resolved', 'rejected'] as const)('does not replace B slots with an old 409 availability refresh that %s', async (outcome) => {
    const dateA = todayInTashkent();
    const dateB = nextCalendarDay(dateA);
    let finish!: (result: Awaited<ReturnType<typeof getPublicBookingAvailability>>) => void;
    let fail!: (error: Error) => void;
    const pending = new Promise<Awaited<ReturnType<typeof getPublicBookingAvailability>>>((resolve, reject) => { finish = resolve; fail = reject; });
    renderPage();
    await chooseSlot();
    const reads = mockedAvailability.mock.calls.length;
    mockedAvailability.mockResolvedValueOnce({ date: dateA, timezone: 'Asia/Tashkent', settings_version: 1, slots: ['09:00:00'] })
      .mockReturnValueOnce(pending);
    mockedCreateRequest.mockRejectedValueOnce({ isAxiosError: true,
      response: { status: 409, data: { detail: { code: 'booking_time_unavailable' } } } });
    fireEvent.click(screen.getByRole('button', { name: 'Отправить заявку' }));
    await waitFor(() => expect(mockedAvailability).toHaveBeenCalledTimes(reads + 2));
    mockedAuthSessionGeneration.mockReturnValue(2);
    mockedAuthState.mockReturnValue({ token: 'synthetic-other-patient', profile: { role: 'Patient' } } as never);
    mockedAvailability.mockImplementation(async ({ date }) => ({ date, timezone: 'Asia/Tashkent', settings_version: 1, slots: ['11:00:00'] }) as never);
    await act(async () => { window.dispatchEvent(new Event('authStateChanged')); });
    fireEvent.change(await screen.findByLabelText('Услуга'), { target: { value: 'cardiology' } });
    fireEvent.change(screen.getByLabelText('Врач'), { target: { value: 'doctor-one' } });
    fireEvent.change(screen.getByLabelText('Дата'), { target: { value: dateB } });
    fireEvent.click(await screen.findByLabelText('11:00'));
    expect(screen.getByLabelText('11:00')).toBeChecked();
    await act(async () => {
      if (outcome === 'resolved') finish({ date: dateA, timezone: 'Asia/Tashkent', settings_version: 1, slots: ['12:00:00'] });
      else fail(new Error('synthetic old refresh failed'));
    });
    expect(screen.getByLabelText('Дата')).toHaveValue(dateB);
    expect(screen.getByLabelText('11:00')).toBeChecked();
    expect(screen.queryByLabelText('12:00')).not.toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Отправить заявку' })).toBeEnabled();
    expect(mockedSubmitRecovery).toHaveBeenCalledTimes(1);
  });

  it('retries public options for B instead of waiting for an old authenticated manual retry', async () => {
    const oldOptions = deferred<Awaited<ReturnType<typeof getPublicBookingOptions>>>();
    mockedOptions.mockRejectedValueOnce(new Error('synthetic initial read failed'));
    renderPage();
    const retry = await screen.findByRole('button', { name: 'Повторить загрузку' });
    const reads = mockedOptions.mock.calls.length;
    mockedOptions.mockReturnValueOnce(oldOptions.promise);
    fireEvent.click(retry);
    await waitFor(() => expect(mockedOptions).toHaveBeenCalledTimes(reads + 1));
    mockedOptions.mockResolvedValue({ ...OPTIONS,
      services: [{ slug: 'cardiology', name: 'SYNTHETIC current B service' }] });
    mockedAuthSessionGeneration.mockReturnValue(2);
    mockedAuthState.mockReturnValue({ token: 'synthetic-other-patient', profile: { role: 'Patient' } } as never);
    await act(async () => { window.dispatchEvent(new Event('authStateChanged')); });
    await waitFor(() => expect(mockedOptions).toHaveBeenCalledTimes(reads + 2));
    expect(await screen.findByLabelText('Услуга')).toHaveTextContent('SYNTHETIC current B service');
    await act(async () => { oldOptions.resolve({ ...OPTIONS,
      services: [{ slug: 'cardiology', name: 'SYNTHETIC stale A service' }] }); });
    expect(screen.getByLabelText('Услуга')).toHaveTextContent('SYNTHETIC current B service');
    expect(screen.getByLabelText('Услуга')).not.toHaveTextContent('SYNTHETIC stale A service');
    expect(mockedSubmitRecovery).not.toHaveBeenCalled();
  });

  it.each(['resolved', 'rejected'] as const)('keeps the new locale settings when a same-patient 409 slot refresh is %s', async (outcome) => {
    const date = todayInTashkent();
    let finish!: (result: Awaited<ReturnType<typeof getPublicBookingAvailability>>) => void;
    let fail!: (error: Error) => void;
    const pending = new Promise<Awaited<ReturnType<typeof getPublicBookingAvailability>>>((resolve, reject) => { finish = resolve; fail = reject; });
    renderPage('/ru/booking');
    await chooseSlot();
    const reads = mockedAvailability.mock.calls.length;
    mockedAvailability.mockResolvedValueOnce({ date, timezone: 'Asia/Tashkent', settings_version: 1, slots: ['09:00:00'] })
      .mockReturnValueOnce(pending);
    mockedCreateRequest.mockRejectedValueOnce({ isAxiosError: true,
      response: { status: 409, data: { detail: { code: 'booking_time_unavailable' } } } });
    fireEvent.click(screen.getByRole('button', { name: 'Отправить заявку' }));
    await waitFor(() => expect(mockedAvailability).toHaveBeenCalledTimes(reads + 2));
    mockedOptions.mockResolvedValue({ ...OPTIONS, settings_version: 2 });
    mockedAvailability.mockImplementation(async ({ date: requestedDate }) => ({
      date: requestedDate, timezone: 'Asia/Tashkent', settings_version: 2, slots: ['11:00:00'],
    }) as never);
    fireEvent.click(screen.getByRole('link', { name: 'O‘zbekcha' }));
    expect(await screen.findByLabelText('11:00')).toBeInTheDocument();
    expect(screen.getByLabelText('Sana')).toHaveValue(date);
    await act(async () => {
      if (outcome === 'resolved') finish({ date, timezone: 'Asia/Tashkent', settings_version: 1, slots: ['12:00:00'] });
      else fail(new Error('synthetic stale slot read'));
    });
    const currentSlot = screen.getByLabelText('11:00');
    expect(currentSlot).toBeEnabled();
    expect(screen.queryByLabelText('12:00')).not.toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    const ack = screen.getByRole('checkbox', { name: 'Yangilangan shartlarni tekshirdim va davom etmoqchiman.' });
    expect(ack).not.toBeChecked();
    fireEvent.click(currentSlot);
    expect(screen.getByRole('button', { name: 'So‘rov yuborish' })).toBeDisabled();
    fireEvent.click(ack);
    expect(screen.getByRole('button', { name: 'So‘rov yuborish' })).toBeEnabled();
    expect(mockedSubmitRecovery).toHaveBeenCalledTimes(1);
  });

  it.each(['date', 'timezone'] as const)('refuses a current 409 availability response with the wrong %s even under the same settings', async (mismatch) => {
    const date = todayInTashkent();
    renderPage();
    await chooseSlot();
    const reads = mockedAvailability.mock.calls.length;
    mockedAvailability.mockResolvedValueOnce({ date, timezone: 'Asia/Tashkent', settings_version: 1, slots: ['09:00:00'] })
      .mockResolvedValueOnce({
        date: mismatch === 'date' ? nextCalendarDay(date) : date,
        timezone: mismatch === 'timezone' ? 'UTC' : 'Asia/Tashkent',
        settings_version: 1, slots: ['12:00:00'],
      } as never);
    mockedCreateRequest.mockRejectedValueOnce({ isAxiosError: true,
      response: { status: 409, data: { detail: { code: 'booking_time_unavailable' } } } });
    fireEvent.click(screen.getByRole('button', { name: 'Отправить заявку' }));
    await waitFor(() => expect(mockedAvailability).toHaveBeenCalledTimes(reads + 2));
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Не удалось проверить расписание. Повторите попытку.'));
    expect(screen.queryByLabelText('12:00')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Отправить заявку' })).toBeDisabled();
    expect(mockedSubmitRecovery).toHaveBeenCalledTimes(1);
  });

  it('preserves a pending anonymous manual catalog retry across the first patient login', async () => {
    mockedAuthState.mockReturnValue({ token: null, profile: null } as never);
    mockedOptions.mockRejectedValueOnce(new Error('synthetic initial public read failed'));
    const oldOptions = deferred<Awaited<ReturnType<typeof getPublicBookingOptions>>>();
    renderPage();
    const retry = await screen.findByRole('button', { name: 'Повторить загрузку' });
    const reads = mockedOptions.mock.calls.length;
    mockedOptions.mockReturnValueOnce(oldOptions.promise);
    fireEvent.click(retry);
    await waitFor(() => expect(mockedOptions).toHaveBeenCalledTimes(reads + 1));
    mockedAuthSessionGeneration.mockReturnValue(2);
    mockedAuthState.mockReturnValue({ token: 'synthetic-first-patient', profile: { role: 'Patient' } } as never);
    await act(async () => { window.dispatchEvent(new Event('authStateChanged')); });
    expect(mockedOptions).toHaveBeenCalledTimes(reads + 1);
    await act(async () => { oldOptions.resolve(OPTIONS as never); });
    expect(await screen.findByLabelText('Услуга')).toBeEnabled();
    expect(mockedSubmitRecovery).not.toHaveBeenCalled();
    expect(mockedCreateRecovery).not.toHaveBeenCalled();
  });

  describe('server recovery deadline', () => {
    beforeEach(() => { vi.useFakeTimers(); });
    afterEach(() => { vi.useRealTimers(); });

    async function openRecovery(expiresAt: string, path = '/ru/booking') {
      mockedGetRecovery.mockResolvedValueOnce({
        id: 'server-attempt-id',
        operation: 'confirmed_appointment',
        request_id: null,
        idempotency_key: 'original-exact-key',
        request_body: '{}',
        expires_at: expiresAt,
      });
      await act(async () => { renderPage(path); });
    }

    it('retires retry at the original deadline in an open tab and keeps new bookings locked', async () => {
      await openRecovery(new Date(Date.now() + 4_000).toISOString());
      await act(async () => { await vi.advanceTimersByTimeAsync(3_999); });
      expect(screen.getByRole('button', { name: 'Повторить ту же отправку' })).toBeEnabled();

      await act(async () => { await vi.advanceTimersByTimeAsync(1); });
      expect(screen.queryByRole('button', { name: 'Повторить ту же отправку' })).not.toBeInTheDocument();
      expect(screen.getByRole('alert')).toHaveTextContent(/Срок повтора истёк/);
      expect(screen.getByLabelText('Услуга')).toBeDisabled();
      expect(mockedSubmitRecovery).not.toHaveBeenCalled();
      expect(mockedResolveRecovery).not.toHaveBeenCalled();
      expect(mockedCreateRecovery).not.toHaveBeenCalled();
    });

    it('checks the deadline on click even when a suspended tab has not run its timer', async () => {
      const deadline = Date.now() + 4_000;
      await openRecovery(new Date(deadline).toISOString(), '/booking');
      const retry = screen.getByRole('button', { name: 'Ayni yuborishni takrorlash' });
      vi.setSystemTime(deadline + 1);
      fireEvent.click(retry);
      expect(mockedSubmitRecovery).not.toHaveBeenCalled();
      expect(mockedCreateRecovery).not.toHaveBeenCalled();
      expect(screen.getByRole('alert')).toHaveTextContent(/Qayta yuborish muddati tugadi/);
      expect(retry).not.toBeInTheDocument();
    });

    it('retires retry when a background tab becomes visible past its deadline', async () => {
      const deadline = Date.now() + 4_000;
      await openRecovery(new Date(deadline).toISOString());
      vi.setSystemTime(deadline);
      fireEvent(document, new Event('visibilitychange'));
      expect(screen.getByRole('alert')).toHaveTextContent(/Срок повтора истёк/);
      expect(mockedSubmitRecovery).not.toHaveBeenCalled();
    });

    it('keeps a definitive result for a retry started before the deadline', async () => {
      const response = deferred<void>();
      mockedSubmitRecovery.mockReturnValueOnce(response.promise);
      await openRecovery(new Date(Date.now() + 4_000).toISOString());
      fireEvent.click(screen.getByRole('button', { name: 'Повторить ту же отправку' }));
      await act(async () => { await vi.advanceTimersByTimeAsync(4_001); });
      expect(screen.queryByText(/Срок повтора истёк/)).not.toBeInTheDocument();
      await act(async () => { response.resolve(); });
      expect(screen.getByRole('heading', { name: 'Запись подтверждена.' })).toBeInTheDocument();
      expect(mockedSubmitRecovery).toHaveBeenCalledTimes(1);
      expect(mockedResolveRecovery).toHaveBeenCalledWith('server-attempt-id', 1);
    });

    it.each(['2000-01-01T00:00:00Z', 'invalid'])('locks a stale or unreadable deadline (%s)', async (expiresAt) => {
      await openRecovery(expiresAt);
      expect(screen.getByRole('alert')).toHaveTextContent(/Срок повтора истёк/);
      expect(screen.queryByRole('button', { name: 'Повторить ту же отправку' })).not.toBeInTheDocument();
      expect(mockedSubmitRecovery).not.toHaveBeenCalled();
    });
  });

  it('fails closed when checking for an existing attempt fails, then unlocks after a successful check', async () => {
    mockedGetRecovery
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(null);

    renderPage();
    const retryCheck = await screen.findByRole('button', { name: 'Проверить прежнюю отправку' });
    expect(screen.getByRole('button', { name: 'Отправить заявку' })).toBeDisabled();

    fireEvent.click(retryCheck);
    await chooseSlot();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Отправить заявку' })).toBeEnabled());
  });

  it('creates and confirms an appointment when the current policy selects that mode', async () => {
    mockedOptions.mockResolvedValue({ ...OPTIONS, mode: 'confirmed_appointment' } as never);
    renderPage();
    await chooseSlot();

    expect(screen.getByText(/после заключительной проверки свободного времени/i)).toBeInTheDocument();
    expect(screen.queryByText(/не резервирует время/i)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Подтвердить запись' }));

    expect(await screen.findByRole('heading', { name: 'Запись подтверждена.' })).toBeInTheDocument();
    expect(mockedCreateAppointment).toHaveBeenCalledTimes(1);
    expect(mockedCreateAppointment.mock.calls[0][0]).toEqual({
      service_slug: 'cardiology',
      doctor_slug: 'doctor-one',
      appointment_date: todayInTashkent(),
      appointment_time: '09:00',
      expected_settings_version: 1,
    });
    expect(mockedCreateAppointment.mock.calls[0][1]).toMatch(/^[0-9a-f-]{36}$/i);
    expect(mockedCreateAppointment.mock.calls[0][2]).toBe(1);
    expect(mockedCreateRequest).not.toHaveBeenCalled();
    expect(screen.getByText(/вы записаны на выбранное время/i)).toBeInTheDocument();
    expect(screen.getByText(/Врач Один/)).toBeInTheDocument();
  });

  it('explains the five future appointment limit returned by the server', async () => {
    mockedOptions.mockResolvedValue({ ...OPTIONS, mode: 'confirmed_appointment' } as never);
    mockedCreateAppointment.mockRejectedValueOnce({
      isAxiosError: true,
      response: {
        status: 409,
        data: { detail: { code: 'booking_active_appointment_limit' } },
      },
    });
    renderPage();
    await chooseSlot();
    fireEvent.click(screen.getByRole('button', { name: 'Подтвердить запись' }));

    expect(await screen.findByText(/5 активных записей на будущие даты/i)).toBeInTheDocument();
    expect(mockedCreateAppointment).toHaveBeenCalledTimes(1);
    expect(mockedCreateRequest).not.toHaveBeenCalled();
  });

  it('requires explicit acknowledgement before switching from request to confirmed appointment mode', async () => {
    renderPage();
    await chooseSlot();
    mockedOptions.mockResolvedValue({
      ...OPTIONS,
      mode: 'confirmed_appointment',
      settings_version: 2,
    } as never);
    const refreshedAvailability: Awaited<ReturnType<typeof getPublicBookingAvailability>> = {
      date: todayInTashkent(),
      timezone: 'Asia/Tashkent',
      settings_version: 2,
      slots: ['09:00:00'],
    };
    const reload = deferred<Awaited<ReturnType<typeof getPublicBookingAvailability>>>();
    // The submit refresh sees the new policy; the effect reloads slots afterward.
    mockedAvailability.mockResolvedValueOnce(refreshedAvailability)
      .mockImplementation(() => reload.promise);

    fireEvent.click(screen.getByRole('button', { name: 'Отправить заявку' }));

    const policyAcknowledgement = await screen.findByLabelText(/Я проверил/);
    await waitFor(() => expect(policyAcknowledgement).toBeEnabled());
    expect(mockedCreateAppointment).not.toHaveBeenCalled();
    expect(mockedCreateRequest).not.toHaveBeenCalled();

    fireEvent.click(policyAcknowledgement);
    await waitFor(() => expect(policyAcknowledgement).toBeChecked());
    const confirm = screen.getByRole('button', { name: 'Подтвердить запись' });
    expect(confirm).toBeDisabled();
    expect(mockedCreateAppointment).not.toHaveBeenCalled();
    expect(mockedCreateRequest).not.toHaveBeenCalled();

    reload.resolve(refreshedAvailability);
    await waitFor(() => expect(confirm).toBeEnabled());
    fireEvent.click(confirm);

    await screen.findByRole('heading', { name: 'Запись подтверждена.' });
    expect(mockedCreateAppointment).toHaveBeenCalledTimes(1);
    expect(mockedCreateRequest).not.toHaveBeenCalled();
  });

  it.each([
    ['the response is lost', { isAxiosError: true, request: {} }],
    ['the operation requires reconciliation', {
      isAxiosError: true,
      response: { status: 409, data: { code: 'idempotency_reconciliation_required' } },
    }],
  ])('retries a confirmed booking with the same payload and key when %s', async (_case, error) => {
    mockedOptions.mockResolvedValue({ ...OPTIONS, mode: 'confirmed_appointment' } as never);
    mockedCreateAppointment.mockRejectedValueOnce(error);
    renderPage();
    await chooseSlot();
    fireEvent.click(screen.getByRole('button', { name: 'Подтвердить запись' }));

    expect(await screen.findByText(/не удалось подтвердить результат/i)).toBeInTheDocument();
    const firstAttempt = mockedCreateAppointment.mock.calls[0];
    fireEvent.click(screen.getByRole('button', { name: 'Повторить ту же отправку' }));

    await screen.findByRole('heading', { name: 'Запись подтверждена.' });
    expect(mockedCreateAppointment).toHaveBeenCalledTimes(2);
    expect(mockedCreateAppointment.mock.calls[1]).toEqual(firstAttempt);
    expect(mockedCreateRequest).not.toHaveBeenCalled();
  });

  it.each([
    ['/ru/booking', 'Дата', 'Отправить новое время', 'Повторить ту же отправку', 'Проверить заявку в личном кабинете'],
    ['/booking', 'Sana', 'Yangi vaqtni yuborish', 'Ayni yuborishni takrorlash', 'So‘rovni shaxsiy kabinetda tekshirish'],
  ])('stops replaying a resubmission when reconciliation is required on %s', async (path, date, send, retry, check) => {
    const requestId = '3d7bdb53-c26e-46ed-81ec-9e7bdebd12ab';
    mockedResubmitRequest
      .mockRejectedValueOnce({ isAxiosError: true, request: {} })
      .mockRejectedValueOnce({
        isAxiosError: true,
        response: { status: 409, data: { code: 'idempotency_reconciliation_required' } },
      });
    renderPage(path, {
      publicBookingResubmit: { requestId, expectedVersion: 4, serviceSlug: 'cardiology', doctorSlug: 'doctor-one' },
    });
    fireEvent.change(await screen.findByLabelText(date), { target: { value: todayInTashkent() } });
    fireEvent.click(await screen.findByLabelText('09:00'));
    fireEvent.click(screen.getByRole('button', { name: send }));
    fireEvent.click(await screen.findByRole('button', { name: retry }));

    expect(await screen.findByRole('link', { name: check })).toHaveAttribute('href', '/patient');
    expect(screen.queryByRole('button', { name: retry })).not.toBeInTheDocument();
    expect(screen.getByLabelText(date)).toBeDisabled();
    expect(mockedResubmitRequest).toHaveBeenCalledTimes(2);
    expect(mockedResubmitRequest.mock.calls[1]).toEqual(mockedResubmitRequest.mock.calls[0]);
    expect(mockedResolveRecovery).not.toHaveBeenCalled();
    expect(mockedCreateRequest).not.toHaveBeenCalled();
    expect(mockedCreateAppointment).not.toHaveBeenCalled();
  });

  it('resubmits a changed time against the existing request instead of creating another one', async () => {
    const requestId = '3d7bdb53-c26e-46ed-81ec-9e7bdebd12ab';
    mockedResubmitRequest.mockRejectedValueOnce({ isAxiosError: true, request: {} });
    renderPage('/ru/booking', {
      publicBookingResubmit: {
        requestId,
        expectedVersion: 4,
        serviceSlug: 'cardiology',
        doctorSlug: 'doctor-one',
      },
    });

    const date = todayInTashkent();
    fireEvent.change(await screen.findByLabelText('Дата'), { target: { value: date } });
    fireEvent.click(await screen.findByLabelText('09:00'));
    expect(screen.getByLabelText('Услуга')).toBeDisabled();
    expect(screen.getByLabelText('Врач')).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Отправить новое время' }));

    const retry = await screen.findByRole('button', { name: 'Повторить ту же отправку' });
    const firstAttempt = mockedResubmitRequest.mock.calls[0];
    fireEvent.click(retry);
    await screen.findByRole('heading', { name: /Новое время отправлено регистратору/ });
    expect(mockedResubmitRequest).toHaveBeenCalledTimes(2);
    expect(mockedResubmitRequest.mock.calls[0][0]).toBe(requestId);
    expect(mockedResubmitRequest.mock.calls[0][1]).toEqual({
      expected_version: 4,
      appointment_date: date,
      appointment_time: '09:00',
      expected_settings_version: 1,
    });
    expect(mockedResubmitRequest.mock.calls[0][2]).toMatch(/^[0-9a-f-]{36}$/i);
    expect(mockedResubmitRequest.mock.calls[0][3]).toBe(1);
    expect(mockedResubmitRequest.mock.calls[1]).toEqual(firstAttempt);
    expect(mockedCreateRequest).not.toHaveBeenCalled();
  });

  it('retries the same uncertain resubmission after its handoff expires and the booking language changes', async () => {
    const requestId = '3d7bdb53-c26e-46ed-81ec-9e7bdebd12ab';
    const startedAt = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(startedAt);
    try {
      mockedResubmitRequest.mockRejectedValueOnce({ isAxiosError: true, request: {} });
      renderPage('/ru/booking', {
        publicBookingResubmitRequired: true,
        publicBookingLocale: 'ru',
        publicBookingResubmit: {
          requestId,
          expectedVersion: 4,
          serviceSlug: 'cardiology',
          doctorSlug: 'doctor-one',
          locale: 'ru',
          createdAt: startedAt - 60_000,
        },
      });

      const date = todayInTashkent();
      fireEvent.change(await screen.findByLabelText('Дата'), { target: { value: date } });
      fireEvent.click(await screen.findByLabelText('09:00'));
      const submit = screen.getByRole('button', { name: 'Отправить новое время' });
      await waitFor(() => expect(submit).toBeEnabled());
      fireEvent.click(submit);

      expect(await screen.findByRole('button', { name: 'Повторить ту же отправку' })).toBeEnabled();
      expect(mockedResubmitRequest).toHaveBeenCalledTimes(1);
      const firstAttempt = mockedResubmitRequest.mock.calls[0];
      expect(firstAttempt).toEqual([requestId, {
        expected_version: 4,
        appointment_date: date,
        appointment_time: '09:00',
        expected_settings_version: 1,
      }, expect.stringMatching(/^[0-9a-f-]{36}$/i), 1]);

      // The initial handoff expires before the later server-owned attempt.
      clock.mockReturnValue(startedAt + PUBLIC_BOOKING_SELECTION_TTL_MS - 1);
      fireEvent.click(screen.getByRole('link', { name: 'O‘zbekcha' }));
      expect(screen.getByTestId('current-path')).toHaveTextContent(/^\/booking$/);

      const retry = await screen.findByRole('button', { name: 'Ayni yuborishni takrorlash' });
      expect(screen.getByRole('alert')).toHaveTextContent(/Yuborish natijasini tasdiqlab bo‘lmadi/);
      expect(screen.queryByRole('button', { name: 'Yangi vaqtni yuborish' })).not.toBeInTheDocument();
      expect(mockedResubmitRequest).toHaveBeenCalledTimes(1);
      fireEvent.click(retry);

      await screen.findByRole('heading', { name: /Yangi vaqt avvalgi so‘rovingiz doirasida/ });
      expect(mockedResubmitRequest).toHaveBeenCalledTimes(2);
      expect(mockedResubmitRequest.mock.calls[1]).toEqual(firstAttempt);
      expect(mockedCreateRequest).not.toHaveBeenCalled();
      expect(mockedCreateAppointment).not.toHaveBeenCalled();
    } finally {
      clock.mockRestore();
    }
  });

  it('does not resend a retained attempt after the patient session generation changes', async () => {
    mockedCreateRequest.mockRejectedValueOnce({ isAxiosError: true, request: {} });
    renderPage();
    await chooseSlot();

    const submit = screen.getByRole('button', { name: 'Отправить заявку' });
    await waitFor(() => expect(submit).toBeEnabled());
    fireEvent.click(submit);
    const retry = await screen.findByRole('button', { name: 'Повторить ту же отправку' });
    expect(mockedCreateRequest).toHaveBeenCalledTimes(1);

    mockedAuthSessionGeneration.mockReturnValue(2);
    await act(async () => {
      fireEvent.click(retry);
    });

    expect(mockedCreateRequest).toHaveBeenCalledTimes(1);
    expect(mockedCreateAppointment).not.toHaveBeenCalled();
    expect(mockedResubmitRequest).not.toHaveBeenCalled();
    expect(screen.queryByRole('heading', { name: /Заявка отправлена регистратору/ })).not.toBeInTheDocument();
  });

  it('preserves the original request when the patient switches booking language', async () => {
    const requestId = '3d7bdb53-c26e-46ed-81ec-9e7bdebd12ab';
    renderPage('/ru/booking', {
      publicBookingResubmit: {
        requestId,
        expectedVersion: 4,
        serviceSlug: 'cardiology',
        doctorSlug: 'doctor-one',
      },
    });

    const switchLanguage = await screen.findByRole('link', { name: 'O‘zbekcha' });
    expect(document.documentElement).toHaveAttribute('lang', 'ru');
    expect(document.title).toBe('Онлайн-запись');
    expect(switchLanguage).toHaveAttribute('lang', 'uz-Latn');
    fireEvent.click(switchLanguage);
    const date = await screen.findByLabelText('Sana');
    expect(document.documentElement).toHaveAttribute('lang', 'uz-Latn');
    expect(document.title).toBe('Onlayn yozilish');
    fireEvent.change(date, { target: { value: todayInTashkent() } });
    fireEvent.click(await screen.findByLabelText('09:00'));
    fireEvent.click(screen.getByRole('button', { name: 'Yangi vaqtni yuborish' }));

    await waitFor(() => expect(mockedResubmitRequest).toHaveBeenCalledTimes(1));
    expect(mockedResubmitRequest.mock.calls[0][0]).toBe(requestId);
    expect(mockedResubmitRequest.mock.calls[0][1].expected_version).toBe(4);
    expect(mockedCreateRequest).not.toHaveBeenCalled();
  });

  it('fails closed when the resubmit handoff has expired', async () => {
    renderPage('/ru/booking', {
      publicBookingResubmitRequired: true,
      publicBookingLocale: 'ru',
      publicBookingResubmit: {
        requestId: '3d7bdb53-c26e-46ed-81ec-9e7bdebd12ab',
        expectedVersion: 4,
        serviceSlug: 'cardiology',
        doctorSlug: 'doctor-one',
        locale: 'ru',
        createdAt: Date.now() - PUBLIC_BOOKING_SELECTION_TTL_MS - 1,
      },
    });

    expect(await screen.findByText(/данные для изменения прежней заявки устарели или потеряны/i)).toBeInTheDocument();
    expect(screen.queryByLabelText('Услуга')).not.toBeInTheDocument();
    expect(mockedResubmitRequest).not.toHaveBeenCalled();
    expect(mockedCreateRequest).not.toHaveBeenCalled();
  });

  it('restores the same resubmit request from the short-lived tab handoff if route state is missing', async () => {
    const requestId = '3d7bdb53-c26e-46ed-81ec-9e7bdebd12ab';
    const date = todayInTashkent();
    savePublicBookingSelection({
      locale: 'ru',
      serviceSlug: 'cardiology',
      doctorSlug: 'doctor-one',
      date,
      time: '09:00',
      settingsVersion: 1,
      createdAt: Date.now(),
      resubmit: {
        requestId,
        expectedVersion: 5,
        serviceSlug: 'cardiology',
        doctorSlug: 'doctor-one',
      },
    });
    renderPage();

    const submitButton = await screen.findByRole('button', { name: 'Отправить новое время' });
    await waitFor(() => expect(submitButton).toBeEnabled());
    fireEvent.click(submitButton);
    await waitFor(() => expect(mockedResubmitRequest).toHaveBeenCalledTimes(1));
    await screen.findByRole('heading', { name: /Новое время отправлено регистратору/ });

    expect(mockedResubmitRequest).toHaveBeenCalledTimes(1);
    expect(mockedResubmitRequest.mock.calls[0][0]).toBe(requestId);
    expect(mockedResubmitRequest.mock.calls[0][1].expected_version).toBe(5);
    expect(mockedCreateRequest).not.toHaveBeenCalled();
  });

  it('shows patient-card guidance for the backend detail.reason response', async () => {
    mockedCreateRequest.mockRejectedValueOnce({
      isAxiosError: true,
      response: { status: 404, data: { detail: { reason: 'patient_profile_required' } } },
    });
    renderPage();
    await chooseSlot();
    fireEvent.click(screen.getByRole('button', { name: 'Отправить заявку' }));

    expect(await screen.findByText(/нужна собственная карточка пациента/i)).toBeInTheDocument();
  });

  it('ignores a manual availability response after the selected date changes', async () => {
    const staleRetry = deferred<Awaited<ReturnType<typeof getPublicBookingAvailability>>>();
    mockedAvailability
      .mockRejectedValueOnce(new Error('Initial availability failure'))
      .mockImplementationOnce(() => staleRetry.promise)
      .mockImplementationOnce(async ({ date }) => ({
        date,
        timezone: 'Asia/Tashkent',
        settings_version: 1,
        slots: ['10:00:00'],
      }) as never);
    renderPage();
    await screen.findByLabelText('Услуга');
    fireEvent.change(screen.getByLabelText('Услуга'), { target: { value: 'cardiology' } });
    fireEvent.change(screen.getByLabelText('Врач'), { target: { value: 'doctor-one' } });
    const originalDate = todayInTashkent();
    fireEvent.change(screen.getByLabelText('Дата'), { target: { value: originalDate } });
    const refreshButton = await screen.findByRole('button', { name: 'Проверить актуальные варианты' });
    fireEvent.click(refreshButton);
    expect(mockedAvailability).toHaveBeenCalledTimes(2);

    fireEvent.change(screen.getByLabelText('Дата'), { target: { value: nextCalendarDay(originalDate) } });
    expect(await screen.findByLabelText('10:00')).toBeInTheDocument();

    await act(async () => {
      staleRetry.resolve({
        date: originalDate,
        timezone: 'Asia/Tashkent',
        settings_version: 1,
        slots: ['09:30:00'],
      });
      await staleRetry.promise;
    });

    expect(screen.getByLabelText('10:00')).toBeInTheDocument();
    expect(screen.queryByLabelText('09:30')).not.toBeInTheDocument();
  });

  it('requires explicit reconfirmation when booking settings changed after selection', async () => {
    renderPage();
    await chooseSlot();
    mockedOptions.mockResolvedValue({ ...OPTIONS, settings_version: 2 } as never);
    mockedAvailability.mockImplementation(async ({ date }) => ({
      date,
      timezone: 'Asia/Tashkent',
      settings_version: 2,
      slots: ['09:00:00'],
    }) as never);
    fireEvent.click(screen.getByRole('button', { name: 'Отправить заявку' }));

    expect(await screen.findByLabelText(/Я проверил/)).toBeInTheDocument();
    expect(mockedCreateRequest).not.toHaveBeenCalled();
    const acknowledgement = screen.getByLabelText(/Я проверил/);
    fireEvent.click(acknowledgement);
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /Отправить заявку|Проверяем и отправляем/ })).toBeEnabled();
    });
    fireEvent.click(screen.getByRole('button', { name: 'Отправить заявку' }));

    await screen.findByRole('heading', { name: /Заявка отправлена регистратору/ });
    expect(mockedCreateRequest).toHaveBeenCalledTimes(1);
    expect(mockedCreateRequest.mock.calls[0][0].expected_settings_version).toBe(2);
  });

  it('retries an ambiguous send with the exact same body and idempotency key', async () => {
    mockedCreateRequest.mockRejectedValueOnce({ isAxiosError: true, request: {} });
    renderPage();
    await chooseSlot();
    fireEvent.click(screen.getByRole('button', { name: 'Отправить заявку' }));

    const retry = await screen.findByRole('button', { name: 'Повторить ту же отправку' });
    expect(screen.getByLabelText('Услуга')).toBeDisabled();
    const firstAttempt = mockedCreateRequest.mock.calls[0];
    fireEvent.click(retry);
    await screen.findByRole('heading', { name: /Заявка отправлена регистратору/ });

    expect(mockedCreateRequest).toHaveBeenCalledTimes(2);
    expect(mockedCreateRequest.mock.calls[1]).toEqual(firstAttempt);
  });

  it('keeps an uncertain request locked through a local cooldown until the same attempt is retried', async () => {
    mockedCreateRequest
      .mockRejectedValueOnce({ isAxiosError: true, request: {} })
      .mockRejectedValueOnce({
        isAxiosError: true,
        clientRateLimit: true,
        response: { status: 429, data: { detail: 'Client-side cooldown active after HTTP 429' } },
      });
    renderPage();
    await chooseSlot();
    const submit = screen.getByRole('button', { name: 'Отправить заявку' });
    await waitFor(() => expect(submit).toBeEnabled());
    fireEvent.click(submit);

    const retry = await screen.findByRole('button', { name: 'Повторить ту же отправку' });
    const firstAttempt = mockedCreateRequest.mock.calls[0];
    await act(async () => {
      fireEvent.click(retry);
    });

    expect(mockedCreateRequest).toHaveBeenCalledTimes(2);
    expect(mockedCreateRequest.mock.calls[1]).toEqual(firstAttempt);
    expect(screen.getByLabelText('Услуга')).toBeDisabled();
    expect(screen.getByLabelText('Дата')).toBeDisabled();
    expect(screen.getByText(/подождите и попробуйте позже/i)).toBeVisible();
    expect(screen.queryByRole('heading', { name: /Заявка отправлена регистратору/ })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Повторить ту же отправку' }));
    await screen.findByRole('heading', { name: /Заявка отправлена регистратору/ });
    expect(mockedCreateRequest).toHaveBeenCalledTimes(3);
    expect(mockedCreateRequest.mock.calls[2]).toEqual(firstAttempt);
    expect(mockedCreateAppointment).not.toHaveBeenCalled();
    expect(mockedResubmitRequest).not.toHaveBeenCalled();
  });

  it('keeps the selected route out of the URL while handing off to patient login', async () => {
    mockedAuthState.mockReturnValue({ token: null, profile: null } as never);
    renderPage('/booking');
    await chooseSlot('uz-Latn');
    fireEvent.click(screen.getByRole('button', { name: 'Bemor sifatida kirish' }));

    expect(screen.getByTestId('current-path')).toHaveTextContent('/patient/login');
    expect(screen.getByTestId('current-path')).not.toHaveTextContent('cardiology');
    expect(getPendingPublicBookingLocale()).toBe('uz-Latn');
  });

  it('fails closed when the server reports an unsupported booking mode', async () => {
    mockedOptions.mockResolvedValue({ ...OPTIONS, mode: 'future_mode' as never } as never);
    renderPage();
    expect(await screen.findByText(/Этот способ записи пока не подключён/)).toBeInTheDocument();
    expect(screen.queryByLabelText('Услуга')).not.toBeInTheDocument();
    expect(mockedCreateRequest).not.toHaveBeenCalled();
    expect(mockedCreateAppointment).not.toHaveBeenCalled();
  });

  it('does not convert a resubmission into a new confirmed appointment', async () => {
    mockedOptions.mockResolvedValue({ ...OPTIONS, mode: 'confirmed_appointment' } as never);
    renderPage('/ru/booking', {
      publicBookingResubmit: {
        requestId: '3d7bdb53-c26e-46ed-81ec-9e7bdebd12ab',
        expectedVersion: 4,
        serviceSlug: 'cardiology',
        doctorSlug: 'doctor-one',
      },
    });

    expect(await screen.findByText(/этот вариант нельзя использовать для изменения прежней заявки/i)).toBeInTheDocument();
    expect(screen.queryByLabelText('Услуга')).not.toBeInTheDocument();
    expect(mockedCreateAppointment).not.toHaveBeenCalled();
    expect(mockedCreateRequest).not.toHaveBeenCalled();
  });

  it('fails closed when the server has not configured a booking horizon', async () => {
    mockedOptions.mockResolvedValue({ ...OPTIONS, booking_horizon_days: null } as never);
    renderPage();

    expect(await screen.findByRole('heading', { name: /Онлайн-запись сейчас недоступна/ })).toBeInTheDocument();
    expect(screen.queryByLabelText('Услуга')).not.toBeInTheDocument();
    expect(mockedAvailability).not.toHaveBeenCalled();
    expect(mockedCreateRequest).not.toHaveBeenCalled();
  });
});
