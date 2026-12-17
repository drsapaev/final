import { expect, test } from '@playwright/test';
import type { Page, Route } from '@playwright/test';

const LAB_PROFILE = {
  id: 7,
  username: 'lab_staff',
  full_name: 'Lab Staff',
  role: 'Lab',
  roles: ['Lab'],
};

const FAKE_TOKEN = [
  'eyJhbGciOiJIUzI1NiJ9',
  'eyJzdWIiOiI3Iiwicm9sZSI6IkxhYiIsImV4cCI6OTk5OTk5OTk5OX0',
  'qa',
].join('.');

const ENTRIES = [
  {
    id: 'order:101',
    appointment_id: 501,
    order_id: 101,
    visit_id: 701,
    patient_id: 1001,
    patient_fio: 'SYNTHETIC Patient One',
    patient_birth_year: 1990,
    specimen_barcodes: ['SP-SYNTHETIC-101'],
    work_date: '2026-12-13',
    due_at: '2026-12-13T06:00:00+05:00',
    priority: 'urgent',
    status: 'awaiting_specimen',
    progress: { ordered_tests: 3, released_tests: 1, canceled_tests: 0 },
    service_details: [{ name: 'SYNTHETIC Complete blood count', code: 'CBC' }],
    report_instance_id: null,
  },
  {
    id: 'order:102',
    appointment_id: 502,
    order_id: 102,
    visit_id: 702,
    patient_id: 1002,
    patient_fio: 'SYNTHETIC Patient Two',
    patient_birth_year: 1982,
    specimen_barcodes: ['SP-SYNTHETIC-102'],
    work_date: '2026-12-13',
    priority: 'routine',
    status: 'in_review',
    progress: { ordered_tests: 2, released_tests: 2, canceled_tests: 0 },
    service_details: [{ name: 'SYNTHETIC Glucose', code: 'GLU' }],
    report_instance_id: null,
  },
  {
    id: 'order:103',
    appointment_id: 503,
    order_id: 103,
    visit_id: 703,
    patient_id: 1003,
    patient_fio: 'SYNTHETIC Patient Three',
    patient_birth_year: 1977,
    specimen_barcodes: ['SP-SYNTHETIC-103'],
    work_date: '2026-12-13',
    priority: 'routine',
    status: 'ready',
    progress: { ordered_tests: 1, released_tests: 1, canceled_tests: 0 },
    service_details: [{ name: 'SYNTHETIC Creatinine', code: 'CREA' }],
    report_instance_id: null,
  },
];

const DENSITY_ENTRIES = Array.from({ length: 12 }, (_, index) => {
  const orderId = 110 + index;
  return {
    ...ENTRIES[index % ENTRIES.length],
    id: `order:${orderId}`,
    appointment_id: 510 + index,
    order_id: orderId,
    visit_id: 710 + index,
    patient_id: 1010 + index,
    patient_fio: `SYNTHETIC DENSITY Patient ${index + 1}`,
    specimen_barcodes: [`SP-SYNTHETIC-${orderId}`],
  };
});

function json(route: Route, payload: unknown) {
  return route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify(payload),
  });
}

function worklist(entries: Array<(typeof ENTRIES)[number]>) {
  return {
    entries,
    total: entries.length,
    counts: { actionable: entries.length, today: 2, overdue: 1, awaiting_specimen: 1, in_review: 1, ready: 1 },
    next_cursor: null,
    date: '2026-12-13',
    timezone: 'Asia/Tashkent',
  };
}

async function revealApplicationError(page: Page) {
  const unexpectedError = page.getByRole('heading', { name: 'Что-то пошло не так' });
  if (await unexpectedError.isVisible()) {
    await page.locator('details summary').click();
    throw new Error(await page.locator('details pre').innerText());
  }
}

