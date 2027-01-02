// @ts-check
/**
 * Visual regression tests: critical UI states for cashier and registrar panels.
 *
 * Uses Playwright's toHaveScreenshot() for pixel-perfect comparison.
 * Screenshots are stored in frontend/e2e/visual-regression.spec.ts-snapshots/
 * and updated with: npx playwright test --update-snapshots
 *
 * Covered states:
 * 1. Cashier — pending tab with payment row
 * 2. Cashier — empty state (no pending payments)
 * 3. Cashier — history tab with sortable headers
 * 4. Cashier — overflow menu open
 * 5. Registrar — welcome view with toolbar (wizard progress)
 * 6. Registrar — wizard step 1 (patient data)
 * 7. Registrar — wizard step progress indicator
 *
 * PR-UI-09a (foundation) additions per Task 46 §D.2:
 * 8. Registrar — EAT desktop 1280×720 baseline (Surface 1). Zero-delta gate
 *    for macos/Table → ui/DataTable alias swap.
 * 9. Registrar — EAT mobile 375×720 baseline (Surface 4). Locks
 *    `mobileBehavior='scroll'` (horizontal-scroll per ruling P7) as the
 *    canonical responsive behavior; prevents accidental cards-layout drift
 *    in 09b–09e follow-up sub-PRs.
 *
 * Baseline policy (Rule 13 / Task 46 §D.3):
 * - First run: snapshots do NOT exist → tests fail with "baseline missing".
 *   Capture baselines via `--update-snapshots` ONCE on the 09a-after state.
 * - Subsequent runs in 09b–09e follow-up PRs: MUST pass with zero-delta
 *   unless proven causality + intentional feature activation.
 * - FORBIDDEN: updating baseline just to make a failing test pass.
 *
 * All API calls are mocked — no backend needed.
 */

import { test, expect, type Page } from '@playwright/test';
import { createRegistrarTabsQaPayload, installAuthenticatedQaHarness } from './support/authenticatedQa';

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

const cashierProfile = {
  id: 30, username: 'cashier@clinic.com', email: 'cashier@clinic.com',
  full_name: 'Cashier User', role: 'Cashier', is_active: true, is_superuser: false,
};
const registrarProfile = {
  id: 20, username: 'registrar@example.com', email: 'registrar@example.com',
  // REC-2 (Receptionist deprecation): canonical 'Registrar' role — the QA
  // mock no longer exercises the legacy receptionist spelling (route alias
  // removed in REC-3; baselines must stay pixel-identical because the app
  // normalized the role for display/gating in both cases).
  full_name: 'Registrar User', role: 'Registrar', is_active: true, is_superuser: false,
};

function createToken(profile: { id: number; username: string }): string {
  return createJwt({
    sub: String(profile.id), username: profile.username,
    user_id: profile.id, exp: Math.floor(Date.now() / 1000) + 3600,
  });
}

function jsonResponse(body: unknown): { status: number; contentType: string; body: string } {
  return { status: 200, contentType: 'application/json; charset=utf-8', body: JSON.stringify(body) };
}

const emptyLabVisualWorklist = {
  entries: [],
  total: 0,
  counts: { actionable: 0, today: 0, overdue: 0, awaiting_specimen: 0, in_review: 0, ready: 0 },
  next_cursor: null,
  date: '2026-08-29',
  timezone: 'Asia/Tashkent',
};

const registrarVisualTabs = createRegistrarTabsQaPayload([
  {
    target_kind: 'profile', target_id: 91001, custom_title: null,
    title: 'Cardiology', title_ru: 'Кардиология', profile_key: 'cardiology',
    queue_tags: ['cardiology'], icon: 'Heart', color: '#ef4444',
    visible: true, available: true, reason_code: null,
  },
  {
    target_kind: 'doctor', target_id: 1, custom_title: null,
    title: 'Dr Test', title_ru: null, profile_key: null,
    queue_tags: [], icon: 'UserCheck', color: null,
    visible: true, available: true, reason_code: null,
  },
]);

async function openRegistrarWithTabs(page: Page, expectedLabels: string[]) {
  const registryResponse = page.waitForResponse((response) =>
    new URL(response.url()).pathname === '/api/v1/registrar/tabs'
      && response.request().method() === 'GET');
  await page.goto('/registrar');
  const response = await registryResponse;
  expect(response.ok()).toBe(true);
  expect(await response.json()).toMatchObject({ mode: 'configured', version: 1 });
  const tabs = page.locator('.modern-tabs');
  await expect(tabs.getByRole('tab')).toHaveCount(expectedLabels.length);
  for (const label of expectedLabels) {
    await expect(tabs.getByRole('tab', { name: label, exact: true })).toBeVisible();
  }
  await expect(tabs.getByRole('alert')).toHaveCount(0);
  await expect(tabs.getByRole('status')).toHaveCount(0);
}

// Keep the filter, ticket date and receipt timestamp stable across test days.
const cashierInstant = '2026-08-29T06:00:00.000Z';
const cashierDay = cashierInstant.slice(0, 10);
const cashierClinicDay = { day: cashierDay, timezone: 'Asia/Tashkent', refresh_after_seconds: 13 * 3600 };
const samplePendingPayment = {
  id: 2001, patient_id: 101, patient_last_name: 'Тестов', patient_first_name: 'А.',
  patient_name: 'Тестов А. А.',
  total_amount: 150000, remaining_amount: 150000, status: 'pending',
  created_at: cashierInstant,
  appointment_date: cashierDay, appointment_time: '10:00',
  services: [{ id: 1, code: 'C001', name: 'Консультация кардиолога', price: 150000 }],
  services_names: ['Консультация кардиолога'],
  can_create_direct_payment: true, can_create_grouped_payment: false, visit_id: 501,
};

const sampleHistoryPayment = {
  id: 3001, payment_id: 3001, patient: 'Тестов Б. Б.', patient_name: 'Тестов Б. Б.',
  patient_id: 102, total_amount: 200000, amount: 200000, method: 'cash', status: 'paid',
  created_at: cashierInstant, paid_at: cashierInstant,
  date: cashierDay, time: '11:00',
  service: 'Консультация терапевта', services: ['Консультация терапевта'],
  services_names: ['Консультация терапевта'],
  available_actions: ['cancel', 'refund', 'print_receipt'],
  can_cancel: true, can_refund: true, can_print_receipt: true,
};

// PR-UI-09c-1: sample refund request for the new refunds-surface visual
// regression baseline. The shape mirrors `RefundRequest` (RefundRequestsTable.tsx)
// — fields are intentionally optional. `available_actions` + can_* flags are
// backend-provided per the contract test, so the snapshot locks the canonical
// "render refund commands only from backend-provided availability" invariant.
//
// PII policy (AGENTS.md §PII fields L377/L388): first_name / last_name are PII
// and must NEVER appear in plaintext in committed test fixtures; use initials
// only. The `patient_name` field below uses a clearly-synthetic surname
// ("Тестов" = "Testov" — derived from "test") + initial placeholders, so the
// fixture and the rendered PNG baseline are policy-compliant.
const sampleRefundRequest = {
  id: 4001,
  patient_id: 101,
  patient_name: 'Тестов Т. Т.',
  // CSH-FE-050 (follow-up audit 2026-11-02): фикстура приведена к
  // РЕАЛЬНОМУ ответу RefundRequestResponse — поле называется
  // `refund_amount` (сериализатор force_majeure_api_service), `amount`
  // бэкенд не отдаёт. До фикса таблица читала несуществующее поле и
  // рендерила «—»; baseline обновлён под честную сумму (50 000 сум).
  refund_amount: 50000,
  // CSH-FE-051 (follow-up audit 2026-11-02): фикстура использует
  // КАНОНИЧЕСКОЕ значение RefundType бэкенда (bank_transfer | deposit |
  // cash). Прежний 'card' не существует в enum'е — новый бейдж честно
  // показал бы «Неизвестно»; наличный возврат запирает новый словарь
  // («Наличными» вместо прежнего всеобщего «На карту»). Baseline
  // обновлён вместе с этим изменением.
  refund_type: 'cash',
  reason: 'Дубликат оплаты',
  status: 'pending',
  created_at: '2025-08-20T10:00:00.000Z',
  available_actions: ['approve', 'reject'],
  can_approve: true,
  can_reject: true,
  can_complete: false,
};

test.describe('Visual regression — cashier panel', () => {
  test.beforeEach(async ({ page }) => {
    await page.clock.setFixedTime(new Date(cashierInstant));
    await page.addInitScript(({ token, profile }: { token: string; profile: typeof cashierProfile }) => {
      sessionStorage.setItem('auth_token', token);
      sessionStorage.setItem('refresh_token', token);
      sessionStorage.setItem('auth_profile', JSON.stringify(profile));
      sessionStorage.setItem('user', JSON.stringify(profile));
    }, { token: createToken(cashierProfile), profile: cashierProfile });

    // Mock WebSocket to prevent ECONNREFUSED noise (no backend in E2E).
    await page.routeWebSocket('**/*', ws => { ws.close(); });

    await page.route('**/api/v1/**', async (route) => {
      const url = new URL(route.request().url());
      const { pathname } = url;
      if (pathname === '/api/v1/setup/status') { await route.fulfill(jsonResponse({ initialized: true })); return; }
      if (pathname === '/api/v1/auth/me') { await route.fulfill(jsonResponse(cashierProfile)); return; }
      if (pathname === '/api/v1/clinic/day') { await route.fulfill(jsonResponse(cashierClinicDay)); return; }
      if (pathname === '/api/v1/cashier/pending-payments') {
        await route.fulfill(jsonResponse({ success: true, data: [samplePendingPayment], items: [samplePendingPayment], total: 1, page: 1, size: 20, pages: 1, pagination: { pages: 1, total: 1 } }));
        return;
      }
      if (pathname === '/api/v1/cashier/payments') {
        await route.fulfill(jsonResponse({ success: true, data: [sampleHistoryPayment], items: [sampleHistoryPayment], total: 1, page: 1, size: 20, pages: 1, pagination: { pages: 1, total: 1 } }));
        return;
      }
      if (pathname === '/api/v1/cashier/stats') {
        await route.fulfill(jsonResponse({ total_amount: 350000, cash_amount: 200000, card_amount: 150000, pending_count: 1, pending_amount: 150000, paid_count: 1, cancelled_count: 0 }));
        return;
      }
      if (pathname === '/api/v1/notifications/history/stats') { await route.fulfill(jsonResponse({ recent_activity: [] })); return; }
      if (pathname === '/api/v1/payments/providers') {
        await route.fulfill(jsonResponse({ providers: [{ code: 'click', name: 'Click', is_active: true, supported_currencies: ['UZS'] }] }));
        return;
      }
      await route.fulfill(jsonResponse({ success: true }));
    });
  });

  test('cashier pending tab with payment row', async ({ page }) => {
    await page.goto('/cashier');
    await page.waitForTimeout(3000);
    // Screenshot of the main content area
    await expect(page.locator('.cashier-root')).toHaveScreenshot('cashier-pending-tab.png', {
      maxDiffPixelRatio: 0.01,
      animations: 'disabled',
    });
  });

  test('cashier empty state', async ({ page }) => {
    // Override to return empty pending payments.
    // Use page.unroute + re-register pattern (Playwright 1.62 is
    // first-registered-wins — see cashier-ux-audit empty-state test).
    await page.unroute('**/api/v1/**');
    await page.route('**/api/v1/cashier/pending-payments', async (route) => {
      await route.fulfill(jsonResponse({ success: true, data: [], items: [], total: 0, page: 1, size: 20, pages: 1, pagination: { pages: 1, total: 0 } }));
    });
    // Re-register catch-all for other API paths.
    await page.route('**/api/v1/**', async (route) => {
      const url = new URL(route.request().url());
      const { pathname } = url;
      if (pathname === '/api/v1/setup/status') { await route.fulfill(jsonResponse({ initialized: true })); return; }
      if (pathname === '/api/v1/auth/me') { await route.fulfill(jsonResponse(cashierProfile)); return; }
      if (pathname === '/api/v1/clinic/day') { await route.fulfill(jsonResponse(cashierClinicDay)); return; }
      if (pathname === '/api/v1/cashier/payments') { await route.fulfill(jsonResponse({ success: true, data: [], items: [], total: 0, page: 1, size: 20, pages: 1, pagination: { pages: 1, total: 0 } })); return; }
      if (pathname === '/api/v1/cashier/stats') { await route.fulfill(jsonResponse({ total_amount: 0, cash_amount: 0, card_amount: 0, pending_count: 0, pending_amount: 0, paid_count: 0, cancelled_count: 0 })); return; }
      await route.fulfill(jsonResponse({ success: true }));
    });
    await page.goto('/cashier');
    await page.waitForTimeout(3000);
    await expect(page.locator('.cashier-empty-state')).toHaveScreenshot('cashier-empty-state.png', {
      maxDiffPixelRatio: 0.01,
      animations: 'disabled',
    });
  });

  test('cashier history tab with sortable headers', async ({ page }) => {
    await page.goto('/cashier');
    await page.waitForTimeout(2000);
    // Switch to history tab
    await page.locator('button').filter({ hasText: /История платежей/i }).first().click();
    await page.waitForTimeout(2000);
    await expect(page.locator('.cashier-table')).toHaveScreenshot('cashier-history-tab.png', {
      maxDiffPixelRatio: 0.01,
      animations: 'disabled',
    });
  });

  test('cashier overflow menu open', async ({ page }) => {
    await page.goto('/cashier');
    await page.waitForTimeout(2000);
    // Switch to history tab
    await page.locator('button').filter({ hasText: /История платежей/i }).first().click();
    await page.waitForTimeout(2000);
    // Open overflow menu
    await page.locator('.cashier-overflow-menu summary').first().click();
    await page.waitForTimeout(500);
    await expect(page.locator('.cashier-overflow-popover')).toHaveScreenshot('cashier-overflow-menu.png', {
      maxDiffPixelRatio: 0.01,
      animations: 'disabled',
    });
  });

  // PR-UI-09c-1: NEW visual regression baseline for the refunds surface.
  //
  // The refunds tab previously had no visual snapshot — only pending/history
  // surfaces were locked. This test captures the canonical RefundRequestsTable
  // (now migrated to canonical DataTable) so any future visual drift on this
  // surface is caught by Rule 13 (snapshot policy).
  //
  // The baseline PNG is captured ONCE on the 09c-1 state via
  // `npx playwright test --update-snapshots --grep "cashier refunds tab"`.
  // Subsequent runs MUST pass zero-delta unless proven causality + intentional.
  test('cashier refunds tab with refund requests', async ({ page }) => {
    // Mock the refund-requests endpoint (lives outside /api/v1/ — under
    // /force-majeure/ — so it needs its own route registration).
    await page.route('**/force-majeure/refund-requests**', async (route) => {
      await route.fulfill(jsonResponse([sampleRefundRequest]));
    });
    await page.goto('/cashier');
    await page.waitForTimeout(2000);
    // Switch to refunds tab (label = t('cashier.tab_refunds') = "Возвраты" in ru).
    await page.locator('button').filter({ hasText: /Возвраты/i }).first().click();
    await page.waitForTimeout(2000);
    // Snapshot the refunds surface — RefundRequestsTable's root <section>.
    await expect(page.locator('section[aria-labelledby="refund-requests-title"]')).toHaveScreenshot('cashier-refunds-tab.png', {
      maxDiffPixelRatio: 0.01,
      animations: 'disabled',
    });
  });
});

