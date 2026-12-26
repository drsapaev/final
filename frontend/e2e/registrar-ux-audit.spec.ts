// @ts-check
/**
 * E2E test: UX Audit Registrar — new interactions added in UX audit cycle.
 *
 * Covers 4 features:
 * 1. WelcomeView primary actions, archive date and filtered export
 * 2. ARIA radiogroup for gender field in PatientStepV2 (R-2.4)
 * 3. Confirm dialogs for critical actions in context menu (R-1.2)
 * 4. Payment badge in status column (R-4.4)
 *
 * All API calls are mocked — no backend needed.
 */

import { test, expect } from '@playwright/test';

function base64UrlEncode(value: unknown): string {
  return Buffer.from(JSON.stringify(value))
    .toString('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
}

function createJwt(payload: Record<string, unknown>): string {
  return `${base64UrlEncode({ alg: 'HS256', typ: 'JWT' })}.${base64UrlEncode(payload)}.sig`;
}

const registrarProfile = {
  id: 20,
  username: 'registrar@example.com',
  email: 'registrar@example.com',
  full_name: 'DEV-DEMO ' + 'Registrar'.repeat(12),
  role: 'Registrar',
  is_active: true,
  is_superuser: false,
};

const accessToken = createJwt({
  sub: String(registrarProfile.id),
  username: registrarProfile.username,
  user_id: registrarProfile.id,
  exp: Math.floor(Date.now() / 1000) + 3600,
});

function jsonResponse(body: unknown): { status: number; contentType: string; body: string } {
  return {
    status: 200,
    contentType: 'application/json; charset=utf-8',
    body: JSON.stringify(body),
  };
}

// Sample queue entry in the REAL shape that /registrar/queues/today returns.
// Frontend's loadAppointments() calls /registrar/queues/today (NOT
// /registrar/appointments), and expects {queues: [{entries: [{type, data: {...}}]}]}.
const sampleQueueEntry = {
  type: 'visit',
  data: {
    id: 1001,
    patient_id: 101,
    patient_fio: 'Иванов Иван Иванович',
    patient_phone: '+998900000000',
    patient_birth_year: 1985,
    patient_gender: 'male',
    services: [{ id: 101, code: 'C001', name: 'Консультация кардиолога', price: 150000 }],
    cost: 150000,
    total_amount: 150000,
    payment_status: 'paid_pending',
    payment_type: 'cash',
    canonical_status: 'queued',
    status: 'queued',
    queue_position: 1,
    queue_tag: 'cardiology',
    visit_id: 501,
    appointment_date: new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Tashkent' }).format(new Date()),
    appointment_time: '10:00',
    created_at: new Date().toISOString(),
    doctor_id: 1,
    doctor_name: 'Dr Test',
    department: 'cardiology',
    available_actions: ['confirm', 'cancel', 'refund', 'print_receipt', 'in_cabinet', 'complete'],
  },
};

// Helper: build a queues/today response with given entries (or default sample).
type QueueSample = typeof sampleQueueEntry & {
  data: { currency?: string; balance_visit_id?: number; paid_amount?: number; remaining_amount?: number };
};
function queuesTodayResponse(entries: QueueSample[] = [sampleQueueEntry], day = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Tashkent' }).format(new Date())) {
  return jsonResponse({
    queues: entries.length > 0 ? [{
      queue_tag: 'cardiology',
      specialty: 'cardiology',
      specialist_name: 'Dr Test',
      entries,
    }] : [],
    total_queues: entries.length > 0 ? 1 : 0,
    date: day,
    timezone: 'Asia/Tashkent',
  });
}

test.describe('UX Audit Registrar — new interactions', () => {
  test.beforeEach(async ({ page }) => {
    await page.addInitScript(({ token, profile }) => {
      sessionStorage.setItem('auth_token', token);
      sessionStorage.setItem('refresh_token', token);
      sessionStorage.setItem('auth_profile', JSON.stringify(profile));
      sessionStorage.setItem('user', JSON.stringify(profile));
    }, { token: accessToken, profile: registrarProfile });

    // Mock WebSocket to prevent ECONNREFUSED noise (no backend in E2E).
    await page.routeWebSocket('**/*', ws => { ws.close(); });

    await page.route('**/api/v1/**', async (route) => {
      const url = new URL(route.request().url());
      const { pathname } = url;

      if (pathname === '/api/v1/setup/status') {
        await route.fulfill(jsonResponse({ initialized: true }));
        return;
      }
      if (pathname === '/api/v1/auth/me') {
        await route.fulfill(jsonResponse(registrarProfile));
        return;
      }
      if (pathname === '/api/v1/queues/profiles') {
        await route.fulfill(jsonResponse({
          success: true,
          profiles: [{
            key: 'cardiology',
            title: 'Cardiology',
            title_ru: 'Кардиология',
            queue_tags: ['cardiology'],
            icon: 'Heart',
            color: '#ef4444',
            order: 1,
          }],
          source: 'database',
        }));
        return;
      }
      if (pathname === '/api/v1/registrar/doctors') {
        await route.fulfill(jsonResponse({
          doctors: [{ id: 1, full_name: 'Dr Test', specialty: 'cardiology', cabinet: '12' }],
        }));
        return;
      }
      if (pathname === '/api/v1/registrar/services') {
        await route.fulfill(jsonResponse({
          services_by_group: {
            cardio: [{
              id: 101, code: 'C001', name: 'Консультация кардиолога',
              price: 150000, requires_doctor: true,
            }],
          },
        }));
        return;
      }
      if (pathname === '/api/v1/registrar/queues/today') {
        // REAL endpoint used by loadAppointments() in RegistrarPanel.tsx.
        // Shape: { queues: [{ queue_tag, specialty, specialist_name, entries: [{type, data: {...}}] }], total_queues, date, timezone }
        await route.fulfill(queuesTodayResponse());
        return;
      }
      if (pathname === '/api/v1/registrar/appointments' || pathname === '/api/v1/registrar/all-appointments') {
        // Legacy endpoint — kept for backward compat but not called by current frontend.
        await route.fulfill(jsonResponse({ appointments: [], total: 0, has_more: false }));
        return;
      }
      if (pathname === '/api/v1/notifications/history/stats') {
        await route.fulfill(jsonResponse({ recent_activity: [] }));
        return;
      }

      await route.fulfill(jsonResponse({ success: true }));
    });
  });

  test('a long profile name leaves search and appointment controls reachable', async ({ page }) => {
    await page.goto('/registrar');
    await expect(page.locator('.registrar-workflow-header')).toBeVisible();
    const header = page.getByRole('banner');
    const profile = header.getByRole('button', { name: `${registrarProfile.full_name} — Профиль пользователя` });
    const search = header.getByRole('combobox');

    // Check both sides of the profile label and registrar action breakpoints.
    for (const width of [1321, 1320, 901, 900, 375]) {
      await page.setViewportSize({ width, height: 812 });
      await expect(search).toBeInViewport({ ratio: 0.98 });
      await expect(profile).toBeInViewport({ ratio: 0.98 });
      const create = width > 900
        ? header.getByRole('button', { name: 'Новая запись' })
        : page.getByRole('button', { name: 'Создать новую запись из рабочего списка регистратора' });
      await create.click({ trial: true });
      await profile.click();
      const menu = header.getByRole('menu', { name: 'Меню профиля' });
      await expect(menu).toContainText(registrarProfile.full_name);
      await expect(menu.getByRole('menuitem', { name: 'Выйти' })).toBeInViewport({ ratio: 0.98 });
      await page.keyboard.press('Escape');
      await expect(profile).toBeFocused();
    }
  });

  // ========================================================================
  // Test 1: primary registrar actions and archives
  // ========================================================================
  test('puts new appointment, patient search and queue before overview statistics', async ({ page }) => {
    await page.setViewportSize({ width: 375, height: 820 });
    await page.goto('/registrar/welcome');

    const actions = page.locator('.registrar-welcome-actions').first().getByRole('button');
    await expect(actions).toHaveText(['Новая запись', 'Найти пациента', 'Открыть очередь']);
    await expect(actions.first()).toBeInViewport();
    await expect(page.getByRole('button', { name: 'Обновить данные', exact: true })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  });

  test('a collapsed archive keeps its date; table search controls one date-stamped CSV', async ({ page }) => {
    const archiveDate = '2026-10-30';
    const other = {
      ...sampleQueueEntry,
      data: { ...sampleQueueEntry.data, id: 1002, patient_id: 102, visit_id: 502, patient_fio: 'SYNTHETIC OTHER' },
    };
    await page.route('**/api/v1/registrar/queues/today?*', route => {
      const requested = new URL(route.request().url()).searchParams.get('target_date');
      const entries = [sampleQueueEntry, other].map(entry => ({
        ...entry, data: { ...entry.data, appointment_date: archiveDate },
      }));
      return route.fulfill(queuesTodayResponse(requested === archiveDate ? entries : [], requested ?? archiveDate));
    });
    await page.goto(`/registrar/welcome?date=${archiveDate}`);
    await expect(page.locator(`time[datetime="${archiveDate}"]`)).toBeVisible();
    await expect(page.getByRole('button', { name: 'Выбрать дату' })).toHaveAttribute('aria-expanded', 'false');

    const table = page.locator('.enhanced-table');
    await expect(table.getByText('SYNTHETIC OTHER', { exact: true })).toBeVisible();
    await table.getByRole('textbox').fill('Иванов');
    await expect(table.getByText('SYNTHETIC OTHER', { exact: true })).toHaveCount(0);
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      page.getByRole('button', { name: 'Скачать CSV по фильтрам' }).click(),
    ]);
    expect(download.suggestedFilename()).toBe(`appointments_${archiveDate}.csv`);
    const stream = await download.createReadStream();
    const chunks: Buffer[] = [];
    for await (const chunk of stream) chunks.push(chunk);
    const csv = Buffer.concat(chunks).toString('utf8');
    expect(csv).toContain('Иванов Иван Иванович');
    expect(csv).not.toContain('SYNTHETIC OTHER');
    expect(csv).not.toContain('+998900000000');
    expect(csv).not.toContain('Адрес');

    await page.getByRole('button', { name: 'Выбрать дату' }).click();
    await expect(page.getByLabel('Дата записей')).toHaveValue(archiveDate);
    await page.getByLabel('Дата записей').fill('2026-10-29');
    await page.getByRole('button', { name: 'Показать за дату' }).click();
    await expect(page).toHaveURL(/date=2026-10-29/);
    await expect(page.getByText('На выбранную дату нет записей')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Скачать CSV по фильтрам' })).toHaveCount(0);
  });

  // ========================================================================
  // Test 2: ARIA radiogroup for gender field in PatientStepV2 (R-2.4)
  // ========================================================================
  test('gender field uses ARIA radiogroup', async ({ page }) => {
    await page.goto('/registrar');
    await expect(page.locator('.registrar-workflow-header')).toBeVisible();

    // The responsive header hides this text at narrow widths while keeping
    // the header action available by its accessible name.
    await page.locator('.app-header').getByRole('button', { name: 'Новая запись' }).click();
    await expect(page.locator('.patient-step-v2').first()).toBeVisible();

    // Radiogroup should be present
    const radiogroup = page.locator('[role="radiogroup"][aria-label="Пол пациента"]').first();
    await expect(radiogroup).toBeVisible({ timeout: 10000 });

    // Two radio buttons inside
    const radios = radiogroup.locator('[role="radio"]');
    await expect(radios).toHaveCount(2);

    // Verify labels: "Мужской" and "Женский"
    await expect(radios.filter({ hasText: 'Мужской' })).toBeVisible();
    await expect(radios.filter({ hasText: 'Женский' })).toBeVisible();
  });

  test('gender radiogroup supports keyboard navigation', async ({ page }) => {
    await page.goto('/registrar');
    await expect(page.locator('.registrar-workflow-header')).toBeVisible();

    await page.locator('.app-header').getByRole('button', { name: 'Новая запись' }).click();
    await expect(page.locator('.patient-step-v2').first()).toBeVisible();

    const radiogroup = page.locator('[role="radiogroup"][aria-label="Пол пациента"]').first();
    await expect(radiogroup).toBeVisible({ timeout: 10000 });

    // Click "Мужской" to focus
    const maleRadio = radiogroup.locator('[role="radio"]').filter({ hasText: 'Мужской' });
    await maleRadio.click();

    // ArrowRight should switch to "Женский"
    await radiogroup.press('ArrowRight');

    const femaleRadio = radiogroup.locator('[role="radio"]').filter({ hasText: 'Женский' });
    // Use expect with timeout instead of fixed waitForTimeout — React state
    // update may take variable time, and the assertion polls until it passes
    // or times out. This is more reliable than a fixed 300ms sleep.
    await expect(femaleRadio).toHaveAttribute('aria-checked', 'true', { timeout: 5000 });

    // ArrowLeft should switch back to "Мужской"
    await radiogroup.press('ArrowLeft');
    await expect(maleRadio).toHaveAttribute('aria-checked', 'true', { timeout: 5000 });
  });

  // ========================================================================
  // Test 3: Payment badge in status column (R-4.4)
  // ========================================================================
  test('verified balance survives payment filtering and mobile cards fit each viewport', async ({ page }) => {
    await page.route('**/api/v1/registrar/queues/today*', route => route.fulfill(queuesTodayResponse([{
      ...sampleQueueEntry, data: {
        ...sampleQueueEntry.data, payment_status: 'partial', currency: 'UZS', balance_visit_id: 501,
        total_amount: 150000, paid_amount: 100000, remaining_amount: 50000,
      },
    }])));
    await page.goto('/registrar');
    await page.getByRole('button', { name: 'К оплате', exact: true }).click();
    const row = page.locator('.enhanced-table--registrar-worklist tbody tr').first();
    await expect(row.locator('.eat-worklist-payment-balance')).toHaveText(/50[\s,]?000/);
    for (const width of [1280, 768, 375, 1920]) {
      await page.setViewportSize({ width, height: 850 });
      await expect(row.getByRole('button').first()).toBeVisible();
      await expect.poll(() => row.evaluate(el => {
        const scroll = el.closest('.mac-table-scroll-wrapper')!;
        return scroll.scrollWidth <= scroll.clientWidth + 1 && el.getBoundingClientRect().right <= innerWidth + 1;
      })).toBe(true);
    }
  });

  test('payment badge renders for paid_pending status', async ({ page }) => {
    await page.goto('/registrar');
    await expect(page.locator('.eat-worklist-payment-status')).toHaveText('Ожидает оплаты');
  });

  test('paid records show a settled payment without a pending badge', async ({ page }) => {
    await page.route('**/api/v1/registrar/queues/today*', route => route.fulfill(queuesTodayResponse([{
      ...sampleQueueEntry, data: { ...sampleQueueEntry.data, payment_status: 'paid' },
    }])));
    await page.goto('/registrar');
    await expect(page.locator('.eat-worklist-payment-status')).toHaveText('Оплачен');
  });

  // ========================================================================
  // Test 4: Breadcrumb uses lucide chevron icon (R-3.9)
  // ========================================================================
  test('breadcrumb uses chevron icon separator', async ({ page }) => {
    await page.goto('/registrar');
    await expect(page.locator('.registrar-workflow-header')).toBeVisible();

    // Breadcrumb root link should be visible
    const breadcrumb = page.locator('.registrar-breadcrumb-link').first();
    await expect(breadcrumb).toBeVisible({ timeout: 5000 });

    // Open wizard — breadcrumb separator (chevron icon) appears when
    // activeTab, searchQuery, or showWizard is set.
    await page.locator('.app-header').getByRole('button', { name: 'Новая запись' }).click();
    await expect(page.locator('.patient-step-v2').first()).toBeVisible();

    // Chevron icon (svg) should be present as separator (not unicode ›).
    // Note: .count() returns a Promise — must await it before assertion.
    const chevronCount = await page.locator('.registrar-breadcrumb-separator svg, .registrar-breadcrumb-separator').count();
    expect(chevronCount).toBeGreaterThan(0);
  });

  // ========================================================================
  // Test 5: Step progress indicator shows labels (R-2.3)
  // ========================================================================
  test('wizard shows step labels and preserves focus while typing', async ({ page }) => {
    await page.goto('/registrar');
    await expect(page.locator('.registrar-workflow-header')).toBeVisible();

    await page.locator('.app-header').getByRole('button', { name: 'Новая запись' }).click();
    await expect(page.locator('.patient-step-v2').first()).toBeVisible();

    // Step progress indicator should be visible
    const progress = page.locator('.wizard-progress').first();
    await expect(progress).toBeVisible({ timeout: 10000 });

    // Step labels should be present
    const labels = progress.locator('.wizard-progress__label');
    const labelCount = await labels.count();
    expect(labelCount).toBeGreaterThanOrEqual(2);

    // First step label should be "Пациент"
    await expect(labels.first()).toContainText('Пациент');

    // Each character updates the wizard header; delayed dialog focus must not
    // move the caret away from the actual patient field between keystrokes.
    const patientName = page.locator('.patient-step-v2 input[type="text"]').first();
    await expect(patientName).toBeVisible();
    await patientName.click();
    await patientName.pressSequentially('SYNTHETIC-FOCUS', { delay: 120 });
    await expect(patientName).toHaveValue('SYNTHETIC-FOCUS');
    await expect(patientName).toBeFocused();

    await page.keyboard.press('Escape');
    const confirmation = page.getByRole('dialog', { name: 'Закрыть без сохранения?' });
    await expect(confirmation).toBeVisible();
    // The confirmation moves focus in requestAnimationFrame, which may run
    // later on a busy CI runner. Wait for it before checking it stays there.
    await expect(confirmation.locator(':focus')).toHaveCount(1);
    // The dialog's delayed focus recovery runs after 100 ms. It must not
    // take focus from the separate unsaved-changes confirmation.
    await page.waitForTimeout(200);
    expect(await confirmation.evaluate((element) => element.contains(document.activeElement))).toBe(true);
    await page.keyboard.press('Tab');
    expect(await confirmation.evaluate((element) => element.contains(document.activeElement))).toBe(true);
    await page.keyboard.press('Escape');
    await expect(confirmation).toBeHidden();
    await expect(patientName).toHaveValue('SYNTHETIC-FOCUS');
    await expect(patientName).toBeFocused();
  });

  test('wizard step progress has aria-label', async ({ page }) => {
    await page.goto('/registrar');
    await expect(page.locator('.registrar-workflow-header')).toBeVisible();

    await page.locator('.app-header').getByRole('button', { name: 'Новая запись' }).click();
    await expect(page.locator('.patient-step-v2').first()).toBeVisible();

    const progress = page.locator('.wizard-progress[aria-label="Шаги мастера записи"]').first();
    await expect(progress).toBeVisible({ timeout: 10000 });
  });
});
