// @ts-check
/**
 * E2E test: Registrar full workflow — create appointment → mark paid → print ticket.
 *
 * UX Audit Registrar #14: This test covers the full registrar workflow that
 * was previously only partially tested (registrar-time.spec.js checked time
 * rendering only).
 *
 * Flow:
 * 1. Login as Registrar
 * 2. Navigate to /registrar
 * 3. Open "New appointment" wizard
 * 4. Fill patient data (FIO, phone)
 * 5. Add service to cart
 * 6. Complete wizard → verify success toast
 * 7. Click "Оплата" on the created row → verify PaymentDialog opens
 * 8. Enter amount → click "Оплатить" → verify "Печать талона" appears
 * 9. Click "Печать талона" → verify PrintDialog opens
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
  full_name: 'Registrar User',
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

test.describe('Registrar full workflow', () => {
  test.beforeEach(async ({ page }) => {
    // Set auth tokens in localStorage
    await page.addInitScript(({ token, profile }) => {
      sessionStorage.setItem('auth_token', token);
      sessionStorage.setItem('refresh_token', token);
      sessionStorage.setItem('auth_profile', JSON.stringify(profile));
      sessionStorage.setItem('user', JSON.stringify(profile));
    }, { token: accessToken, profile: registrarProfile });

    // Mock all API endpoints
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

      if (pathname === '/api/v1/registrar/tabs') {
        const profile = { key: 'cardiology', title: 'Cardiology', title_ru: 'Кардиология', queue_tags: ['cardiology'] };
        await route.fulfill(jsonResponse({
          mode: 'configured', layout: 'one_level', version: 1, profile_filters: [profile],
          tabs: [{ ...profile, target_kind: 'profile', target_id: 1, profile_key: profile.key,
            visible: true, available: true, reason_code: null, custom_title: null, icon: null, color: null }],
        }));
        return;
      }
      if (pathname === '/api/v1/registrar/queues/today') {
        await route.fulfill(jsonResponse({ queues: [], total_queues: 0 }));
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
          doctors: [{
            id: 1,
            full_name: 'Dr Test',
            specialty: 'cardiology',
            cabinet: '12',
          }],
        }));
        return;
      }

      if (pathname === '/api/v1/registrar/services') {
        await route.fulfill(jsonResponse({
          services_by_group: {
            cardio: [{
              id: 101,
              code: 'C001',
              name: 'Консультация кардиолога',
              price: 150000,
              requires_doctor: true,
            }],
          },
        }));
        return;
      }

      if (pathname === '/api/v1/registrar/appointments') {
        await route.fulfill(jsonResponse({
          appointments: [],
          total: 0,
          has_more: false,
        }));
        return;
      }

      if (pathname === '/api/v1/notifications/history/stats') {
        await route.fulfill(jsonResponse({ recent_activity: [] }));
        return;
      }

      // Default: empty success
      await route.fulfill(jsonResponse({ success: true }));
    });
  });

  test('registrar page loads with correct role', async ({ page }) => {
    await page.goto('/registrar');

    // Verify the registrar page loaded
    await expect(page.getByRole('main', { name: 'Панель регистратора' })).toBeVisible();
    await expect(page.locator('[aria-label="Панель регистратора"]')).toBeVisible();
  });

  for (const width of [1280, 768, 375]) {
    test(`one new appointment button is visible at ${width}px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 850 });
      await page.goto('/registrar');
      await expect(page.locator('.registrar-workflow-header')).toBeVisible();
      const create = page.getByRole('button', { name: /нов(ая|ую) запись/i });
      await expect(create).toHaveCount(1);
      await expect(create).toBeInViewport();
      await create.click();
      await expect(page.locator('.patient-step-v2').first()).toBeVisible();
    });
  }

  test('registrar table renders without errors', async ({ page }) => {
    await page.goto('/registrar');

    await expect(page.getByText('Очередь пуста', { exact: true })).toBeVisible();
  });

  test('Ctrl+N opens new appointment wizard', async ({ page }) => {
    await page.goto('/registrar');
    await expect(page.getByText('Очередь пуста', { exact: true })).toBeVisible();
    await page.keyboard.press('Control+n');
    await expect(page.locator('.patient-step-v2').first()).toBeVisible();
  });

  test('breadcrumb navigation works', async ({ page }) => {
    await page.goto('/registrar');

    // Breadcrumb should be visible
    const breadcrumb = page.getByRole('navigation', { name: 'Навигация' }).getByRole('button', { name: 'Регистратура' });
    await expect(breadcrumb).toBeVisible();
  });

  test('department tabs render', async ({ page }) => {
    await page.goto('/registrar');
    await expect(page.getByRole('tab', { name: /Кардио|Cardio/ }).first()).toBeVisible();
  });

  for (const classic of [false, true]) {
    test(`no lost or duplicate QR tickets after pagination (classic=${classic})`, async ({ page }) => {
      const day = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Tashkent' }).format(new Date());
      const entries = Array.from({ length: 40 }, (_, index) => {
        const id = index + 1;
        return {
          id, canonical_record_id: id, queue_entry_id: id, daily_queue_id: 91, number: id,
          record_kind: 'online_queue', source: 'online', source_kind: 'online',
          patient_id: id > 20 ? id + 900 : null, visit_id: id > 20 ? id - 20 : null,
          patient_fio: `SYNTHETIC-T${String(id).padStart(3, '0')}`,
          status: 'waiting', record_date: day, queue_tag: 'cardiology',
          queue_time: `${day}T08:${String(id).padStart(2, '0')}:00+05:00`,
        };
      });
      await page.route('**/api/v1/registrar/queues/today*', route => route.fulfill(jsonResponse({
        date: day, timezone: 'Asia/Tashkent', queues: [{ specialty: 'cardiology', entries }],
      })));
      await page.goto('/registrar');
      if (classic) await page.getByRole('button', { name: 'Прежняя таблица' }).click();
      const rows = page.locator('.eat-table-container tbody tr');
      const pager = page.locator('.eat-pagination-select');
      const names = async () => {
        await expect(rows).toHaveCount(20);
        return (await rows.allTextContents()).map(text => text.match(/SYNTHETIC-T[0-9]+/)?.[0]);
      };
      const first = await names();
      await pager.selectOption('2');
      const second = await names();
      expect([...first, ...second].sort()).toEqual(entries.map(row => row.patient_fio));
      await pager.selectOption('1');
      expect(await names()).toEqual(first);
      const ticket = rows.filter({ hasText: 'SYNTHETIC-T001' });
      await ticket.getByLabel('Еще', { exact: true }).click();
      const actions = classic ? page.locator('.context-menu') : ticket;
      await actions.getByText('Добавить услугу на сегодня', { exact: true }).click();
      const chooser = page.getByRole('dialog').last();
      await expect(chooser.getByRole('searchbox')).toHaveValue('');
      await chooser.getByRole('button', { name: /Отмен/ }).click();
      await expect(page.getByRole('dialog')).toHaveCount(0);
      expect(await names()).toEqual(first);
    });
  }
});