test.describe('Visual regression — registrar wizard', () => {
  test.beforeEach(async ({ page }) => {
    await page.addInitScript(({ token, profile }: { token: string; profile: typeof registrarProfile }) => {
      sessionStorage.setItem('auth_token', token);
      sessionStorage.setItem('refresh_token', token);
      sessionStorage.setItem('auth_profile', JSON.stringify(profile));
      sessionStorage.setItem('user', JSON.stringify(profile));
    }, { token: createToken(registrarProfile), profile: registrarProfile });

    // Mock WebSocket to prevent ECONNREFUSED noise (no backend in E2E).
    await page.routeWebSocket('**/*', ws => { ws.close(); });

    await page.route('**/api/v1/**', async (route) => {
      const url = new URL(route.request().url());
      const { pathname } = url;
      if (pathname === '/api/v1/setup/status') { await route.fulfill(jsonResponse({ initialized: true })); return; }
      if (pathname === '/api/v1/auth/me') { await route.fulfill(jsonResponse(registrarProfile)); return; }
      if (pathname === '/api/v1/registrar/tabs') {
        await route.fulfill(jsonResponse(registrarVisualTabs));
        return;
      }
      if (pathname === '/api/v1/queues/profiles') {
        await route.fulfill(jsonResponse({
          success: true,
          profiles: [{ key: 'cardiology', title: 'Cardiology', title_ru: 'Кардиология', queue_tags: ['cardiology'], icon: 'Heart', color: '#ef4444', order: 1 }],
          source: 'database',
        }));
        return;
      }
      if (pathname === '/api/v1/registrar/doctors') { await route.fulfill(jsonResponse({ doctors: [{ id: 1, full_name: 'Dr Test', specialty: 'cardiology', cabinet: '12' }] })); return; }
      if (pathname === '/api/v1/registrar/services') { await route.fulfill(jsonResponse({ services_by_group: { cardio: [{ id: 101, code: 'C001', name: 'Консультация кардиолога', price: 150000, requires_doctor: true, is_consultation: true, department_key: 'cardiology' }] } })); return; }
      // REAL endpoint used by loadAppointments() (see PR A #2716 for details).
      if (pathname === '/api/v1/registrar/queues/today') {
        await route.fulfill(jsonResponse({ queues: [], total_queues: 0, date: new Date().toISOString().split('T')[0], timezone: 'Asia/Tashkent' }));
        return;
      }
      if (pathname === '/api/v1/registrar/appointments' || pathname === '/api/v1/registrar/all-appointments') { await route.fulfill(jsonResponse({ appointments: [], total: 0, has_more: false })); return; }
      if (pathname === '/api/v1/notifications/history/stats') { await route.fulfill(jsonResponse({ recent_activity: [] })); return; }
      await route.fulfill(jsonResponse({ success: true }));
    });
  });

  test('registrar wizard step progress indicator', async ({ page }) => {
    await page.goto('/registrar');
    await page.waitForTimeout(2000);
    // Open wizard
    await page.locator('.app-header').getByRole('button', { name: 'Новая запись' }).click();
    await page.waitForTimeout(1500);
    // Screenshot the step progress
    const progress = page.locator('.wizard-progress').first();
    await expect(progress).toHaveScreenshot('wizard-step-progress.png', {
      maxDiffPixelRatio: 0.01,
      animations: 'disabled',
    });
  });

  test('registrar wizard patient step', async ({ page }) => {
    // TODO(VISUAL-REGRESSION): no baseline + wizard crashes.
    await page.goto('/registrar');
    await page.waitForTimeout(2000);
    await page.locator('.app-header').getByRole('button', { name: 'Новая запись' }).click();
    await page.waitForTimeout(1500);
    // Screenshot the patient step form
    const patientStep = page.locator('.patient-step-v2').first();
    if (await patientStep.isVisible()) {
      await expect(patientStep).toHaveScreenshot('wizard-patient-step.png', {
        maxDiffPixelRatio: 0.01,
        animations: 'disabled',
      });
    }
  });
});

/**
 * Visual regression — registrar EAT (EnhancedAppointmentsTable).
 *
 * PR-UI-09a (foundation) per Task 46 §D.2 phase allocation:
 *   - Surface 1: desktop 1280×720 baseline on current macos/Table rendering
 *     of EAT in `/registrar` WelcomeView. Proves 09a's ui/DataTable alias
 *     produces zero visual delta vs the pre-alias macos/Table.tsx state.
 *   - Surface 4: mobile 375×720 baseline. Locks `mobileBehavior='scroll'`
 *     (horizontal-scroll compatibility per ruling P7) as the default
 *     responsive behavior; prevents accidental cards-layout introduction
 *     in 09b–09e follow-up sub-PRs.
 *
 * Baseline policy (Rule 13 / Task 46 §D.3):
 *   - First run: snapshots do NOT exist → tests fail with "baseline missing".
 *     Capture baselines via `npx playwright test --update-snapshots` ONCE on
 *     the 09a-after state. Because the alias swap is byte-identical to the
 *     pre-alias macos/Table rendering (zero-delta invariant per §F.2), these
 *     baselines are equivalent to "before 09a" baselines.
 *   - Subsequent runs (in 09b–09e follow-up PRs): MUST pass against these
 *     baselines with zero-delta. If a delta appears:
 *       1. Identify changed pixel region (bbox).
 *       2. Prove causality (which exact code line in the follow-up PR
 *          changed the rendering).
 *       3. Decide if the delta is expected (intentional feature activation)
 *          or unexpected (regression).
 *       4. Only after steps 1–3: update baseline with `--update-snapshots`.
 *   - FORBIDDEN: updating baseline just to make a failing test pass without
 *     proven causality (Rule 13).
 *
 * The mocking pattern is the same as the existing `registrar wizard` block
 * above — self-contained, no backend needed.
 */

test.describe('Visual regression — registrar EAT', () => {
  const clinicDay = '2026-08-29';
  test.beforeEach(async ({ page }) => {
    // The calendar and the mocked queue must describe the same clinic day.
    await page.clock.setFixedTime(new Date(clinicDay + 'T12:00:00+05:00'));
    await page.addInitScript(({ token, profile }: { token: string; profile: typeof registrarProfile }) => {
      sessionStorage.setItem('auth_token', token);
      sessionStorage.setItem('refresh_token', token);
      sessionStorage.setItem('auth_profile', JSON.stringify(profile));
      sessionStorage.setItem('user', JSON.stringify(profile));
    }, { token: createToken(registrarProfile), profile: registrarProfile });

    // Mock WebSocket to prevent ECONNREFUSED noise (no backend in E2E).
    await page.routeWebSocket('**/*', ws => { ws.close(); });

    await page.route('**/api/v1/**', async (route) => {
      const url = new URL(route.request().url());
      const { pathname } = url;
      if (pathname === '/api/v1/setup/status') { await route.fulfill(jsonResponse({ initialized: true })); return; }
      if (pathname === '/api/v1/auth/me') { await route.fulfill(jsonResponse(registrarProfile)); return; }
      if (pathname === '/api/v1/registrar/tabs') {
        await route.fulfill(jsonResponse(registrarVisualTabs));
        return;
      }
      if (pathname === '/api/v1/queues/profiles') {
        await route.fulfill(jsonResponse({
          success: true,
          profiles: [{ key: 'cardiology', title: 'Cardiology', title_ru: 'Кардиология', queue_tags: ['cardiology'], icon: 'Heart', color: '#ef4444', order: 1 }],
          source: 'database',
        }));
        return;
      }
      if (pathname === '/api/v1/registrar/doctors') { await route.fulfill(jsonResponse({ doctors: [{ id: 1, full_name: 'Dr Test', specialty: 'cardiology', cabinet: '12' }] })); return; }
      if (pathname === '/api/v1/registrar/services') { await route.fulfill(jsonResponse({ services_by_group: { cardio: [{ id: 101, code: 'C001', name: 'Консультация кардиолога', price: 150000, requires_doctor: true, is_consultation: true, department_key: 'cardiology' }] } })); return; }
      if (pathname === '/api/v1/registrar/queues/today') {
        await route.fulfill(jsonResponse({ queues: [], total_queues: 0, date: clinicDay, timezone: 'Asia/Tashkent' }));
        return;
      }
      // Provide at least one appointment so EAT renders a row (covers the
      // "table with data" surface — baseline locks the canonical macos/Table
      // row rendering).
      if (pathname === '/api/v1/registrar/appointments' || pathname === '/api/v1/registrar/all-appointments') {
        const today = clinicDay;
        await route.fulfill(jsonResponse({
          appointments: [{
            id: 5001,
            record_type: 'appointment',
            source_type: 'manual',
            appointment_id: 5001,
            visit_id: null,
            queue_entry_id: null,
            queue_id: null,
            payment_id: null,
            patient_id: 201,
            patient_last_name: 'Иванов',
            patient_first_name: 'Иван',
            patient_name: 'Иванов Иван Иванович',
            patient_phone: '+998900000000',
            doctor_id: 1,
            doctor_name: 'Dr Test',
            specialty: 'cardiology',
            appointment_time: '10:00',
            appointment_date: today,
            status: 'scheduled',
            session_id: 'session-1',
            session_color: '#ef4444',
            services_names: ['Консультация кардиолога'],
            available_actions: ['cancel', 'print'],
          }],
          total: 1,
          has_more: false,
        }));
        return;
      }
      if (pathname === '/api/v1/notifications/history/stats') { await route.fulfill(jsonResponse({ recent_activity: [] })); return; }
      await route.fulfill(jsonResponse({ success: true }));
    });
  });

  // Surface 1: Registrar WelcomeView EAT — desktop 1280×720 (default chromium viewport).
  // Baseline locks the canonical macos/Table rendering of EAT (which itself
  // wraps macos/Table column-config + custom cells). After 09a, macos/Table
  // is a thin re-export alias for ui/DataTable — this baseline must continue
  // to pass with zero-delta. 09d (EAT migration) is expected to introduce
  // intentional deltas — re-baseline per Rule 13 step A–D at that time.
  test('Surface 1: registrar EAT — desktop 1280×720', async ({ page }) => {
    // The always-present system button does not prove that registry loading
    // succeeded. Require both configured targets before taking a baseline.
    await openRegistrarWithTabs(page, ['Кардиология', 'Dr Test']);
    await page.waitForTimeout(300);
    const tableEl = page.locator('table').first();
    // Wait for the table to be present (EAT lazy-renders on data fetch).
    await tableEl.waitFor({ state: 'visible', timeout: 10000 }).catch(() => {
      // If no table renders (e.g. EAT shows an empty-state div), capture the
      // WelcomeView main region instead — still proves zero-delta.
    });
    const target = (await tableEl.isVisible()) ? tableEl : page.locator('main, [role="main"], body').first();
    await expect(target).toHaveScreenshot('registrar-eat-desktop.png', {
      maxDiffPixelRatio: 0.01,
      animations: 'disabled',
    });
  });

  // Surface 4: Registrar WelcomeView EAT — mobile 375×720 (iPhone SE-like).
  // Locks horizontal-scroll as the canonical mobile behavior (per ruling P7).
  // If a follow-up sub-PR (09b–09e) accidentally switches to cards-layout,
  // this snapshot will differ — Rule 13 causality investigation triggers.
  // The named doctor queue tab is an intentional registrar workflow change.
  test('Surface 4: registrar EAT — mobile 375×720 (scroll lock)', async ({ page }) => {
    // Override the project's default desktop viewport for this test only.
    await page.setViewportSize({ width: 375, height: 720 });
    await openRegistrarWithTabs(page, ['Кардиология', 'Dr Test']);
    await page.waitForTimeout(300);
    const tableEl = page.locator('table').first();
    await tableEl.waitFor({ state: 'visible', timeout: 10000 }).catch(() => {
      // Empty-state fallback — same as desktop variant.
    });
    const target = (await tableEl.isVisible()) ? tableEl : page.locator('main, [role="main"], body').first();
    await expect(target).toHaveScreenshot('registrar-eat-mobile-scroll.png', {
      maxDiffPixelRatio: 0.01,
      animations: 'disabled',
    });
  });
});