async function installLabSession(page: Page) {
  await page.addInitScript(({ token, profile }) => {
    window.sessionStorage.setItem('auth_token', token);
    window.sessionStorage.setItem('refresh_token', token);
    window.sessionStorage.setItem('auth_profile', JSON.stringify(profile));
    window.sessionStorage.setItem('user', JSON.stringify(profile));
  }, { token: FAKE_TOKEN, profile: LAB_PROFILE });

  await page.route('**/api/v1/**', (route) => {
    if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204 });
    return json(route, {});
  });
  await page.route('**/api/v1/setup/status**', (route) => json(route, { initialized: true }));
  await page.route('**/api/v1/lab/templates**', (route) => json(route, []));
  await page.route('**/api/v1/lab/catalog/**', (route) => json(route, []));
  await page.route('**/api/v1/lab/report-instances?**', (route) => json(route, []));
  await page.route('**/api/v1/lab/template-resolutions/resolve', (route) => {
    const body = route.request().postDataJSON() as { patient_id?: number; visit_id?: number };
    return json(route, {
      patient_id: body.patient_id,
      visit_id: body.visit_id,
      resolution_mode: 'no_match',
      service_codes: [],
      service_names: [],
      matched_service_codes: [],
      allowed_templates: [],
    });
  });
  await page.route('**/api/v1/lab/orders/*/specimens', (route) => json(route, { items: [], data_status: 'known' }));
  await page.route('**/api/v1/lab/visits/*/tests**', (route) => json(route, []));
  await page.route('**/api/v1/lab/worklist/search', (route) => {
    const body = route.request().postDataJSON() as { barcode?: string; q?: string; view?: string };
    if (body.q?.toLowerCase().includes('density')) return json(route, worklist(DENSITY_ENTRIES));
    if (body.barcode === 'MULTI') return json(route, worklist(ENTRIES.slice(0, 2)));
    if (body.barcode) return json(route, worklist([ENTRIES[0]]));
    if (body.q?.toLowerCase().includes('missing')) return json(route, worklist([]));
    if (body.view === 'overdue') return json(route, worklist([ENTRIES[0]]));
    return json(route, worklist(ENTRIES));
  });
}

