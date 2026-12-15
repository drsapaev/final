/**
 * Round-14 regression (owner round-5 review of PR-3386 merge commit bc362d5).
 *
 * P1: the actual Telegram /book entrypoint is PATIENT_BOOKING_ENTRY_ROUTE =
 * /telegram/mini-app/patient?section=appointments, which opens THIS shell —
 * not PatientBookingPanel. The department field here must be the canonical
 * Department.key selector (options from POST /telegram/mini-app/booking/
 * departments, loaded through getTelegramMiniAppAuthPayload so BOTH allowed
 * identity modes work: initData and entryToken). Free text ("Кардиология")
 * is not a Department.key and would be refused with 400 department_unknown.
 *
 * P2: booking reasons arrive as machine codes (department_unknown,
 * doctor_not_eligible, ...). This shell must show the patient-safe wording —
 * not splice the raw reason into 'Черновик записи не подтвержден: {reason}'.
 *
 * These tests render the real shell component at the real /book URL.
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { StrictMode } from 'react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ThemeProvider } from '@/contexts/ThemeContext';
import i18n from '../../i18n';
import uzLocale from '../../i18n/locales/uz-Latn';
import { tInterpolate } from '../../i18n/useTranslation';

// Round-15: the uz-Latn assertions must NOT touch the shared i18n store.
// Loading the lazy bundle here leaks into src/i18n/__tests__/adapter.test.ts
// ("unused locale resources stay unloaded" invariant) through the
// single-fork shared singleton — and a pending lazy backend callback can
// even re-add the bundle AFTER cleanup. So instead of loadLanguages() this
// file spies getFixedT: 'uz-Latn' resolves over the statically imported
// locale module, every other language keeps the real store-backed t().
const realGetFixedT = i18n.getFixedT.bind(i18n) as (
  lng: string,
  ns?: unknown,
  opts?: unknown,
) => ReturnType<typeof i18n.getFixedT>;

function resolveLocaleValue(locale: Record<string, unknown>, key: string): string {
  const value = key
    .split('.')
    .reduce<unknown>((acc, part) => (acc && typeof acc === 'object' ? (acc as Record<string, unknown>)[part] : undefined), locale);
  return typeof value === 'string' ? value : key;
}

beforeAll(() => {
  // The shell now explicitly loads its requested lazy locale. Keep this
  // shared-store test isolated; browser QA exercises the actual lazy loader.
  vi.spyOn(i18n, 'loadLanguages').mockResolvedValue(undefined);
  vi.spyOn(i18n, 'getFixedT').mockImplementation(((lng: string, ns?: string, opts?: Record<string, unknown>) => {
    if (lng === 'uz-Latn') {
      const uzT = (key: string, params?: Record<string, unknown>) =>
        tInterpolate(resolveLocaleValue(uzLocale as unknown as Record<string, unknown>, String(key)), params || {});
      return uzT as unknown as ReturnType<typeof realGetFixedT>;
    }
    return realGetFixedT(lng, ns, opts);
  }) as typeof i18n.getFixedT);
});

afterAll(() => {
  vi.restoreAllMocks();
});

const { apiPost, apiGet } = vi.hoisted(() => ({ apiPost: vi.fn(), apiGet: vi.fn() }));

vi.mock('../../api/client', () => ({ api: { post: apiPost, get: apiGet } }));
vi.mock('../../api/telegramMiniAppSession', () => ({
  telegramMiniAppApi: { post: apiPost },
  telegramMiniAppSessions: { list: vi.fn().mockResolvedValue({ sessions: [], total: 0 }) },
}));

import TelegramMiniAppPatientShell from '../TelegramMiniAppPatientShell';

const DEPARTMENTS_URL = '/telegram/mini-app/booking/departments';
const SERVICES_URL = '/telegram/mini-app/booking/services';
const PREVIEW_URL = '/telegram/mini-app/appointments/preview';
const CREATE_URL = '/telegram/mini-app/appointments';
const MANIFEST_URL = '/telegram/mini-app/patient/manifest';

const linkedManifest = {
  scope: { type: 'linked' },
  language: { code: 'ru' },
  capabilities: {
    appointments: { preview_enabled: true, create_enabled: true },
    visits: {},
    queue: {},
    forms: {},
    cabinet: {},
    payments: {},
    results: {},
  },
};

const departmentRows = [
  { key: 'cardio', name: 'Кардиология' },
  { key: 'derma', name: 'Дерматология' },
];

// Round-15 (owner P2): the payload must carry the clinic's own Uzbek name
// so the uz-Latn selector is not stuck on Russian labels.
const departmentRowsUz = [
  { key: 'cardio', name: 'Кардиология', name_uz: 'Kardiologiya' },
];
const serviceRows = [{ id: 73, name: 'УЗИ сердца' }];

const uzManifest = {
  ...linkedManifest,
  language: { code: 'uz' },
};

function routeApiPostByUrl(url: string, body: Record<string, any>) {
  if (url === MANIFEST_URL) {
    return Promise.resolve({ data: linkedManifest });
  }
  if (url === DEPARTMENTS_URL) {
    return Promise.resolve({ data: { departments: departmentRows } });
  }
  if (url === SERVICES_URL) {
    return Promise.resolve({ data: { service_ids: [73] } });
  }
  if (url === PREVIEW_URL) {
    return Promise.resolve({
      data: {
        preview_only: true,
        mutation_allowed: false,
        appointment: {
          appointment_date: body?.appointmentDate || '2026-01-01',
          appointment_time: body?.appointmentTime || '09:30',
          status: 'draft',
          payment_type: 'cash',
          payment_currency: 'UZS',
          department: 'Кардиология',
        },
      },
    });
  }
  if (url === CREATE_URL) {
    return Promise.resolve({
      data: {
        appointment_id: 42,
        preview: {
          appointment: {
            appointment_date: body?.appointmentDate || '2026-01-01',
            appointment_time: body?.appointmentTime || '09:30',
            status: 'draft',
            payment_type: 'cash',
            payment_currency: 'UZS',
            department: 'Кардиология',
          },
        },
      },
    });
  }
  return Promise.resolve({ data: {} });
}

function rejectWithReason(status: number, reason: string) {
  return Promise.reject({
    response: { status, data: { detail: { reason } } },
  });
}

function renderBookSurface(search: string, strict = false) {
  const surface = (
    <ThemeProvider>
      <MemoryRouter initialEntries={[`/telegram/mini-app/patient${search}`]}>
        <Routes>
          <Route path="/telegram/mini-app/patient" element={<TelegramMiniAppPatientShell />} />
        </Routes>
      </MemoryRouter>
    </ThemeProvider>
  );
  return render(strict ? <StrictMode>{surface}</StrictMode> : surface);
}

async function selectDepartmentByName(label: string, triggerLabel = 'Отделение') {
  // The custom Select renders a trigger button associated to the visible
  // label ('Отделение'), then a portal listbox with role="option" rows.
  const trigger = await screen.findByLabelText(triggerLabel);
  fireEvent.click(trigger);
  const option = await screen.findByRole('option', { name: label });
  fireEvent.click(option);
}

async function selectServiceByName(label: string) {
  const trigger = await screen.findByLabelText(/услуг|xizmat|service/i);
  await waitFor(() => expect(trigger).toBeEnabled());
  fireEvent.click(trigger);
  fireEvent.click(await screen.findByRole('option', { name: label }));
}

describe('TelegramMiniAppPatientShell SDK bootstrap', () => {
  const sdkSelector = 'script[data-telegram-web-app-sdk="true"]';

  beforeEach(() => {
    apiPost.mockReset();
    apiPost.mockImplementation((url: string, body: Record<string, any>) => routeApiPostByUrl(url, body));
    apiGet.mockReset();
    apiGet.mockResolvedValue({ data: serviceRows });
    delete window.Telegram;
  });

  afterEach(() => {
    document.querySelectorAll(sdkSelector).forEach((script) => script.remove());
    delete window.Telegram;
  });

  it.each([
    { code: 'ru', labels: ['Имя', 'Телефон', 'Услуга или направление', 'Филиал', 'Дата', 'Время', 'Заметка для регистратуры'] },
    { code: 'uz', labels: ['Ism', 'Telefon', 'Xizmat yoki yo\'nalish', 'Filial', 'Sana', 'Vaqt', 'Registratura uchun izoh'] },
  ])('keeps visible labels associated with the onboarding fields in $code', async ({ code, labels }) => {
    window.Telegram = {
      WebApp: {
        initData: 'synthetic-launch', initDataUnsafe: {},
        openLink: vi.fn(), ready: vi.fn(), expand: vi.fn(), close: vi.fn(),
      },
    };
    apiPost.mockResolvedValue({
      data: {
        scope: { type: 'onboarding' },
        language: { code },
        capabilities: { appointments: { onboarding_request_enabled: true } },
      },
    });
    renderBookSurface('?section=appointments');
    const name = await screen.findByLabelText(labels[0]);
    fireEvent.change(name, { target: { value: 'SYNTHETIC' } });
    expect(name).toHaveValue('SYNTHETIC');
    const controls = document.querySelectorAll('#miniapp-onboarding-form input, #miniapp-onboarding-form textarea');
    expect(controls).toHaveLength(labels.length);
    for (const [index, text] of labels.entries()) {
      const label = screen.getByText(text, { selector: 'label' }) as HTMLLabelElement;
      expect(label).toBeVisible();
      expect(label.control).toBe(controls[index]);
      expect(label.control).toHaveAccessibleName(new RegExp(text));
    }
    expect(controls[1]).toBeRequired();
    expect(controls[4]).toBeRequired();
  });

  it('waits for delayed SDK initialization before manifest and booking requests, including StrictMode replay', async () => {
    renderBookSurface('?section=appointments', true);
    const script = document.querySelector(sdkSelector)!;
    expect(script).not.toBeNull();
    expect(document.querySelectorAll(sdkSelector)).toHaveLength(1);
    expect(apiPost).not.toHaveBeenCalled();
    expect(apiGet).not.toHaveBeenCalled();

    const ready = vi.fn();
    const expand = vi.fn();
    await act(async () => {
      (window as unknown as { Telegram?: unknown }).Telegram = {
        WebApp: { initData: 'delayed-synthetic-init-data', ready, expand },
      };
      script.dispatchEvent(new Event('load'));
    });

    await screen.findByLabelText('Отделение');
    expect(apiPost.mock.calls.filter(([url]) => url === MANIFEST_URL)).toHaveLength(1);
    expect(apiPost).toHaveBeenCalledWith(
      MANIFEST_URL,
      { initData: 'delayed-synthetic-init-data', section: 'appointments' },
      expect.anything(),
    );
    expect(apiPost).toHaveBeenCalledWith(DEPARTMENTS_URL, expect.anything(), expect.anything());
    expect(ready).toHaveBeenCalledOnce();
    expect(expand).toHaveBeenCalledOnce();
  });

  it('shows the safe unavailable state on SDK failure and retries without sending unauthenticated requests', async () => {
    renderBookSurface('?section=appointments');
    await act(async () => {
      document.querySelector(sdkSelector)!.dispatchEvent(new Event('error'));
    });
    await screen.findByText('Сессия Telegram недоступна. Данные пациента не загружаются.');
    expect(apiPost).not.toHaveBeenCalled();
    expect(apiGet).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Проверить снова' }));
    const retryScript = document.querySelector(sdkSelector)!;
    expect(retryScript).not.toBeNull();
    expect(apiPost).not.toHaveBeenCalled();
    await act(async () => {
      (window as unknown as { Telegram?: unknown }).Telegram = {
        WebApp: { initData: 'retried-synthetic-init-data' },
      };
      retryScript.dispatchEvent(new Event('load'));
    });
    await screen.findByLabelText('Отделение');
    expect(apiPost).toHaveBeenCalledWith(
      MANIFEST_URL,
      { initData: 'retried-synthetic-init-data', section: 'appointments' },
      expect.anything(),
    );
  });

  it('waits for a WebView launch even with an entry token and prefers signed initData', async () => {
    renderBookSurface('?section=appointments&entryToken=tok_appointments_synthetic#tgWebAppData=synthetic-launch');
    const script = document.querySelector(sdkSelector)!;
    expect(script).not.toBeNull();
    expect(apiPost).not.toHaveBeenCalled();
    await act(async () => {
      (window as unknown as { Telegram?: unknown }).Telegram = {
        WebApp: { initData: 'webview-synthetic-init-data' },
      };
      script.dispatchEvent(new Event('load'));
    });
    await screen.findByLabelText('Отделение');
    expect(apiPost).toHaveBeenCalledWith(
      MANIFEST_URL,
      { initData: 'webview-synthetic-init-data', section: 'appointments' },
      expect.anything(),
    );
  });

  it('does not start requests after unmount while the SDK is loading', async () => {
    const view = renderBookSurface('?section=appointments');
    const script = document.querySelector(sdkSelector)!;
    view.unmount();
    await act(async () => {
      (window as unknown as { Telegram?: unknown }).Telegram = {
        WebApp: { initData: 'unmounted-synthetic-init-data' },
      };
      script.dispatchEvent(new Event('load'));
    });
    expect(apiPost).not.toHaveBeenCalled();
    expect(apiGet).not.toHaveBeenCalled();
  });

  it('keeps plain scoped entry links available without loading the Telegram SDK', async () => {
    renderBookSurface('?section=appointments&entryToken=tok_appointments_synthetic');
    await screen.findByLabelText('Отделение');
    expect(document.querySelector(sdkSelector)).toBeNull();
    expect(apiPost).toHaveBeenCalledWith(
      MANIFEST_URL,
      { entryToken: 'tok_appointments_synthetic', section: 'appointments' },
      expect.anything(),
    );
  });
});

describe('TelegramMiniAppPatientShell booking department selector (P1, round-14)', () => {
  beforeEach(() => {
    apiPost.mockReset();
    apiPost.mockImplementation((url: string, body: Record<string, any>) => routeApiPostByUrl(url, body));
    apiGet.mockReset();
    apiGet.mockResolvedValue({ data: serviceRows });
  });

  afterEach(() => {
    delete (window as unknown as { Telegram?: unknown }).Telegram;
  });

  it('loads the department reference through initData and submits the canonical key "cardio" on the real /book surface', async () => {
    (window as unknown as { Telegram?: unknown }).Telegram = {
      WebApp: { initData: 'test-init-data-payload' },
    };

    renderBookSurface('?section=appointments');

    // P1: the shell (not PatientBookingPanel) must call the reference
    // endpoint with the same authenticated identity as the booking calls.
    await waitFor(() => {
      expect(apiPost).toHaveBeenCalledWith(
        DEPARTMENTS_URL,
        expect.objectContaining({ initData: 'test-init-data-payload' }),
        expect.anything(),
      );
    });

    // Visible human label "Кардиология", value picked from the list…
    await selectDepartmentByName('Кардиология');
    expect(screen.getByLabelText('Отделение')).toHaveTextContent('Кардиология');

    // …and the canonical Department.key ("cardio") is what reaches the
    // backend — not the free-text label.
    await selectServiceByName('УЗИ сердца');
    fireEvent.click(screen.getByRole('button', { name: 'Проверить черновик' }));

    await waitFor(() => {
      expect(apiPost).toHaveBeenCalledWith(
        PREVIEW_URL,
        expect.objectContaining({ department: 'cardio' }),
        expect.anything(),
      );
    });

    // The department field is no longer a free-text input.
    expect(screen.queryByRole('textbox', { name: 'Отделение' })).not.toBeInTheDocument();
  });

  it('loads the department reference through an entry-token URL and submits the canonical key', async () => {
    // No Telegram WebApp identity — the second allowed entry mode.
    renderBookSurface('?section=appointments&entryToken=tok_appointments_abc123');

    await waitFor(() => {
      expect(apiPost).toHaveBeenCalledWith(
        DEPARTMENTS_URL,
        expect.objectContaining({ entryToken: 'tok_appointments_abc123' }),
        expect.anything(),
      );
    });

    await selectDepartmentByName('Кардиология');
    await selectServiceByName('УЗИ сердца');
    fireEvent.click(screen.getByRole('button', { name: 'Проверить черновик' }));

    await waitFor(() => {
      expect(apiPost).toHaveBeenCalledWith(
        PREVIEW_URL,
        expect.objectContaining({ department: 'cardio' }),
        expect.anything(),
      );
    });
  });

  it('submits the selected service ID in both preview and create requests', async () => {
    (window as unknown as { Telegram?: unknown }).Telegram = {
      WebApp: { initData: 'test-init-data-payload' },
    };
    renderBookSurface('?section=appointments');

    await selectServiceByName('УЗИ сердца');
    fireEvent.click(screen.getByRole('button', { name: 'Проверить черновик' }));

    await waitFor(() => {
      expect(apiPost).toHaveBeenCalledWith(
        PREVIEW_URL,
        expect.objectContaining({ serviceIds: [73], services: ['УЗИ сердца'] }),
        expect.anything(),
      );
    });

    fireEvent.click(await screen.findByRole('button', { name: 'Отправить заявку' }));
    await waitFor(() => {
      expect(apiPost).toHaveBeenCalledWith(
        CREATE_URL,
        expect.objectContaining({ serviceIds: [73], services: ['УЗИ сердца'] }),
        expect.anything(),
      );
    });
  });

  it('shows the Uzbek department name on the uz-Latn UI — label comes from the payload name_uz (round-15 P2)', async () => {
    // The uz-Latn display language resolves over the statically imported
    // locale (store untouched — see the getFixedT spy above); the observed
    // divergence was that the SELECTOR stayed Russian even on an Uzbek form.
    (window as unknown as { Telegram?: unknown }).Telegram = {
      WebApp: { initData: 'test-init-data-payload' },
    };
    apiPost.mockImplementation((url: string, body: Record<string, any>) => {
      if (url === SERVICES_URL) return Promise.resolve({ data: { service_ids: [73] } });
      if (url === MANIFEST_URL) return Promise.resolve({ data: uzManifest });
      if (url === DEPARTMENTS_URL) return Promise.resolve({ data: { departments: departmentRowsUz } });
      if (url === PREVIEW_URL) return routeApiPostByUrl(PREVIEW_URL, body);
      return Promise.resolve({ data: {} });
    });

    renderBookSurface('?section=appointments');

    // The uz-Latn form must list the clinic's own Uzbek name — not the
    // Russian label — while still submitting the canonical key.
    await selectDepartmentByName('Kardiologiya', 'Bo\'lim');
    await selectServiceByName('УЗИ сердца');
    expect(screen.getByLabelText('Bo\'lim')).toHaveTextContent('Kardiologiya');

    fireEvent.click(screen.getByRole('button', { name: 'Qoralamani tekshirish' }));
    await waitFor(() => {
      expect(apiPost).toHaveBeenCalledWith(
        PREVIEW_URL,
        expect.objectContaining({ department: 'cardio' }),
        expect.anything(),
      );
    });
  });

  it('filters service choices to the selected canonical department', async () => {
    (window as unknown as { Telegram?: unknown }).Telegram = {
      WebApp: { initData: 'test-init-data-payload' },
    };
    apiGet.mockResolvedValue({
      data: [
        { id: 73, name: 'УЗИ сердца', department_key: 'cardiology' },
        { id: 74, name: 'УЗИ кожи', department_key: 'dermatology' },
        { id: 75, name: 'Общая услуга', department_key: null },
      ],
    });
    apiPost.mockImplementation((url: string, body: Record<string, any>) => {
      if (url === SERVICES_URL) {
        return Promise.resolve({ data: { service_ids: [73, 74, 75] } });
      }
      return routeApiPostByUrl(url, body);
    });
    renderBookSurface('?section=appointments');
    await selectDepartmentByName('Кардиология');
    fireEvent.click(await screen.findByLabelText(/услуг|xizmat|service/i));

    expect(await screen.findByRole('option', { name: 'УЗИ сердца' })).toBeInTheDocument();
    expect(screen.getByRole('option', { name: 'Общая услуга' })).toBeInTheDocument();
    expect(screen.queryByRole('option', { name: 'УЗИ кожи' })).not.toBeInTheDocument();
  });

  it('lists only services approved for online booking', async () => {
    (window as unknown as { Telegram?: unknown }).Telegram = {
      WebApp: { initData: 'test-init-data-payload' },
    };
    apiGet.mockResolvedValue({
      data: [
        { id: 73, name: 'Разрешённая консультация', department_key: null },
        { id: 76, name: 'Не разрешённая консультация', department_key: null },
      ],
    });
    apiPost.mockImplementation((url: string, body: Record<string, any>) => {
      if (url === SERVICES_URL) return Promise.resolve({ data: { service_ids: [73] } });
      return routeApiPostByUrl(url, body);
    });

    renderBookSurface('?section=appointments');
    const serviceTrigger = await screen.findByLabelText(/услуг|xizmat|service/i);
    await waitFor(() => expect(serviceTrigger).toBeEnabled());
    fireEvent.click(serviceTrigger);

    expect(await screen.findByRole('option', { name: 'Разрешённая консультация' })).toBeInTheDocument();
    expect(screen.queryByRole('option', { name: 'Не разрешённая консультация' })).not.toBeInTheDocument();
  });

  it('clears a stale selected department when the reference refetch fails after a section switch (round-15 P2)', async () => {
    (window as unknown as { Telegram?: unknown }).Telegram = {
      WebApp: { initData: 'test-init-data-payload' },
    };
    let departmentsCalls = 0;
    apiPost.mockImplementation((url: string, body: Record<string, any>) => {
      if (url === SERVICES_URL) return Promise.resolve({ data: { service_ids: [73] } });
      if (url === MANIFEST_URL) return Promise.resolve({ data: linkedManifest });
      if (url === DEPARTMENTS_URL) {
        departmentsCalls += 1;
        if (departmentsCalls >= 2) {
          return Promise.reject({ response: { status: 503, data: { detail: { reason: 'bot_token_required' } } } });
        }
        return Promise.resolve({ data: { departments: departmentRows } });
      }
      if (url === PREVIEW_URL) return routeApiPostByUrl(PREVIEW_URL, body);
      return Promise.resolve({ data: {} });
    });

    renderBookSurface('?section=appointments');
    await selectDepartmentByName('Кардиология');
    await selectServiceByName('УЗИ сердца');

    // Leave the booking section (the departments effect is gated to
    // appointments, so no refetch happens there) and come back — the shell
    // refetches the reference list and the second attempt fails (503). The
    // selector renders empty/placeholder now, so the payload must NOT
    // silently carry the previously selected key.
    fireEvent.click(screen.getByLabelText('Открытый раздел: Визиты'));
    fireEvent.click(await screen.findByLabelText('Открытый раздел: Запись'));
    await waitFor(() => expect(departmentsCalls).toBe(2));

    await screen.findByText('Список отделений сейчас недоступен — можно отправить заявку без отделения.');
    fireEvent.click(screen.getByRole('button', { name: 'Проверить черновик' }));
    await waitFor(() => {
      expect(apiPost).toHaveBeenCalledWith(
        PREVIEW_URL,
        expect.objectContaining({ department: undefined }),
        expect.anything(),
      );
    });
  });

  it('clears a stale selected department when a successful refetch no longer lists it (round-16 P2)', async () => {
    (window as unknown as { Telegram?: unknown }).Telegram = {
      WebApp: { initData: 'test-init-data-payload' },
    };
    let departmentsCalls = 0;
    let resolveDepartmentRefetch!: (value: { data: { departments: typeof departmentRows } }) => void;
    const departmentRefetch = new Promise<{ data: { departments: typeof departmentRows } }>((resolve) => {
      resolveDepartmentRefetch = resolve;
    });
    apiPost.mockImplementation((url: string, body: Record<string, any>) => {
      if (url === SERVICES_URL) return Promise.resolve({ data: { service_ids: [73] } });
      if (url === MANIFEST_URL) return Promise.resolve({ data: linkedManifest });
      if (url === DEPARTMENTS_URL) {
        departmentsCalls += 1;
        if (departmentsCalls >= 2) {
          // The refetch SUCCEEDS, but cardio was deactivated in the
          // meantime: the ACTIVE reference now lists only derma.
          return departmentRefetch;
        }
        return Promise.resolve({ data: { departments: departmentRows } });
      }
      if (url === PREVIEW_URL) return routeApiPostByUrl(PREVIEW_URL, body);
      return Promise.resolve({ data: {} });
    });

    renderBookSurface('?section=appointments');
    await selectDepartmentByName('Кардиология');
    await selectServiceByName('УЗИ сердца');

    // Leave the booking section (no refetch happens there) and come back —
    // the refetch succeeds, so the selector no longer offers "Кардиология".
    // The custom Select renders the placeholder for an unmatched value, so
    // the UI LOOKS departmentless even while the form state still carries
    // the stale key — the divergence is only observable in the payload.
    fireEvent.click(screen.getByLabelText('Открытый раздел: Визиты'));
    fireEvent.click(await screen.findByLabelText('Открытый раздел: Запись'));
    await waitFor(() => expect(departmentsCalls).toBe(2));
    // A request count proves invocation, not that React applied its response.
    // Settle the reference update before checking the resulting submit payload.
    await act(async () => {
      resolveDepartmentRefetch({ data: { departments: [departmentRows[1]] } });
      await departmentRefetch;
    });
    expect(screen.getByLabelText('Отделение')).not.toHaveTextContent('Кардиология');

    fireEvent.click(screen.getByRole('button', { name: 'Проверить черновик' }));
    await waitFor(() => {
      expect(apiPost).toHaveBeenCalledWith(
        PREVIEW_URL,
        expect.objectContaining({ department: undefined }),
        expect.anything(),
      );
    });
  });

  it('degrades gracefully when the department reference endpoint fails — form stays usable without departments', async () => {
    (window as unknown as { Telegram?: unknown }).Telegram = {
      WebApp: { initData: 'test-init-data-payload' },
    };
    apiPost.mockImplementation((url: string) => {
      if (url === SERVICES_URL) return Promise.resolve({ data: { service_ids: [73] } });
      if (url === DEPARTMENTS_URL) {
        return Promise.reject({ response: { status: 503, data: { detail: { reason: 'bot_token_required' } } } });
      }
      return routeApiPostByUrl(url, {});
    });

    renderBookSurface('?section=appointments');

    // Selector renders (with the "no department" escape hatch), submit still works.
    await screen.findByLabelText('Отделение');
    await selectServiceByName('УЗИ сердца');
    fireEvent.click(screen.getByRole('button', { name: 'Проверить черновик' }));
    await waitFor(() => {
      expect(apiPost).toHaveBeenCalledWith(
        PREVIEW_URL,
        expect.objectContaining({ department: undefined }),
        expect.anything(),
      );
    });
  });
});

describe('TelegramMiniAppPatientShell patient-safe booking errors (P2, round-14)', () => {
  beforeEach(() => {
    apiPost.mockReset();
    (window as unknown as { Telegram?: unknown }).Telegram = {
      WebApp: { initData: 'test-init-data-payload' },
    };
  });

  afterEach(() => {
    delete (window as unknown as { Telegram?: unknown }).Telegram;
  });

  it('maps preview department_unknown to the patient-safe wording instead of the machine reason', async () => {
    apiPost.mockImplementation((url: string, _body: Record<string, any>) => {
      if (url === SERVICES_URL) return Promise.resolve({ data: { service_ids: [73] } });
      if (url === MANIFEST_URL) return Promise.resolve({ data: linkedManifest });
      if (url === DEPARTMENTS_URL) return Promise.resolve({ data: { departments: departmentRows } });
      if (url === PREVIEW_URL) return rejectWithReason(400, 'department_unknown');
      return Promise.resolve({ data: {} });
    });

    renderBookSurface('?section=appointments');
    await screen.findByLabelText('Отделение');
    await selectServiceByName('УЗИ сердца');
    fireEvent.click(screen.getByRole('button', { name: 'Проверить черновик' }));

    await waitFor(() => {
      expect(screen.getByText('Выберите отделение из списка и попробуйте ещё раз.')).toBeInTheDocument();
    });
    expect(screen.queryByText(/department_unknown/)).not.toBeInTheDocument();
  });

  it('maps create doctor_not_eligible to the patient-safe wording instead of the machine reason', async () => {
    apiPost.mockImplementation((url: string, body: Record<string, any>) => {
      if (url === SERVICES_URL) return Promise.resolve({ data: { service_ids: [73] } });
      if (url === MANIFEST_URL) return Promise.resolve({ data: linkedManifest });
      if (url === DEPARTMENTS_URL) return Promise.resolve({ data: { departments: departmentRows } });
      if (url === PREVIEW_URL) return routeApiPostByUrl(PREVIEW_URL, body);
      if (url === CREATE_URL) return rejectWithReason(400, 'doctor_not_eligible');
      return Promise.resolve({ data: {} });
    });

    renderBookSurface('?section=appointments');
    await screen.findByLabelText('Отделение');
    await selectServiceByName('УЗИ сердца');
    fireEvent.click(screen.getByRole('button', { name: 'Проверить черновик' }));

    // After a successful preview the create action becomes available.
    const createButton = await screen.findByRole('button', { name: 'Отправить заявку' });
    fireEvent.click(createButton);

    await waitFor(() => {
      expect(screen.getByText('Этот врач сейчас недоступен для записи. Выберите другого врача.')).toBeInTheDocument();
    });
    expect(screen.queryByText(/doctor_not_eligible/)).not.toBeInTheDocument();
  });

  it('maps preview telegram_link_inactive to the patient-safe wording instead of the machine reason (round-15 P2)', async () => {
    apiPost.mockImplementation((url: string, _body: Record<string, any>) => {
      if (url === SERVICES_URL) return Promise.resolve({ data: { service_ids: [73] } });
      if (url === MANIFEST_URL) return Promise.resolve({ data: linkedManifest });
      if (url === DEPARTMENTS_URL) return Promise.resolve({ data: { departments: departmentRows } });
      if (url === PREVIEW_URL) return rejectWithReason(403, 'telegram_link_inactive');
      return Promise.resolve({ data: {} });
    });

    renderBookSurface('?section=appointments');
    await screen.findByLabelText('Отделение');
    await selectServiceByName('УЗИ сердца');
    fireEvent.click(screen.getByRole('button', { name: 'Проверить черновик' }));

    await waitFor(() => {
      expect(screen.getByText('Ваша привязка к Telegram отключена. Свяжитесь с клиникой, чтобы восстановить доступ.')).toBeInTheDocument();
    });
    expect(screen.queryByText(/telegram_link_inactive/)).not.toBeInTheDocument();
  });

  it('maps create telegram_link_blocked to the patient-safe wording instead of the machine reason (round-15 P2)', async () => {
    apiPost.mockImplementation((url: string, body: Record<string, any>) => {
      if (url === SERVICES_URL) return Promise.resolve({ data: { service_ids: [73] } });
      if (url === MANIFEST_URL) return Promise.resolve({ data: linkedManifest });
      if (url === DEPARTMENTS_URL) return Promise.resolve({ data: { departments: departmentRows } });
      if (url === PREVIEW_URL) return routeApiPostByUrl(PREVIEW_URL, body);
      if (url === CREATE_URL) return rejectWithReason(403, 'telegram_link_blocked');
      return Promise.resolve({ data: {} });
    });

    renderBookSurface('?section=appointments');
    await screen.findByLabelText('Отделение');
    await selectServiceByName('УЗИ сердца');
    fireEvent.click(screen.getByRole('button', { name: 'Проверить черновик' }));

    const createButton = await screen.findByRole('button', { name: 'Отправить заявку' });
    fireEvent.click(createButton);

    await waitFor(() => {
      expect(screen.getByText('Доступ через Telegram сейчас заблокирован. Свяжитесь с клиникой.')).toBeInTheDocument();
    });
    expect(screen.queryByText(/telegram_link_blocked/)).not.toBeInTheDocument();
  });

  it('keeps the reason visible for genuinely unknown backend codes (diagnostics preserved)', async () => {
    apiPost.mockImplementation((url: string, _body: Record<string, any>) => {
      if (url === SERVICES_URL) return Promise.resolve({ data: { service_ids: [73] } });
      if (url === MANIFEST_URL) return Promise.resolve({ data: linkedManifest });
      if (url === DEPARTMENTS_URL) return Promise.resolve({ data: { departments: departmentRows } });
      if (url === PREVIEW_URL) return rejectWithReason(400, 'brand_new_future_reason');
      return Promise.resolve({ data: {} });
    });

    renderBookSurface('?section=appointments');
    await screen.findByLabelText('Отделение');
    await selectServiceByName('УЗИ сердца');
    fireEvent.click(screen.getByRole('button', { name: 'Проверить черновик' }));

    await waitFor(() => {
      expect(screen.getByText('Черновик записи не подтвержден: brand_new_future_reason')).toBeInTheDocument();
    });
  });
});