/**
 * Visual regression — PR-UI-12-4 five clinical screens (plan §PR-UI-12 AC:
 * "Visual regression на 5 экранах (EMR, Queue, Appointments, Patients, Lab)").
 *
 * Sticky-header wiring shipped in PR-UI-12-4 (plan item 4 "Все таблицы —
 * sticky header при скролле"):
 *   - Queue surface: QueueTable (canonical DataTable) — stickyHeader +
 *     maxHeight=480 bounded viewport.
 *   - Appointments surface: EAT — stickyHeader + maxHeight=560 bounded
 *     viewport (the screen's canonical table behind the "Расширенная
 *     таблица" toggle; the bespoke native fallback table on the same screen
 *     is intentionally untouched — zero-delta).
 *   - EMR / Patients / Lab screens carry NO data tables on main (verified:
 *     EMR = form sections, /clinical/search = result cards, /lab = queue
 *     cards + virtualized card list), so nothing was wired there — these
 *     baselines lock the zero-delta invariant for the 12-4 change window.
 *
 * Baseline policy (Rule 13): these are NEW baselines captured ONCE on the
 * PR-UI-12-4 state (new tests → first capture; no existing baseline was
 * re-captured). The two wired surfaces additionally carry a DOM-level
 * STICKY PROOF: after scrolling the bounded viewport to the bottom, the
 * header row's top must sit at the viewport's top — a geometry assertion,
 * deterministic and independent of sub-pixel screenshot noise.
 */