test.describe('Lab Panel v2 worklist UX', () => {
  test.beforeEach(async ({ page }) => {
    await installLabSession(page);
    await page.goto('/lab');
    const unexpectedError = page.getByRole('heading', { name: 'Что-то пошло не так' });
    await Promise.race([
      page.locator('#lab-panel-tabpanel-queue .lab-worklist-filters').waitFor(),
      unexpectedError.waitFor({ state: 'visible' }),
    ]);
    await revealApplicationError(page);
  });

  test('shows a full-width worklist with responsive orders and counted quick views', async ({ page }) => {
    const queue = page.locator('#lab-panel-tabpanel-queue');
    await expect(queue.locator('.lqw-worklist-row')).toHaveCount(3);
    const patientIdDisclosure = queue.locator('.lqw-worklist-patient-id').first();
    await expect(patientIdDisclosure.locator('summary')).toBeVisible();
    await patientIdDisclosure.locator('summary').click();
    await expect(patientIdDisclosure).toContainText('1001');
    await patientIdDisclosure.locator('summary').click();
    await expect(page.getByRole('button', { name: /Требуют действий/ })).toContainText('3');
    await expect(page.getByRole('button', { name: /Просрочено/ })).toContainText('1');
    await page.setViewportSize({ width: 1280, height: 800 });
    const workspaceWidth = await page.locator('.lab-workspace:not([hidden])').evaluate((element) => element.getBoundingClientRect().width);
    const listWidth = await queue.locator('.lqw-virtualized-list-worklist').evaluate((element) => element.getBoundingClientRect().width);
    expect(listWidth).toBeGreaterThanOrEqual(workspaceWidth * 0.9);

    const columns = queue.locator('.lqw-worklist-column-head');
    const order = queue.getByRole('button', { name: /SYNTHETIC Patient One/ });
    for (const width of [375, 767, 768, 1280, 1366, 1920]) {
      await page.setViewportSize({ width, height: 900 });
      if (width < 768) {
        await expect(columns).toBeHidden();
        await expect(order.getByText(ENTRIES[0].patient_fio, { exact: true })).toBeVisible();
        await expect(order.getByText(ENTRIES[0].service_details[0].name, { exact: true })).toBeVisible();
        await expect(order.getByText('Ожидается проба')).toBeVisible();
        await expect(order.getByText('Открыть заказ')).toBeVisible();
      } else {
        await expect(columns.getByText('Пациент / заказ')).toBeVisible();
        await expect(columns.getByText('Исследования', { exact: true })).toBeVisible();
      }
      const scrollWidth = await page.evaluate(() => document.documentElement.scrollWidth);
      expect(scrollWidth).toBeLessThanOrEqual(width);
    }
  });

  for (const [width, height, minimum] of [
    [1280, 800, 8], [1366, 768, 9], [1920, 1080, 12],
    [768, 1024, 4], [375, 812, 2], [375, 667, 1],
  ] as const) {
    test(`shows at least ${minimum} complete orders at ${width}×${height}`, async ({ page }) => {
      await page.setViewportSize({ width, height });
      await page.getByRole('searchbox').fill('SYNTHETIC DENSITY');
      await expect(page.locator('.lqw-card-header .lqw-meta-row')).toContainText('Всего: 12');
      await page.evaluate(() => document.fonts.ready);
      const cards = page.locator('.lqw-virtualized-list-worklist .lqw-worklist-card');
      await expect.poll(() => cards.evaluateAll((items) => {
        const bounds = items[0]?.closest('.lqw-virtualized-list-worklist')?.getBoundingClientRect();
        if (!bounds) return 0;
        return items.filter((item) => {
          const rect = item.getBoundingClientRect();
          return rect.height > 0 && rect.top >= Math.max(bounds.top, 0)
            && rect.bottom <= Math.min(bounds.bottom, window.innerHeight);
        }).length;
      })).toBeGreaterThanOrEqual(minimum);
    });
  }

  test('updates server views and explains a no-match search', async ({ page }) => {
    await page.getByRole('button', { name: /Просрочено/ }).click();
    await expect(page.locator('.lqw-worklist-row')).toHaveCount(1);

    const search = page.getByRole('searchbox');
    await search.fill('SYNTHETIC MISSING');
    await expect(page.getByText('По этому запросу заказов не найдено.')).toBeVisible();
    await expect(page.locator('.lqw-worklist-row')).toHaveCount(0);
  });

  test('requires explicit confirmation after one barcode match and offers no auto-open on multiple matches', async ({ page }) => {
    await page.getByRole('button', { name: 'Сканировать' }).click();
    const barcode = page.getByRole('textbox', { name: 'Штрихкод пробы', exact: true });
    await expect(barcode).toBeFocused();
    await barcode.fill('SP-SYNTHETIC-101');
    await barcode.press('Enter');

    const match = page.getByRole('status').filter({ hasText: 'Найден один подходящий заказ' });
    await expect(match).toBeVisible();
    await expect(match.getByRole('button', { name: 'Открыть заказ' })).toBeVisible();
    await expect(page.locator('#lab-panel-tabpanel-reports')).toBeHidden();

    await match.getByRole('button', { name: 'Открыть заказ' }).click();
    const orderHeading = page.getByRole('heading', { name: 'SYNTHETIC Patient One' });
    const unexpectedError = page.getByRole('heading', { name: 'Что-то пошло не так' });
    await Promise.race([orderHeading.waitFor(), unexpectedError.waitFor({ state: 'visible' })]);
    await revealApplicationError(page);
    await expect(orderHeading).toBeVisible();
    if (await page.getByRole('button', { name: 'К рабочему списку' }).isVisible()) {
      await page.getByRole('button', { name: 'К рабочему списку' }).click();
    } else {
      await page.getByRole('tab', { name: /Рабочий список/ }).click();
    }
    await expect(page.locator('#lab-panel-tabpanel-reports')).toBeHidden();

    await page.getByRole('button', { name: /очистить поиск/i }).click();
    await page.getByRole('button', { name: 'Сканировать' }).click();
    const multiBarcode = page.getByRole('textbox', { name: 'Штрихкод пробы', exact: true });
    await multiBarcode.fill('MULTI');
    await multiBarcode.press('Enter');

    const multiple = page.getByRole('status').filter({ hasText: 'Найдено несколько совпадений' });
    await expect(multiple).toBeVisible();
    await expect(multiple.getByRole('button', { name: 'Открыть заказ' })).toHaveCount(0);
    await expect(page.locator('#lab-panel-tabpanel-reports')).toBeHidden();
    await expect(page.locator('.lqw-worklist-row')).toHaveCount(2);
  });

  test('keeps the selected order beside the list on desktop and returns to the list on phone', async ({ page }) => {
    for (const width of [1280, 1366, 1920, 768, 375]) {
      await page.setViewportSize({ width, height: 900 });
      const queueTab = page.getByRole('tab', { name: /Рабочий список/ });
      if (await queueTab.isVisible()) await queueTab.click();
      await page.locator('#lab-panel-tabpanel-queue .lqw-worklist-row').first().click();

      const queuePanel = page.locator('#lab-panel-tabpanel-queue');
      const reportPanel = page.locator('#lab-panel-tabpanel-reports');
      const unexpectedError = page.getByRole('heading', { name: 'Что-то пошло не так' });
      await Promise.race([reportPanel.waitFor({ state: 'visible' }), unexpectedError.waitFor({ state: 'visible' })]);
      await revealApplicationError(page);
      await expect(reportPanel).toBeVisible();
      if (width >= 1280) {
        await expect(queuePanel).toBeVisible();
        const dimensions = await page.locator('.lab-workspace').evaluate((node) => {
          const workspace = node.getBoundingClientRect();
          const queue = node.querySelector('.lab-workspace-queue')!.getBoundingClientRect();
          const report = node.querySelector('.lab-workspace-report')!.getBoundingClientRect();
          return { workspaceWidth: workspace.width, queueWidth: queue.width, reportWidth: report.width };
        });
        expect(dimensions.queueWidth).toBeLessThan(dimensions.reportWidth);
        expect(dimensions.queueWidth).toBeLessThan(dimensions.workspaceWidth / 2);
      } else {
        await expect(queuePanel).toBeHidden();
        await expect(page.getByRole('button', { name: 'К рабочему списку' })).toBeVisible();
      }
      const scrollWidth = await page.evaluate(() => document.documentElement.scrollWidth);
      expect(scrollWidth).toBeLessThanOrEqual(width);
    }
  });
});