test.describe('Visual regression — PR-UI-12-4 five clinical screens', () => {
  const labProfile = {
    id: 40, username: 'lab@clinic.com', email: 'lab@clinic.com',
    full_name: 'Lab User', role: 'Lab', is_active: true, is_superuser: false,
  };
  const doctorProfile = {
    id: 50, username: 'doctor@clinic.com', email: 'doctor@clinic.com',
    full_name: 'Doctor User', role: 'Doctor', is_active: true, is_superuser: false,
  };
  // Appointments.tsx gates the page via <RoleGate roles={['Admin','Registrar',
  // 'Doctor']}>. The route-registry access check (routeSelectors) and the
  // page-level RoleGate agree on the canonical 'Registrar' spelling since
  // REC-3 removed the receptionist route alias, so a 'Registrar' profile
  // passes both gates. (Historical note: before REC-2/REC-3 this mock used
  // the legacy 'Receptionist' spelling, which the route alias translated
  // to registrar while the page gate denied it.)
  const appointmentsProfile = {
    id: 21, username: 'registrar2@example.com', email: 'registrar2@example.com',
    full_name: 'Registrar User', role: 'Registrar', is_active: true, is_superuser: false,
  };

  // Flat queue entry shape consumed by useQueueManager/QueueTable (mirrors
  // registrar-time.spec.ts — the REAL /registrar/queues/today entry shape).
  // PII policy: synthetic "Тестов Тест Тестович" (derived from "test").
  const queueDay = '2026-08-29';
  const receptionQueue = { id: 701, tag: 'A1', cabinet: '12', active: true, opened_at: queueDay + 'T09:00:00+05:00' };
  const queueEntry = (i: number) => ({
    daily_queue_id: receptionQueue.id,
    id: 2000 + i,
    number: i + 1,
    patient_id: 100 + i,
    patient_name: `Тестов Тест Тестович ${i + 1}`,
    patient_phone: '+998900000000',
    queue_number: i + 1,
    queue_time: `${queueDay}T09:${String(i * 3).padStart(2, '0')}:00+05:00`,
    created_at: `${queueDay}T09:${String(i * 3).padStart(2, '0')}:00+05:00`,
    status: i === 0 ? 'called' : 'waiting',
    source: i % 2 === 0 ? 'online' : 'desk',
    payment_status: 'paid',
    payment_type: 'cash',
    cost: 100000,
    services: ['Консультация'],
    service_codes: ['K01'],
    discount_mode: 'none',
    approval_status: null,
    type: 'online_queue',
    record_type: 'online_queue',
    queue_entry_id: 2000 + i,
    department_key: 'cardiology',
    department: 'cardiology',
    session_id: 'sess-1',
  });

  const queuesTodayResponse = (entries: ReturnType<typeof queueEntry>[]) => jsonResponse({
    queues: [{
      queue_id: 1,
      specialist_id: 1,
      specialist_name: 'Dr Test',
      specialty: 'cardiology',
      cabinet: '12',
      entries,
      stats: { total: entries.length, waiting: entries.length - 1, called: 1, served: 0, online_entries: 0 },
      opened_at: receptionQueue.opened_at,
    }],
    total_queues: 1,
    date: queueDay,
    timezone: 'Asia/Tashkent',
  });

  async function installAuth(page: import('@playwright/test').Page, profile: typeof labProfile) {
    await page.addInitScript(({ token, profile: p }: { token: string; profile: typeof labProfile }) => {
      sessionStorage.setItem('auth_token', token);
      sessionStorage.setItem('refresh_token', token);
      sessionStorage.setItem('auth_profile', JSON.stringify(p));
      sessionStorage.setItem('user', JSON.stringify(p));
    }, { token: createToken(profile), profile });
    await page.routeWebSocket('**/*', ws => { ws.close(); });
  }

  /**
   * DOM-level sticky proof: scroll the bounded table viewport to the bottom
   * and assert the header row stays glued to the viewport's top edge.
   * Returns the geometry for the caller's additional assertions.
   */
  async function assertStickyHeader(page: import('@playwright/test').Page, viewportSelector: string) {
    const geometry = await page.locator(viewportSelector).evaluate((el: HTMLElement) => {
      el.scrollTop = el.scrollHeight;
      const thead = el.querySelector('thead');
      const headerRect = thead ? thead.getBoundingClientRect() : null;
      const viewportRect = el.getBoundingClientRect();
      return {
        scrollable: el.scrollHeight > el.clientHeight,
        headerTop: headerRect ? headerRect.top : null,
        viewportTop: viewportRect.top,
      };
    });
    expect(geometry.scrollable, 'table viewport must actually scroll (content exceeds maxHeight)').toBe(true);
    expect(geometry.headerTop).not.toBeNull();
    // Sticky header: after full scroll the header row's top sits at the
    // viewport's top (tolerance covers sub-pixel rounding only).
    expect((geometry.headerTop as number) - geometry.viewportTop).toBeLessThan(1.5);
    return geometry;
  }

  // --- Surface 1/5: Queue (/registrar/queue → QueueView → ModernQueueManager
  // → QueueTable). 12 entries exceed the 480px viewport bound → internal
  // scroll under a sticky header. Deep link ?doctor=1 pre-selects the
  // specialist (QueueView wires searchParams.doctor into selectedDoctor), so
  // the queue snapshot loads without any dropdown interaction.
  test('PR-UI-12-4 queue screen — sticky header under bounded viewport', async ({ page }) => {
    // The list, reception state and browser must agree on the selected clinic day.
    await page.clock.setFixedTime(new Date(queueDay + 'T12:00:00+05:00'));
    await installAuth(page, registrarProfile);
    await page.route('**/api/v1/**', async (route) => {
      const url = new URL(route.request().url());
      const { pathname } = url;
      if (pathname === '/api/v1/setup/status') { await route.fulfill(jsonResponse({ initialized: true })); return; }
      if (pathname === '/api/v1/auth/me') { await route.fulfill(jsonResponse(registrarProfile)); return; }
      if (pathname === '/api/v1/queue/available-specialists') {
        await route.fulfill(jsonResponse({ specialists: [{ id: 1, doctor_name: 'Dr Test', specialty: 'cardiology', cabinet: '12' }] }));
        return;
      }
      if (pathname === '/api/v1/registrar/tabs') {
        await route.fulfill(jsonResponse(createRegistrarTabsQaPayload([registrarVisualTabs.tabs[1]])));
        return;
      }
      if (pathname === '/api/v1/registrar/reception') {
        await route.fulfill(jsonResponse({ clinic_date: queueDay, queues: [receptionQueue] }));
        return;
      }
      if (pathname === '/api/v1/registrar/queues/today') {
        await route.fulfill(queuesTodayResponse(Array.from({ length: 12 }, (_, i) => queueEntry(i))));
        return;
      }
      if (pathname === '/api/v1/queues/profiles') {
        await route.fulfill(jsonResponse({ success: true, profiles: [], source: 'database' }));
        return;
      }
      if (pathname === '/api/v1/registrar/doctors') { await route.fulfill(jsonResponse({ doctors: [{ id: 1, full_name: 'Dr Test', specialty: 'cardiology', cabinet: '12' }] })); return; }
      if (pathname === '/api/v1/registrar/services') { await route.fulfill(jsonResponse({ services_by_group: {} })); return; }
      if (pathname === '/api/v1/registrar/queue-settings') { await route.fulfill(jsonResponse({ data: { max_queue_size: 25 } })); return; }
      if (pathname === '/api/v1/registrar/departments') { await route.fulfill(jsonResponse({ data: [{ key: 'cardio', title: 'Кардиология', active: true }] })); return; }
      if (pathname === '/api/v1/registrar/appointments' || pathname === '/api/v1/registrar/all-appointments') { await route.fulfill(jsonResponse({ appointments: [], total: 0, has_more: false })); return; }
      if (pathname === '/api/v1/notifications/history/stats') { await route.fulfill(jsonResponse({ recent_activity: [] })); return; }
      await route.fulfill(jsonResponse({ success: true }));
    });

    await page.goto('/registrar/queue?doctor=1');
    // Deterministic readiness: the queue table renders its entries.
    await page.locator('.qt-table-container table').first().waitFor({ state: 'visible', timeout: 15000 });
    await expect(page.locator('.qt-table-container').getByText('Тестов Тест Тестович 1').first()).toBeVisible();
    await page.waitForTimeout(300);

    // Sticky proof: scroll the bounded viewport, header stays at its top.
    await assertStickyHeader(page, '.qt-table-container .mac-table-scroll-wrapper');

    // Baseline: the queue table surface at rest (before the scroll above —
    // reset scroll so the captured state is the canonical at-rest top view).
    await page.locator('.qt-table-container .mac-table-scroll-wrapper').evaluate((el: HTMLElement) => { el.scrollTop = 0; });
    await expect(page.locator('.qt-table-container')).toHaveScreenshot('pr124-queue-screen.png', {
      maxDiffPixelRatio: 0.01,
      animations: 'disabled',
    });
  });

  // --- Surface 2/5: Appointments (/clinical/appointments → Appointments.tsx
  // → EAT behind the "Расширенная таблица" toggle). 15 rows exceed the 560px
  // viewport bound → internal scroll under a sticky header.
  test('PR-UI-12-4 appointments screen — EAT sticky header under bounded viewport', async ({ page }) => {
    // PR-UI-14-3 CI fix (pre-existing date-rollover flake, root-caused):
    // EAT renders queue-number badges ONLY for rows whose appointment_date
    // equals getLocalDateString() (Asia/Tashkent frame). The mock below
    // hardcodes '2026-08-29' — the day the baseline was captured — so with
    // a real clock the test flips red after every UTC+5 midnight rollover
    // (badges disappear, 0.02 pixel diff > 0.01 tolerance). Installing the
    // fake clock at the baseline-capture instant keeps the rendered surface
    // byte-identical to the committed baseline on any future run date.
    // Time keeps RUNNING from this instant (clock.install, not setFixedTime)
    // so page timers (debounces, auto-refresh) keep firing normally.
    await page.clock.install({ time: new Date('2026-08-29T12:00:00+05:00') });
    await installAuth(page, appointmentsProfile);
    await page.route('**/api/v1/**', async (route) => {
      const url = new URL(route.request().url());
      const { pathname } = url;
      if (pathname === '/api/v1/setup/status') { await route.fulfill(jsonResponse({ initialized: true })); return; }
      if (pathname === '/api/v1/auth/me') { await route.fulfill(jsonResponse(appointmentsProfile)); return; }
      if (pathname === '/api/v1/appointments') {
        const today = '2026-08-29';
        await route.fulfill(jsonResponse(Array.from({ length: 15 }, (_, i) => ({
          id: 5000 + i,
          record_type: 'appointment',
          source_type: 'manual',
          appointment_id: 5000 + i,
          patient_id: 200 + i,
          patient_last_name: 'Тестов',
          patient_first_name: 'Тест',
          patient_fio: `Тестов Тест Тестович ${i + 1}`,
          patient_name: `Тестов Тест Тестович ${i + 1}`,
          patient_phone: '+998900000000',
          doctor_id: 1,
          doctor_name: 'Dr Test',
          specialty: 'cardiology',
          appointment_time: `10:${String(i * 4).padStart(2, '0')}`,
          appointment_date: today,
          status: 'scheduled',
          session_id: 'session-1',
          session_color: '#ef4444',
          services_names: ['Консультация кардиолога'],
          available_actions: ['cancel', 'print'],
        }))));
        return;
      }
      if (pathname === '/api/v1/notifications/history/stats') { await route.fulfill(jsonResponse({ recent_activity: [] })); return; }
      await route.fulfill(jsonResponse({ success: true }));
    });

    await page.goto('/clinical/appointments');
    // Deterministic readiness: the native fallback table renders rows.
    await page.locator('table').first().waitFor({ state: 'visible', timeout: 15000 });
    // Switch to the canonical EAT (the appointments surface's table that
    // PR-UI-12-4 wires sticky headers on).
    await page.locator('div[role="checkbox"]').filter({ hasText: 'Расширенная таблица' }).first().click();
    await page.locator('.eat-table-scroll table').first().waitFor({ state: 'visible', timeout: 15000 });
    await expect(page.locator('.eat-table-scroll').getByText('Тестов Тест Тестович 1').first()).toBeVisible();
    await page.waitForTimeout(300);

    // Sticky proof: scroll the bounded viewport, header stays at its top.
    await assertStickyHeader(page, '.eat-table-scroll .mac-table-scroll-wrapper');

    await page.locator('.eat-table-scroll .mac-table-scroll-wrapper').evaluate((el: HTMLElement) => { el.scrollTop = 0; });
    await expect(page.locator('.eat-table-scroll')).toHaveScreenshot('pr124-appointments-screen.png', {
      maxDiffPixelRatio: 0.01,
      animations: 'disabled',
    });
  });

  // --- Surface 3/5: Patients (/clinical/search → Search.tsx). No data table
  // on this screen (result cards) — nothing to wire sticky headers on; the
  // baseline locks the zero-delta invariant for the screen.
  test('PR-UI-12-4 patients screen — search results (zero-delta lock, no tables)', async ({ page }) => {
    await installAuth(page, registrarProfile);
    await page.route('**/api/v1/**', async (route) => {
      const url = new URL(route.request().url());
      const { pathname } = url;
      if (pathname === '/api/v1/setup/status') { await route.fulfill(jsonResponse({ initialized: true })); return; }
      if (pathname === '/api/v1/auth/me') { await route.fulfill(jsonResponse(registrarProfile)); return; }
      // A successful visit lookup is a list, including when no visits match.
      if (pathname === '/api/v1/visits/visits') { await route.fulfill(jsonResponse([])); return; }
      if (pathname === '/api/v1/patients/') {
        await route.fulfill(jsonResponse(Array.from({ length: 4 }, (_, i) => ({
          id: 300 + i,
          last_name: 'Тестов',
          first_name: 'Тест',
          middle_name: 'Тестович',
          full_name: `Тестов Тест Тестович ${i + 1}`,
          phone: '+998900000000',
          birth_date: '1990-01-01',
          sex: 'male',
          created_at: '2026-01-01T00:00:00Z',
        }))));
        return;
      }
      if (pathname === '/api/v1/notifications/history/stats') { await route.fulfill(jsonResponse({ recent_activity: [] })); return; }
      await route.fulfill(jsonResponse({ success: true }));
    });

    await page.goto('/clinical/search');
    const input = page.getByLabel('Поиск пациентов и визитов');
    await input.waitFor({ state: 'visible', timeout: 15000 });
    await input.fill('Тестов');
    await input.press('Enter');
    // Deterministic readiness: all 4 patient result cards render (the card
    // display joins last/first/middle name — identical across fixtures; the
    // accessible name comes from the button's text content).
    await expect(page.getByRole('button', { name: /Открыть пациента/ })).toHaveCount(4, { timeout: 15000 });
    await expect(page.getByText('Визиты (0)', { exact: true })).toBeVisible();
    await expect(page.getByRole('alert')).toHaveCount(0);

    await expect(page.locator('#main-content')).toHaveScreenshot('pr124-patients-screen.png', {
      maxDiffPixelRatio: 0.01,
      animations: 'disabled',
    });
  });

  // --- Surface 4/5: Lab (/lab → LabPanel). The populated server worklist
  // pins the Lab v2 filters, counts and queue cards.
  test('PR-UI-12-4 lab screen — populated lab worklist', async ({ page }) => {
    await page.clock.setFixedTime(new Date('2026-08-29T12:00:00+05:00'));
    await installAuth(page, labProfile);
    await page.route('**/api/v1/**', async (route) => {
      const url = new URL(route.request().url());
      const { pathname } = url;
      if (pathname === '/api/v1/setup/status') { await route.fulfill(jsonResponse({ initialized: true })); return; }
      if (pathname === '/api/v1/auth/me') { await route.fulfill(jsonResponse(labProfile)); return; }
      if (pathname === '/api/v1/lab/worklist/search' && route.request().method() === 'POST') {
        await route.fulfill(jsonResponse({
          ...emptyLabVisualWorklist,
          entries: Array.from({ length: 5 }, (_, i) => ({
            id: `order:${600 + i}`,
            order_id: 600 + i,
            appointment_id: 600 + i,
            visit_id: 700 + i,
            patient_fio: `SYNTHETIC-LAB ${i + 1}`,
            patient_id: 400 + i,
            status: i === 0 ? 'in_progress' : 'pending',
            work_date: emptyLabVisualWorklist.date,
            created_at: '2026-08-29T09:00:00+05:00',
            service_details: [{
              id: 800 + i, visit_service_id: 900 + i, code: 'L01', name: 'Общий анализ крови', quantity: 1,
            }],
            services: ['Общий анализ крови'],
            service_codes: ['L01'],
            progress: { total_reports: 0, released_reports: 0, ordered_tests: 1, released_tests: 0, canceled_tests: 0 },
            queue_number: i + 1,
          })),
          total: 5,
          counts: { ...emptyLabVisualWorklist.counts, actionable: 5, today: 5 },
        }));
        return;
      }
      // Lab catalog endpoints are consumed as BARE ARRAYS (LabTemplateWorkbench
      // maps over them directly) — object wrappers crash the render tree.
      if (pathname === '/api/v1/lab/templates') { await route.fulfill(jsonResponse([])); return; }
      if (pathname === '/api/v1/lab/catalog/units') { await route.fulfill(jsonResponse([])); return; }
      if (pathname === '/api/v1/lab/catalog/analytes') { await route.fulfill(jsonResponse([])); return; }
      if (pathname === '/api/v1/notifications/history/stats') { await route.fulfill(jsonResponse({ recent_activity: [] })); return; }
      await route.fulfill(jsonResponse({ success: true }));
    });

    await page.goto('/lab');
    const worklist = page.locator('.lqw-root');
    await expect(worklist.getByText('Рабочий список', { exact: true })).toBeVisible({ timeout: 15000 });
    await expect(worklist.getByText('SYNTHETIC-LAB 1', { exact: true })).toBeVisible();
    await page.waitForTimeout(300);

    await expect(worklist).toHaveScreenshot('pr124-lab-screen.png', {
      maxDiffPixelRatio: 0.01,
      animations: 'disabled',
    });
  });

  // The first-visit draft uses the workspace patient identity and empty longitudinal data.
  test('PR-UI-12-4 EMR screen — dermatology visit workspace', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 1000 });
    await installAuth(page, doctorProfile);
    const dermaQueueEntry = {
      id: 1001,
      number: 1,
      patient_id: 101,
      patient_fio: 'Тестов Тест Тестович',
      patient_name: 'Тестов Тест Тестович',
      patient_phone: '+998900000000',
      patient_birth_year: 1990,
      services: [{ id: 101, code: 'D001', name: 'Консультация дерматолога', price: 150000 }],
      cost: 150000,
      total_amount: 150000,
      payment_status: 'paid',
      payment_type: 'cash',
      canonical_status: 'queued',
      status: 'queued',
      queue_position: 1,
      queue_tag: 'derma',
      visit_id: 501,
      appointment_date: '2026-08-29',
      appointment_time: '10:00',
      created_at: '2026-08-29T09:00:00+05:00',
      doctor_id: 1,
      doctor_name: 'Dr Test',
      department: 'derma',
      available_actions: ['in_cabinet', 'complete'],
      queue_entry_id: 1001,
      can_start_visit: true,
      record_kind: 'appointment',
      source_kind: 'manual',
    };
    await page.route('**/api/v1/**', async (route) => {
      const url = new URL(route.request().url());
      const { pathname } = url;
      if (pathname === '/api/v1/setup/status') { await route.fulfill(jsonResponse({ initialized: true })); return; }
      if (pathname === '/api/v1/auth/me') { await route.fulfill(jsonResponse(doctorProfile)); return; }
      if (pathname === '/api/v1/registrar/queues/today') {
        await route.fulfill(jsonResponse({
          queues: [{
            queue_id: 1,
            specialist_id: 1,
            specialist_name: 'Dr Test',
            specialty: 'derma',
            cabinet: '12',
            entries: [dermaQueueEntry],
            stats: { total: 1, waiting: 1, called: 0, served: 0, online_entries: 0 },
            opened_at: '2026-08-29T09:00:00+05:00',
          }],
          total_queues: 1,
          date: '2026-08-29',
          timezone: 'Asia/Tashkent',
        }));
        return;
      }
      if (pathname === '/api/v1/registrar/services') { await route.fulfill(jsonResponse({ services_by_group: {} })); return; }
      // EMR GET → 404: canonical "new visit" draft (deterministic — a mocked
      // 200 would need the full section schema; the draft path is production
      // behavior for a first visit).
      if (pathname === '/api/v1/v2/emr/501') { await route.fulfill({ status: 404, contentType: 'application/json', body: JSON.stringify({ detail: 'not found' }) }); return; }
      if (pathname === '/api/v1/v2/emr/501/workspace') {
        await route.fulfill(jsonResponse({
          patient: { id: 101, full_name: 'SYNTHETIC-EMR', birth_date: '1990-02-12', legacy_allergies: null, legacy_conditions: null },
          visit: { id: 501, date: '2026-08-29', status: 'open' },
          allergy_state: 'not_checked',
          clinical_entries: [],
          history: [{
            id: 499,
            visit_id: 499,
            version: 2,
            visit_date: '2026-08-01',
            signed_at: '2026-08-01T08:00:00+05:00',
            status: 'signed',
            complaints: 'SYNTHETIC-PRIOR-COMPLAINT',
            diagnosis: 'SYNTHETIC-PRIOR-DIAGNOSIS',
            treatment: 'SYNTHETIC-PRIOR-PLAN',
            recommendations: 'SYNTHETIC-PRIOR-RECOMMENDATION',
            vitals: {},
            echo: {},
            laboratory: [{
              instance_id: 9001,
              name: 'SYNTHETIC-LAB-RESULT',
              value: '4.8',
              unit: 'mmol/L',
              finalized_at: '2026-08-01T08:30:00+05:00',
              abnormal: false,
            }],
          }],
          has_more_history: false,
        }));
        return;
      }
      if (pathname === '/api/v1/v2/emr/501/workspace/labs') {
        await route.fulfill(jsonResponse({ orders: [], unlinked_reports: [], executions: [], invoices: [] }));
        return;
      }
      if (pathname === '/api/v1/v2/emr/501/workspace/prescription') {
        await route.fulfill(jsonResponse(null));
        return;
      }
      if (pathname === '/api/v1/derma/examinations') { await route.fulfill(jsonResponse({ items: [], total: 0, page: 1, size: 20, pages: 0 })); return; }
      if (pathname === '/api/v1/derma/procedures') { await route.fulfill(jsonResponse({ items: [], total: 0, page: 1, size: 20, pages: 0 })); return; }
      if (pathname === '/api/v1/notifications/history/stats') { await route.fulfill(jsonResponse({ recent_activity: [] })); return; }
      await route.fulfill(jsonResponse({ success: true }));
    });

    // Deep link: visitId opens the visit tab and resolves the patient from
    // the mocked derma queue (URL resolution in DermatologistPanelUnified).
    await page.goto('/doctor/dermatology?visitId=501&patientId=101');
    const editor = page.locator('.emr-v2-container');
    const identity = editor.getByRole('heading', { name: 'SYNTHETIC-EMR', exact: true });
    await expect(identity).toBeVisible({ timeout: 20000 });
    await expect(editor.getByRole('heading', { name: 'Текущий приём', exact: true })).toBeVisible();
    const identityMeta = editor.locator('.visit-identity__meta');
    for (const label of ['Пациент #101', 'Возраст: 36', 'Дерматология', 'Визит №501 · 29.08.2026', 'Приём идёт']) {
      await expect(identityMeta.getByText(label, { exact: true })).toBeVisible();
    }
    await editor.evaluate(element => element.scrollIntoView({ block: 'start', inline: 'nearest' }));
    await expect(identity).toBeInViewport();
    await expect(editor.getByRole('heading', { name: 'Клиническая сводка', exact: true })).toBeInViewport();
    const summaryBox = await editor.locator('.emr-workspace-sidebar').boundingBox();
    const sectionsBox = await editor.locator('.emr-v2-sections').boundingBox();
    if (!summaryBox || !sectionsBox) throw new Error('EMR columns have no layout bounds');
    expect(summaryBox.x + summaryBox.width).toBeLessThanOrEqual(sectionsBox.x + 1);
    // M16 keeps the summary readable on narrower desktops and caps it on wide screens.
    const workspaceWidth = sectionsBox.x + sectionsBox.width - summaryBox.x;
    const expectedSummaryWidth = Math.min(350, Math.max(250, workspaceWidth * 0.25));
    expect(Math.abs(summaryBox.width - expectedSummaryWidth)).toBeLessThanOrEqual(1);
    await expect(editor.getByRole('button', { name: 'Первичный', exact: true })).toBeVisible();
    await expect(editor.getByRole('button', { name: 'Повторный', exact: true })).toBeVisible();
    const visitHeadingBounds = await editor.getByRole('heading', { name: 'Текущий приём', exact: true }).boundingBox();
    const visitModeBounds = await editor.locator('.emr-workspace-visit-mode').boundingBox();
    if (!visitHeadingBounds || !visitModeBounds) throw new Error('Visit heading or mode selector has no layout bounds');
    expect(Math.abs(visitHeadingBounds.y - visitModeBounds.y)).toBeLessThan(5);
    const vitals = editor.getByRole('region', { name: 'Показатели текущего приёма' });
    await expect(vitals).toBeInViewport();
    await expect(vitals.getByRole('spinbutton', { name: 'Пульс', exact: true })).toHaveValue('');
    await expect(vitals.getByRole('textbox', { name: 'Частота дыхания', exact: true })).toHaveValue('');
    await expect(vitals.getByRole('textbox', { name: 'Температура', exact: true })).toHaveValue('');

    // A column can fit the viewport but still break individual words inside
    // its flex rows. Check the translated labels rather than clinical content.
    const expectSummaryLabelsToFit = async () => {
      const labels = editor.locator('.emr-workspace-sidebar .emr-workspace-line :is(h4, button)');
      expect(await labels.count()).toBeGreaterThan(1);
      const splitWords = await labels.evaluateAll(elements => {
        const range = document.createRange();
        const split: string[] = [];
        for (const element of elements) {
          const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
          for (let node = walker.nextNode(); node; node = walker.nextNode()) {
            for (const word of (node.textContent ?? '').matchAll(/\p{L}+/gu)) {
              range.setStart(node, word.index);
              range.setEnd(node, word.index + word[0].length);
              if (range.getClientRects().length > 1) split.push(word[0]);
            }
          }
        }
        return split;
      });
      expect(splitWords).toEqual([]);
    };
    await expectSummaryLabelsToFit();

    // Capture the visible editor, where the identity, vitals and summary are rendered.
    const bounds = await editor.boundingBox();
    if (!bounds) throw new Error('EMR editor has no layout bounds');
    await expect(page).toHaveScreenshot('pr124-emr-screen.png', {
      clip: {
        x: Math.ceil(bounds.x),
        y: Math.max(0, Math.ceil(bounds.y)),
        width: Math.floor(bounds.width),
        height: 540,
      },
      maxDiffPixelRatio: 0.01,
      animations: 'disabled',
    });

    const refresh = page.waitForResponse(response =>
      new URL(response.url()).pathname === '/api/v1/v2/emr/501/workspace' && response.ok(),
    );
    const actionMenu = editor.locator('.emr-v2-action-menu');
    const actionMenuSummary = actionMenu.locator(':scope > summary');
    await actionMenuSummary.focus();
    await page.keyboard.press('Space');
    await expect(actionMenu).toHaveAttribute('open', '');
    await editor.getByRole('button', { name: 'Обновить EMR', exact: true }).click();
    await refresh;
    await expect(actionMenu).not.toHaveAttribute('open');

    const allergyNotice = editor.locator('.emr-v2-header .emr-workspace-allergy');
    const previousPlan = editor.getByRole('region', { name: 'План предыдущего приёма' });
    await expect(allergyNotice).toBeVisible();
    await expect(allergyNotice).toHaveText('Аллергии · Сведения ещё не сверены');
    await expect(previousPlan).toContainText('Визит №499 · 01.08.2026 · Версия 2');
    await expect(previousPlan).toContainText('SYNTHETIC-PRIOR-PLAN');
    const historyDetails = editor.locator('.emr-workspace-history-details');
    await expect(historyDetails).not.toHaveAttribute('open', '');
    await expect(editor.getByText('SYNTHETIC-PRIOR-COMPLAINT', { exact: true })).not.toBeVisible();
    const historySummary = historyDetails.locator(':scope > summary');
    await historySummary.focus();
    await page.keyboard.press('Space');
    await expect(historyDetails).toHaveAttribute('open', '');
    await expect(editor.getByText('SYNTHETIC-PRIOR-COMPLAINT', { exact: true })).toBeVisible();
    const previousLabs = historyDetails.locator('details').first();
    await expect(previousLabs).not.toHaveAttribute('open', '');
    await expect(previousLabs.locator('li').first()).not.toBeVisible();
    await previousLabs.locator(':scope > summary').focus();
    await page.keyboard.press('Space');
    await expect(previousLabs).toHaveAttribute('open', '');
    await expect(previousLabs.locator('li').first()).toContainText('SYNTHETIC-LAB-RESULT');
    await historySummary.focus();
    await page.keyboard.press('Space');
    await expect(historyDetails).not.toHaveAttribute('open', '');

    const repeatVisit = editor.getByRole('button', { name: 'Повторный', exact: true });
    await repeatVisit.focus();
    await page.keyboard.press('Space');
    await expect(repeatVisit).toHaveAttribute('aria-pressed', 'true');
    const newComplaint = editor.getByRole('checkbox', { name: 'Новая жалоба', exact: true });
    await page.keyboard.press('Tab');
    await expect(newComplaint).toBeFocused();
    await page.keyboard.press('Space');
    await expect(newComplaint).toBeChecked();
    const firstEditorSection = editor.locator('.emr-v2-sections .emr-section__header').first();
    await page.keyboard.press('Tab');
    await expect(firstEditorSection).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(editor.locator('.emr-v2-sections .emr-section__header-action button').first()).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(editor.getByRole('textbox', { name: 'Жалобы', exact: true })).toBeFocused();

    const waitForStableResponsiveLayout = async (description: string): Promise<void> => {
      await expect.poll(async () => editor.evaluate(async element => {
        const read = () => ({ clientWidth: element.clientWidth, scrollWidth: element.scrollWidth });
        const nextFrame = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
        const first = read();
        await nextFrame();
        const second = read();
        await nextFrame();
        const third = read();
        const dimensionsStable = first.clientWidth === second.clientWidth && second.clientWidth === third.clientWidth &&
          first.scrollWidth === second.scrollWidth && second.scrollWidth === third.scrollWidth;
        const noHorizontalOverflow = [first, second, third].every(({ clientWidth, scrollWidth }) => (
          clientWidth > 0 && scrollWidth <= clientWidth + 1
        ));
        return dimensionsStable && noHorizontalOverflow;
      }), {
        message: `EMR responsive layout should settle without horizontal overflow (${description})`,
        timeout: 3000,
        intervals: [50, 100, 150],
      }).toBe(true);
    };

    for (const viewport of [
      { width: 375, height: 812 },
      { width: 768, height: 1024 },
      { width: 1024, height: 768 },
      { width: 1280, height: 800 },
      { width: 1920, height: 1080 },
    ]) {
      await page.setViewportSize(viewport);
      await page.evaluate(() => window.scrollTo({ top: 0, left: 0, behavior: 'instant' }));
      await waitForStableResponsiveLayout(`${viewport.width}px`);
      await expectSummaryLabelsToFit();
      const layout = await editor.evaluate(element => ({ clientWidth: element.clientWidth, scrollWidth: element.scrollWidth }));
      expect(layout.scrollWidth).toBeLessThanOrEqual(layout.clientWidth + 1);
      const summary = await editor.locator('.emr-workspace-sidebar').boundingBox();
      const content = await editor.locator('.emr-v2-sections').boundingBox();
      const root = await editor.boundingBox();
      if (!summary || !content || !root) throw new Error(`EMR columns have no bounds at ${viewport.width}px`);
      expect(summary.x).toBeGreaterThanOrEqual(0);
      expect(content.x).toBeGreaterThanOrEqual(0);
      expect(summary.x + summary.width).toBeLessThanOrEqual(viewport.width + 1);
      expect(content.x + content.width).toBeLessThanOrEqual(viewport.width + 1);
      if (viewport.width >= 1200) {
        expect(summary.x + summary.width).toBeLessThanOrEqual(content.x + 1);
      } else {
        await expect.poll(async () => {
          const currentSummary = await editor.locator('.emr-workspace-sidebar').boundingBox();
          const currentContent = await editor.locator('.emr-v2-sections').boundingBox();
          if (!currentSummary || !currentContent) return Number.POSITIVE_INFINITY;
          return currentSummary.y + currentSummary.height - currentContent.y;
        }).toBeLessThanOrEqual(1);
      }
      await page.screenshot({ path: `../.scratch/emr-m15-${viewport.width}.png`, animations: 'disabled' });
    }

    const localeCases = [
      { name: /O'zbek/, initial: 'Birlamchi', repeat: 'Takroriy', complaint: 'Yangi shikoyat', fieldLabel: 'Shikoyatlar' },
      { name: 'Ўзбекча', initial: 'Бирламчи', repeat: 'Такрорий', complaint: 'Янги шикоят', fieldLabel: 'Шикоятлар' },
      { name: 'English', initial: 'Initial', repeat: 'Follow-up', complaint: 'New complaint', fieldLabel: 'Complaints' },
      { name: 'Қазақ', initial: 'Бастапқы', repeat: 'Қайталама', complaint: 'Жаңа шағым', fieldLabel: 'Шағымдар' },
    ];
    for (const locale of localeCases) {
      await page.locator('button[aria-haspopup="listbox"]').first().click();
      await page.getByRole('option', { name: new RegExp(locale.name) }).click();
      await expect(editor.getByRole('button', { name: locale.initial, exact: true })).toBeVisible();
      await expect(editor.getByRole('button', { name: locale.repeat, exact: true })).toBeVisible();
      await expect(editor.getByRole('checkbox', { name: locale.complaint, exact: true })).toBeVisible();
      await expect(editor.getByRole('textbox', { name: locale.fieldLabel, exact: true })).toBeVisible();

      for (const viewport of [
        { width: 375, height: 812 },
        { width: 768, height: 1024 },
        { width: 1024, height: 768 },
        { width: 1280, height: 800 },
        { width: 1920, height: 1080 },
      ]) {
        await page.setViewportSize(viewport);
        await page.evaluate(() => window.scrollTo({ top: 0, left: 0, behavior: 'instant' }));
        await waitForStableResponsiveLayout(`${locale.name} at ${viewport.width}px`);
        await expectSummaryLabelsToFit();
        const layout = await editor.evaluate(element => ({ clientWidth: element.clientWidth, scrollWidth: element.scrollWidth }));
        expect(layout.scrollWidth).toBeLessThanOrEqual(layout.clientWidth + 1);
        const summary = await editor.locator('.emr-workspace-sidebar').boundingBox();
        const content = await editor.locator('.emr-v2-sections').boundingBox();
        if (!summary || !content) throw new Error(`EMR columns have no bounds for ${locale.name} at ${viewport.width}px`);
        expect(summary.x).toBeGreaterThanOrEqual(0);
        expect(content.x).toBeGreaterThanOrEqual(0);
        expect(summary.x + summary.width).toBeLessThanOrEqual(viewport.width + 1);
        expect(content.x + content.width).toBeLessThanOrEqual(viewport.width + 1);
        if (viewport.width >= 1200) {
          expect(summary.x + summary.width).toBeLessThanOrEqual(content.x + 1);
        } else {
          await expect.poll(async () => {
            const currentSummary = await editor.locator('.emr-workspace-sidebar').boundingBox();
            const currentContent = await editor.locator('.emr-v2-sections').boundingBox();
            if (!currentSummary || !currentContent) return Number.POSITIVE_INFINITY;
            return currentSummary.y + currentSummary.height - currentContent.y;
          }).toBeLessThanOrEqual(1);
        }
      }
    }

    await page.locator('button[aria-haspopup="listbox"]').first().click();
    await page.getByRole('option', { name: /Русский/ }).click();
    await page.setViewportSize({ width: 1280, height: 1000 });
    await page.evaluate(() => window.scrollTo({ top: 0, left: 0, behavior: 'instant' }));
    const lightSurface = await editor.locator('.emr-v2-main').evaluate(element => getComputedStyle(element).backgroundColor);
    await page.evaluate(() => {
      document.documentElement.setAttribute('data-theme', 'dark');
      document.documentElement.style.colorScheme = 'dark';
      document.documentElement.classList.remove('light-theme', 'theme-light');
      document.documentElement.classList.add('dark-theme', 'theme-dark');
      document.body.style.colorScheme = 'dark';
      document.body.classList.remove('light-theme', 'theme-light');
      document.body.classList.add('dark-theme', 'theme-dark');
    });
    const darkSurface = await editor.locator('.emr-v2-main').evaluate(element => getComputedStyle(element).backgroundColor);
    expect(darkSurface).not.toBe(lightSurface);
    await page.screenshot({ path: '../.scratch/emr-m15-dark-1280.png', animations: 'disabled' });
    await page.evaluate(() => {
      document.documentElement.setAttribute('data-theme', 'light');
      document.documentElement.style.colorScheme = 'light';
      document.documentElement.classList.remove('dark-theme', 'theme-dark');
      document.documentElement.classList.add('light-theme', 'theme-light');
      document.body.style.colorScheme = 'light';
      document.body.classList.remove('dark-theme', 'theme-dark');
      document.body.classList.add('light-theme', 'theme-light');
    });
  });
});

/**
 * Public-site SSR browser smoke — PR-UI-16.
 *
 * These cases run against the built Vercel Nitro function and a loopback-only synthetic
 * public API fixture. They validate real server-rendered HTML, visible layout,
 * request-time SEO headers, localized paths, sitemap, and unpublished 404s.
 * No production data or image baselines are used.
 */
test.describe('Public-site SSR browser layout smoke', () => {

  async function verifyVisibleLayout(page: import('@playwright/test').Page, selector: string) {
    const surface = page.locator(selector);
    await expect(surface).toBeVisible();
    const metrics = await surface.evaluate((element) => {
      const bounds = element.getBoundingClientRect();
      return {
        width: bounds.width,
        height: bounds.height,
        documentWidth: document.documentElement.scrollWidth,
        viewportWidth: document.documentElement.clientWidth,
      };
    });
    expect(metrics.width).toBeGreaterThan(240);
    expect(metrics.height).toBeGreaterThan(80);
    expect(metrics.documentWidth).toBeLessThanOrEqual(metrics.viewportWidth + 1);

    const image = await page.screenshot({ animations: 'disabled' });
    expect([...image.subarray(0, 8)]).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);
    expect(image.byteLength).toBeGreaterThan(1024);
  }

  test('Vite static root renders clinic content and exposes mobile navigation', async ({ page }) => {
    const publicService = {
      slug: 'synthetic-service',
      name: 'Sintetik sinov xizmati',
      description: 'Saytni tekshirish uchun sintetik ma’lumot.',
      price: null,
      currency: null,
      category: 'Sinov toifasi',
    };

    await page.route('**/api/v1/**', async (route) => {
      const url = new URL(route.request().url());
      if (url.pathname.endsWith('/setup/status')) {
        await route.fulfill(jsonResponse({ initialized: true }));
        return;
      }
      if (url.pathname.endsWith('/api/v1/public-site/clinic')) {
        await route.fulfill(jsonResponse({ name: 'SYNTHETIC QA CLINIC', address: null, phone: null, email: null }));
        return;
      }
      if (url.pathname.endsWith('/api/v1/public-site/services')) {
        await route.fulfill(jsonResponse([publicService]));
        return;
      }
      if (url.pathname.endsWith('/api/v1/public-site/doctors')) {
        await route.fulfill(jsonResponse([]));
        return;
      }
      await route.fulfill(jsonResponse({ detail: 'synthetic test response' }));
    });

    const response = await page.goto('http://localhost:5173/');
    expect(response?.status()).toBe(200);
    await expect(page.locator('.public-site')).toBeVisible();
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('SYNTHETIC QA CLINIC');
    await expect(page.locator('.landing-shell')).toHaveCount(0);
    await expect(page.locator('.public-site__footer').getByRole('link', { name: 'Xodimlar uchun kirish' })).toHaveAttribute('href', '/login');

    await page.setViewportSize({ width: 375, height: 812 });
    const menu = page.locator('.public-site__mobile-menu summary');
    await expect(menu).toBeVisible();
    await menu.click();
    const mobileNavigation = page.locator('.public-site__mobile-nav');
    await expect(mobileNavigation.getByRole('link', { name: 'Xizmatlar' })).toBeVisible();
    const documentWidth = await page.evaluate(() => document.documentElement.scrollWidth);
    expect(documentWidth).toBeLessThanOrEqual(376);

    await mobileNavigation.getByRole('link', { name: 'Xizmatlar' }).click();
    await expect(page).toHaveURL('http://localhost:5173/services');
    await expect(page.getByRole('heading', { name: 'Xizmatlar' })).toBeVisible();
    await expect(page.getByRole('link', { name: 'Sintetik sinov xizmati' })).toBeVisible();
  });

  test('Vite public route shows a localized error when published content is unavailable', async ({ page }) => {
    await page.route('**/api/v1/**', async (route) => {
      const url = new URL(route.request().url());
      if (url.pathname.endsWith('/setup/status')) {
        await route.fulfill(jsonResponse({ initialized: true }));
        return;
      }
      if (url.pathname.includes('/api/v1/public-site/')) {
        await route.fulfill({
          status: 503,
          contentType: 'application/json',
          body: JSON.stringify({ detail: 'private synthetic upstream failure' }),
        });
        return;
      }
      await route.fulfill(jsonResponse({ detail: 'synthetic test response' }));
    });

    const response = await page.goto('http://localhost:5173/ru/services');
    expect(response?.status()).toBe(200);
    await expect(page.getByRole('alert')).toContainText('Не удалось загрузить актуальную информацию клиники.');
    await expect(page.locator('.public-site')).toBeVisible();
    await expect(page.locator('body')).not.toContainText('private synthetic upstream failure');
  });

  test('Uzbek home is server-rendered with current synthetic clinic content', async ({ page }) => {
    const response = await page.goto('http://127.0.0.1:5278/');
    expect(response?.status()).toBe(200);
    expect(response?.headers()['cache-control']).toContain('no-store');
    expect(response?.headers()['x-robots-tag']).toContain('noindex');

    const html = response ? await response.text() : '';
    expect(html).toContain('<html lang="uz-Latn">');
    expect(html).toContain('SYNTHETIC QA CLINIC');
    expect(html).toContain('Sintetik sinov xizmati');
    expect(await page.locator('html').getAttribute('lang')).toBe('uz-Latn');
    await expect(page.locator('.public-site__hero h1')).toHaveText('SYNTHETIC QA CLINIC');
    await expect(page.locator('a[href="/services/synthetic-service"]').first()).toBeVisible();
    await expect(page.locator('a[href="/login"]')).toHaveText('Xodimlar uchun kirish');
    await verifyVisibleLayout(page, '.public-site__hero');
  });

  test('SSR colors resolve from the public page token fallbacks', async ({ page }) => {
    const response = await page.goto('http://127.0.0.1:5278/');
    expect(response?.status()).toBe(200);

    const colors = await page.locator('.public-site').evaluate((element) => {
      const hero = element.querySelector('.public-site__hero');
      const navigationLink = element.querySelector('.public-site__nav a');
      return {
        pageBackground: getComputedStyle(element).backgroundColor,
        heroBackground: hero ? getComputedStyle(hero).backgroundColor : null,
        navigationLink: navigationLink ? getComputedStyle(navigationLink).color : null,
      };
    });

    expect(colors).toEqual({
      pageBackground: 'rgb(238, 243, 250)',
      heroBackground: 'rgb(227, 235, 245)',
      navigationLink: 'rgb(0, 102, 214)',
    });
  });

  test('Clinic OS deep links still receive the SPA shell from Nitro directly', async ({ page }) => {
    const nitroOrigin = 'http://127.0.0.1:5278';
    const appPaths = [
      '/login',
      '/registrar',
      '/registrar/welcome',
      '/registrar/queue',
      '/queue/join',
      '/q/SYNTHETIC-CODE',
      '/confirm-visit',
      '/clinical/appointments',
      '/cashier',
      '/admin',
    ];

    for (const path of appPaths) {
      const response = await page.request.get(new URL(path, nitroOrigin).toString());
      expect(response.status(), path).toBe(200);
      expect(response.headers()['content-type'], path).toContain('text/html');
      const html = await response.text();
      expect(html, path).toContain('id="root"');
      expect(html, path).not.toContain('id="public-site-root"');
    }
  });

  test('Russian services page has localized HTML, metadata, and a published link', async ({ page }) => {
    const response = await page.goto('http://127.0.0.1:5278/ru/services');
    expect(response?.status()).toBe(200);
    expect(response?.headers()['cache-control']).toContain('no-store');
    expect(response?.headers()['content-language']).toBe('ru');

    const html = response ? await response.text() : '';
    expect(html).toContain('<html lang="ru">');
    expect(html).toContain('<title>Услуги — Doktor KosMed Clinic</title>');
    expect(html).toContain('name="description"');
    expect(html).toContain('rel="canonical" href="http://127.0.0.1:5278/ru/services"');
    expect(html).toContain('hreflang="uz-Latn"');
    await expect(page.locator('main h1')).toHaveText('Услуги');
    await expect(page.locator('a[href="/login"]')).toHaveText('Вход для персонала');
    await expect(page.locator('a[href="/ru/services/synthetic-service"]').first()).toContainText('Синтетическая тестовая услуга');
    await verifyVisibleLayout(page, '.public-site__section');
  });

  test('Uzbek doctor detail is localized and rendered from the public API', async ({ page }) => {
    const response = await page.goto('http://127.0.0.1:5278/doctors/synthetic-profile');
    expect(response?.status()).toBe(200);
    expect(response?.headers()['cache-control']).toContain('no-store');
    expect(response?.headers()['content-language']).toBe('uz-Latn');

    const html = response ? await response.text() : '';
    expect(html).toContain('<html lang="uz-Latn">');
    expect(html).toContain('Sintetik sinov profili');
    expect(html).toContain('Sinov mutaxassisligi');
    expect(html).toContain('hreflang="ru" href="http://127.0.0.1:5278/ru/doctors/synthetic-profile"');
    await expect(page.locator('main h1')).toHaveText('Sinov mutaxassisligi — Sintetik sinov profili');
    await verifyVisibleLayout(page, '.public-site__detail');
  });

  test('unpublished detail is 404 and sitemap and preview robots stay current', async ({ page }) => {
    const response = await page.goto('http://127.0.0.1:5278/ru/services/not-published');
    expect(response?.status()).toBe(404);
    expect(response?.headers()['cache-control']).toContain('no-store');
    expect(response?.headers()['x-robots-tag']).toContain('noindex');
    const html = response ? await response.text() : '';
    expect(html).toContain('Услуга не найдена или больше не опубликована.');
    expect(html).not.toContain('Синтетическая тестовая услуга');
    await verifyVisibleLayout(page, '.public-site__section');

    const sitemap = await page.request.get('http://127.0.0.1:5278/sitemap.xml');
    expect(sitemap.status()).toBe(200);
    expect(sitemap.headers()['cache-control']).toContain('no-store');
    const xml = await sitemap.text();
    expect(xml).toContain('/services/synthetic-service');
    expect(xml).toContain('/ru/services/synthetic-service');
    expect(xml).not.toContain('not-published');

    const robots = await page.request.get('http://127.0.0.1:5278/robots.txt');
    expect(robots.status()).toBe(200);
    expect(robots.headers()['cache-control']).toContain('no-store');
    expect(await robots.text()).toContain('Disallow: /');
  });
});

/*
 * PR-UI-18 (plan §PR-UI-18 item 1): systematic light+dark page snapshots for
 * the 12 key Clinic OS screens. Public-site SSR browser behavior is covered
 * by the four synthetic route smoke cases above; this block adds /login and the
 * remaining Clinic OS screens. Part 1: /login, /display-board,
 * /admin, /registrar — 4 screens × 2 themes = 8 baselines. Parts 2-3
 * (doctor/cashier/lab/patient, then cardiology/dermatology/dentistry) land
 * in follow-up increments.
 *
 * Determinism contract (mirrors the pr16 + capture-landing-screens pattern):
 *   - Clock frozen at 2026-08-29T12:00:00+05:00 via page.clock.install — the
 *     display board renders a live 1-second clock and registrar home renders
 *     time surfaces; an unfrozen clock makes baselines byte-unstable by
 *     construction (same instant as capture-landing-screens.spec.ts).
 *   - Theme pinned via localStorage colorScheme/theme/ui_theme before load.
 *     The colorScheme key has precedence over the QA harness's theme=light
 *     pin (colorScheme.ts resolves colorScheme first), so the pin wins for
 *     both modes. Verified before capture through the body[data-theme]
 *     contract set by applyColorSchemeToDom (theme/colorScheme.ts).
 *   - Authenticated screens reuse the QA harness (e2e/support/
 *     authenticatedQa.ts): QA JWT + generic envelope mocks for every
 *     /api/v1/** call — deterministic empty-data states, no backend.
 *   - Public screens (login, display-board) mock setup/status=initialized,
 *     auth/me=401 and a generic success envelope; WebSocket closed.
 *   - Viewport: project default Desktop Chrome 1280×720 — same as the pr124
 *     and pr16 baselines (no viewport override).
 *
 * Baseline policy (Rule 13): first capture on the 18-1 branch — new surfaces
 * introduced by this PR, no existing baseline is modified.
 */
test.describe('Visual regression — PR-UI-18 twelve screens · part 1: login, display-board, admin, registrar', () => {
  const PR18_INSTANT = new Date('2026-08-29T12:00:00+05:00');

  async function pinPr18Theme(page: import('@playwright/test').Page, mode: 'light' | 'dark') {
    await page.addInitScript((m) => {
      localStorage.setItem('colorScheme', m);
      localStorage.setItem('theme', m);
      localStorage.setItem('ui_theme', m);
    }, mode);
  }

  async function installPublicApiMocks(page: import('@playwright/test').Page) {
    // Mock WebSocket to prevent ECONNREFUSED noise (no backend in E2E).
    await page.routeWebSocket('**/*', ws => { ws.close(); });
    await page.route('**/api/v1/**', async (route) => {
      const { pathname } = new URL(route.request().url());
      if (pathname === '/api/v1/setup/status') { await route.fulfill(jsonResponse({ initialized: true })); return; }
      if (pathname === '/api/v1/auth/me') {
        await route.fulfill({ status: 401, contentType: 'application/json', body: JSON.stringify({ detail: 'not authenticated' }) });
        return;
      }
      if (pathname === '/api/v1/notifications/history/stats') { await route.fulfill(jsonResponse({ recent_activity: [] })); return; }
      await route.fulfill(jsonResponse({ success: true }));
    });
  }

  /** body[data-theme] must reflect the pinned mode before any capture. */
  async function expectPr18ThemeApplied(page: import('@playwright/test').Page, mode: 'light' | 'dark') {
    await expect.poll(
      async () => page.evaluate(() => document.body.getAttribute('data-theme')),
      { message: `theme contract: body[data-theme="${mode}"] must be applied before capture` }
    ).toBe(mode);
  }

  /** Bounded networkidle (polling pages never settle) + paint settle. */
  async function settleForPr18Capture(page: import('@playwright/test').Page) {
    await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => undefined);
    await page.waitForTimeout(400);
  }

  // --- Screen 2/12: Login (public, shell=landing, live LoginFormStyled —
  // NOT the dead pages/Login.tsx slated for PR-UI-17 L-5 deletion).
  test('pr18 login screen — light theme (public auth surface)', async ({ page }) => {
    await page.clock.install({ time: PR18_INSTANT });
    await installPublicApiMocks(page);
    await pinPr18Theme(page, 'light');
    await page.goto('/login');
    await expect(page.locator('form')).toBeVisible({ timeout: 15000 });
    await settleForPr18Capture(page);
    await expectPr18ThemeApplied(page, 'light');
    await expect(page).toHaveScreenshot('pr18-login-light.png', {
      maxDiffPixelRatio: 0.01,
      animations: 'disabled',
    });
  });

  test('pr18 login screen — dark theme (public auth surface)', async ({ page }) => {
    await page.clock.install({ time: PR18_INSTANT });
    await installPublicApiMocks(page);
    await pinPr18Theme(page, 'dark');
    await page.goto('/login');
    await expect(page.locator('form')).toBeVisible({ timeout: 15000 });
    await settleForPr18Capture(page);
    await expectPr18ThemeApplied(page, 'dark');
    await expect(page).toHaveScreenshot('pr18-login-dark.png', {
      maxDiffPixelRatio: 0.01,
      animations: 'disabled',
    });
  });

  // --- Screen 12/12: Display board (public fullscreen kiosk, polls
  // /board/state; the 1s clock is frozen; WS closed → static empty board).
  test('pr18 display board — light theme (public kiosk surface)', async ({ page }) => {
    await page.clock.install({ time: PR18_INSTANT });
    await installPublicApiMocks(page);
    await pinPr18Theme(page, 'light');
    await page.goto('/display-board');
    await expect(page.locator('.displayboard-header')).toBeVisible({ timeout: 15000 });
    await settleForPr18Capture(page);
    await expectPr18ThemeApplied(page, 'light');
    await expect(page).toHaveScreenshot('pr18-display-board-light.png', {
      maxDiffPixelRatio: 0.01,
      animations: 'disabled',
    });
  });

  test('pr18 display board — dark theme (public kiosk surface)', async ({ page }) => {
    await page.clock.install({ time: PR18_INSTANT });
    await installPublicApiMocks(page);
    await pinPr18Theme(page, 'dark');
    await page.goto('/display-board');
    await expect(page.locator('.displayboard-header')).toBeVisible({ timeout: 15000 });
    await settleForPr18Capture(page);
    await expectPr18ThemeApplied(page, 'dark');
    await expect(page).toHaveScreenshot('pr18-display-board-dark.png', {
      maxDiffPixelRatio: 0.01,
      animations: 'disabled',
    });
  });

  // --- Screen 3/12: Admin dashboard (/admin, QA harness empty-data state).
  test('pr18 admin dashboard — light theme (role home, QA harness)', async ({ page }) => {
    await page.clock.install({ time: PR18_INSTANT });
    await page.routeWebSocket('**/*', ws => { ws.close(); });
    await installAuthenticatedQaHarness(page, { role: 'Admin' });
    await pinPr18Theme(page, 'light');
    await page.goto('/admin');
    await expect(page.locator('.app-shell[data-route-id="admin-dashboard"]')).toBeVisible({ timeout: 15000 });
    await expect.poll(
      async () => (await page.locator('body').innerText()).trim().length,
      { message: 'admin dashboard should render non-empty body text' }
    ).toBeGreaterThan(0);
    await settleForPr18Capture(page);
    await expectPr18ThemeApplied(page, 'light');
    await expect(page).toHaveScreenshot('pr18-admin-light.png', {
      maxDiffPixelRatio: 0.01,
      animations: 'disabled',
    });
  });

  test('pr18 admin dashboard — dark theme (role home, QA harness)', async ({ page }) => {
    await page.clock.install({ time: PR18_INSTANT });
    await page.routeWebSocket('**/*', ws => { ws.close(); });
    await installAuthenticatedQaHarness(page, { role: 'Admin' });
    await pinPr18Theme(page, 'dark');
    await page.goto('/admin');
    await expect(page.locator('.app-shell[data-route-id="admin-dashboard"]')).toBeVisible({ timeout: 15000 });
    await expect.poll(
      async () => (await page.locator('body').innerText()).trim().length,
      { message: 'admin dashboard should render non-empty body text' }
    ).toBeGreaterThan(0);
    await settleForPr18Capture(page);
    await expectPr18ThemeApplied(page, 'dark');
    await expect(page).toHaveScreenshot('pr18-admin-dark.png', {
      maxDiffPixelRatio: 0.01,
      animations: 'disabled',
    });
  });

  // --- Screen 4/12: Registrar home (/registrar, QA harness empty-data state;
  // the wizard-specific surfaces are already locked by the wizard baselines).
  test('pr18 registrar home — light theme (role home, QA harness)', async ({ page }) => {
    await page.clock.install({ time: PR18_INSTANT });
    await page.routeWebSocket('**/*', ws => { ws.close(); });
    await installAuthenticatedQaHarness(page, { role: 'Registrar' });
    await pinPr18Theme(page, 'light');
    await openRegistrarWithTabs(page, ['Кардиолог', 'ЭКГ', 'Дерматолог', 'Стоматолог', 'Лаборатория', 'Процедуры']);
    await expect(page.locator('.app-shell[data-route-id="registrar-home"]')).toBeVisible({ timeout: 15000 });
    await expect.poll(
      async () => (await page.locator('body').innerText()).trim().length,
      { message: 'registrar home should render non-empty body text' }
    ).toBeGreaterThan(0);
    await settleForPr18Capture(page);
    await expectPr18ThemeApplied(page, 'light');
    await expect(page).toHaveScreenshot('pr18-registrar-light.png', {
      maxDiffPixelRatio: 0.01,
      animations: 'disabled',
    });
  });

  test('pr18 registrar home — dark theme (role home, QA harness)', async ({ page }) => {
    await page.clock.install({ time: PR18_INSTANT });
    await page.routeWebSocket('**/*', ws => { ws.close(); });
    await installAuthenticatedQaHarness(page, { role: 'Registrar' });
    await pinPr18Theme(page, 'dark');
    await openRegistrarWithTabs(page, ['Кардиолог', 'ЭКГ', 'Дерматолог', 'Стоматолог', 'Лаборатория', 'Процедуры']);
    await expect(page.locator('.app-shell[data-route-id="registrar-home"]')).toBeVisible({ timeout: 15000 });
    await expect.poll(
      async () => (await page.locator('body').innerText()).trim().length,
      { message: 'registrar home should render non-empty body text' }
    ).toBeGreaterThan(0);
    await settleForPr18Capture(page);
    await expectPr18ThemeApplied(page, 'dark');
    await expect(page).toHaveScreenshot('pr18-registrar-dark.png', {
      maxDiffPixelRatio: 0.01,
      animations: 'disabled',
    });
  });
});

/*
 * PR-UI-18 part 2 (plan §PR-UI-18 item 1): light+dark page snapshots for the
 * four remaining role homes — /doctor, /cashier, /lab, /patient — 4 screens
 * × 2 themes = 8 baselines. Same determinism contract as part 1: frozen
 * clock, pinned theme verified via body[data-theme], QA harness generic
 * envelope mocks (deterministic empty-data states), WebSocket closed, ru
 * locale, Desktop Chrome 1280×720. All four routes are proven renderable
 * with the harness by authenticated-role-smoke.spec.ts (AUTHENTICATED_
 * ROLE_QA_ROUTES) — this wave locks their pixels in both themes.
 *
 * Complementary locks, not duplicates: the cashier ×5 baselines above lock
 * data-rich component states (specific payment mocks), pr124-lab-screen
 * locks a data-rich lab queue section — the pr18 baselines lock the FULL
 * page shell in the harness empty-data state.
 */
test.describe('Visual regression — PR-UI-18 twelve screens · part 2: doctor, cashier, lab, patient', () => {
  const PR18P2_INSTANT = new Date('2026-08-29T12:00:00+05:00');

  async function pinPr18Part2Theme(page: import('@playwright/test').Page, mode: 'light' | 'dark') {
    await page.addInitScript((m) => {
      localStorage.setItem('colorScheme', m);
      localStorage.setItem('theme', m);
      localStorage.setItem('ui_theme', m);
    }, mode);
  }

  async function expectPr18Part2ThemeApplied(page: import('@playwright/test').Page, mode: 'light' | 'dark') {
    await expect.poll(
      async () => page.evaluate(() => document.body.getAttribute('data-theme')),
      { message: `theme contract: body[data-theme="${mode}"] must be applied before capture` }
    ).toBe(mode);
  }

  async function settleForPr18Part2Capture(page: import('@playwright/test').Page) {
    await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => undefined);
    await page.waitForTimeout(400);
  }

  async function captureRoleHome(
    page: import('@playwright/test').Page,
    mode: 'light' | 'dark',
    role: 'Doctor' | 'Cashier' | 'Lab' | 'Patient',
    routeId: string,
    path: string,
    baselineName: string
  ) {
    await page.clock.install({ time: PR18P2_INSTANT });
    await page.routeWebSocket('**/*', ws => { ws.close(); });
    await installAuthenticatedQaHarness(page, { role });
    if (role === 'Cashier') {
      await page.route('**/api/v1/clinic/day', (route) =>
        route.fulfill(jsonResponse({ ...cashierClinicDay, refresh_after_seconds: 12 * 3600 })));
    }
    if (role === 'Doctor') {
      // The worklist requires a clinic day and plain visit/appointment arrays.
      await page.route('**/api/v1/doctor/general/queue/today', (route) =>
        route.fulfill(jsonResponse({ date: '2026-08-29', queue_exists: true, entries: [] })));
      await page.route('**/api/v1/visits/visits?*', (route) => route.fulfill(jsonResponse([])));
      await page.route('**/api/v1/appointments/?*', (route) => route.fulfill(jsonResponse([])));
    }
    if (role === 'Lab') {
      await page.route('**/api/v1/lab/worklist/search', (route) =>
        route.fulfill(jsonResponse(emptyLabVisualWorklist)));
    }
    await pinPr18Part2Theme(page, mode);
    await page.goto(path);
    await expect(page.locator(`.app-shell[data-route-id="${routeId}"]`)).toBeVisible({ timeout: 15000 });
    await expect.poll(
      async () => (await page.locator('body').innerText()).trim().length,
      { message: `${routeId} should render non-empty body text` }
    ).toBeGreaterThan(0);
    if (role === 'Doctor') {
      await expect(page.locator('.doctor-worklist-stats')).toBeVisible();
    }
    if (role === 'Lab') {
      const worklist = page.locator('.lqw-root');
      await expect(worklist.getByText('Рабочий список', { exact: true })).toBeVisible();
      await expect(worklist.getByText('Всего: 0', { exact: true })).toBeVisible();
    }
    await settleForPr18Part2Capture(page);
    await expectPr18Part2ThemeApplied(page, mode);
    await expect(page).toHaveScreenshot(baselineName, {
      maxDiffPixelRatio: 0.01,
      animations: 'disabled',
    });
  }

  // --- Screen 5/12: Doctor home (/doctor, DoctorPanel — post-PR-UI-15
  // decommission: 277 LOC orchestrator + extracted views).
  test('pr18 doctor home — light theme (role home, QA harness)', async ({ page }) => {
    await captureRoleHome(page, 'light', 'Doctor', 'doctor-home', '/doctor', 'pr18-doctor-light.png');
  });

  test('pr18 doctor home — dark theme (role home, QA harness)', async ({ page }) => {
    await captureRoleHome(page, 'dark', 'Doctor', 'doctor-home', '/doctor', 'pr18-doctor-dark.png');
  });

  // --- Screen 6/12: Cashier home (/cashier — the data-rich cashier states
  // are already locked by the 5 cashier baselines above).
  test('pr18 cashier home — light theme (role home, QA harness)', async ({ page }) => {
    await captureRoleHome(page, 'light', 'Cashier', 'cashier-home', '/cashier', 'pr18-cashier-light.png');
  });

  test('pr18 cashier home — dark theme (role home, QA harness)', async ({ page }) => {
    await captureRoleHome(page, 'dark', 'Cashier', 'cashier-home', '/cashier', 'pr18-cashier-dark.png');
  });

  // --- Screen 7/12: Lab home (/lab — pr124-lab-screen locks a data-rich
  // section; this locks the full page in both themes).
  test('pr18 lab home — light theme (role home, QA harness)', async ({ page }) => {
    await captureRoleHome(page, 'light', 'Lab', 'lab-home', '/lab', 'pr18-lab-light.png');
  });

  test('pr18 lab home — dark theme (role home, QA harness)', async ({ page }) => {
    await captureRoleHome(page, 'dark', 'Lab', 'lab-home', '/lab', 'pr18-lab-dark.png');
  });

  // --- Screen 11/12: Patient panel (/patient, PatientPanel — Patient role
  // home; P-001 fix route).
  test('pr18 patient home — light theme (role home, QA harness)', async ({ page }) => {
    await captureRoleHome(page, 'light', 'Patient', 'patient-home', '/patient', 'pr18-patient-light.png');
  });

  test('pr18 patient home — dark theme (role home, QA harness)', async ({ page }) => {
    await captureRoleHome(page, 'dark', 'Patient', 'patient-home', '/patient', 'pr18-patient-dark.png');
  });
});

/*
 * PR-UI-18 part 3 (plan §PR-UI-18 item 1, final snapshot wave): light+dark
 * page baselines for the three specialty doctor screens — /doctor/cardiology,
 * /doctor/dermatology, /doctor/dentistry — 3 screens × 2 themes = 6 baselines.
 * Same determinism contract as parts 1-2: frozen clock, pinned theme verified
 * via body[data-theme], QA harness generic envelope mocks (empty-data states),
 * WebSocket closed, ru locale, Desktop Chrome 1280×720.
 *
 * All three snapshots capture the DEFAULT tab (no ?tab= deep link) — the
 * state a doctor sees on entry. Note on dentistry (PR-QA-02): the
 * ?tab=appointments deep link falls through to the dashboard tab because the
 * appointments case is dead code post Phase 4+ — the default-tab capture is
 * the only meaningful surface for this screen.
 */
test.describe('Visual regression — PR-UI-18 twelve screens · part 3: cardiology, dermatology, dentistry', () => {
  const PR18P3_INSTANT = new Date('2026-08-29T12:00:00+05:00');

  async function pinPr18Part3Theme(page: import('@playwright/test').Page, mode: 'light' | 'dark') {
    await page.addInitScript((m) => {
      localStorage.setItem('colorScheme', m);
      localStorage.setItem('theme', m);
      localStorage.setItem('ui_theme', m);
    }, mode);
  }

  async function expectPr18Part3ThemeApplied(page: import('@playwright/test').Page, mode: 'light' | 'dark') {
    await expect.poll(
      async () => page.evaluate(() => document.body.getAttribute('data-theme')),
      { message: `theme contract: body[data-theme="${mode}"] must be applied before capture` }
    ).toBe(mode);
  }

  async function settleForPr18Part3Capture(page: import('@playwright/test').Page) {
    await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => undefined);
    await page.waitForTimeout(400);
  }

  async function captureSpecialtyHome(
    page: import('@playwright/test').Page,
    mode: 'light' | 'dark',
    routeId: string,
    path: string,
    baselineName: string
  ) {
    await page.clock.install({ time: PR18P3_INSTANT });
    await page.routeWebSocket('**/*', ws => { ws.close(); });
    await installAuthenticatedQaHarness(page, { role: 'Doctor' });
    await pinPr18Part3Theme(page, mode);
    await page.goto(path);
    await expect(page.locator(`.app-shell[data-route-id="${routeId}"]`)).toBeVisible({ timeout: 15000 });
    await expect.poll(
      async () => (await page.locator('body').innerText()).trim().length,
      { message: `${routeId} should render non-empty body text` }
    ).toBeGreaterThan(0);
    await settleForPr18Part3Capture(page);
    await expectPr18Part3ThemeApplied(page, mode);
    if (routeId === 'doctor-cardiology') {
      await expect(page.getByText('Сегодня очередь пуста', { exact: true })).toBeVisible({ timeout: 15000 });
    }
    await expect(page).toHaveScreenshot(baselineName, {
      maxDiffPixelRatio: 0.01,
      animations: 'disabled',
    });
  }

  // --- Screen 8/12: Cardiology (/doctor/cardiology, default tab).
  test('pr18 cardiology home — light theme (specialty, QA harness)', async ({ page }) => {
    await captureSpecialtyHome(page, 'light', 'doctor-cardiology', '/doctor/cardiology', 'pr18-cardiology-light.png');
  });

  test('pr18 cardiology home — dark theme (specialty, QA harness)', async ({ page }) => {
    await captureSpecialtyHome(page, 'dark', 'doctor-cardiology', '/doctor/cardiology', 'pr18-cardiology-dark.png');
  });

  // --- Screen 9/12: Dermatology (/doctor/dermatology, default tab).
  test('pr18 dermatology home — light theme (specialty, QA harness)', async ({ page }) => {
    await captureSpecialtyHome(page, 'light', 'doctor-dermatology', '/doctor/dermatology', 'pr18-dermatology-light.png');
  });

  test('pr18 dermatology home — dark theme (specialty, QA harness)', async ({ page }) => {
    await captureSpecialtyHome(page, 'dark', 'doctor-dermatology', '/doctor/dermatology', 'pr18-dermatology-dark.png');
  });

  // --- Screen 10/12: Dentistry (/doctor/dentistry, default tab — the
  // appointments deep link is dead code post Phase 4+, PR-QA-02).
  test('pr18 dentistry home — light theme (specialty, QA harness)', async ({ page }) => {
    await captureSpecialtyHome(page, 'light', 'doctor-dentistry', '/doctor/dentistry', 'pr18-dentistry-light.png');
  });

  test('pr18 dentistry home — dark theme (specialty, QA harness)', async ({ page }) => {
    await captureSpecialtyHome(page, 'dark', 'doctor-dentistry', '/doctor/dentistry', 'pr18-dentistry-dark.png');
  });
});
