import { expect, test, type Page } from '@playwright/test';
import { installAuthenticatedQaHarness } from './support/authenticatedQa';

const visitUrl = '/doctor/dentistry?patientId=98771&visitId=94101&tab=visit';
const original = 'SYNTHETIC-ORIGINAL';
const edited = 'SYNTHETIC-EDIT';

async function openVisit(page: Page) {
  await page.routeWebSocket('**/*', socket => socket.close());
  await installAuthenticatedQaHarness(page, { role: 'Doctor' });
  const posts: unknown[] = [];
  let reads = 0;
  const row = {
    id: 9900, patient_id: 98771, visit_id: 94101, status: 'draft',
    is_draft: true, row_version: 1, data: { anamnesis_morbi: original },
  };
  await page.route('**/api/v1/v2/emr/94101', async route => {
    if (route.request().method() === 'POST') {
      const payload = route.request().postDataJSON();
      posts.push(payload);
      row.data = payload.data;
      row.row_version++;
    } else {
      reads++;
    }
    await route.fulfill({ json: row });
  });
  await page.route('**/api/v1/v2/emr/patient/*', route => route.fulfill({ json: { summaries: [] } }));
  await page.route('**/api/v1/auth/csrf-token*', route => route.fulfill({ json: { csrf_token: 'SYNTHETIC-CSRF' } }));
  await page.goto(visitUrl, { waitUntil: 'domcontentloaded' });
  const field = page.getByRole('textbox', { name: 'Жалобы и анамнез пациента' });
  await expect(field).toHaveValue(original);
  const sidebar = page.locator('.mac-sidebar-nav');
  return {
    field, posts, readCount: () => reads,
    patients: sidebar.getByRole('button', { name: 'Пациенты', exact: true }),
    visit: sidebar.getByRole('button', { name: 'Приём', exact: true }),
    dialog: page.getByRole('dialog').filter({ hasText: 'Несохранённые изменения' }),
    search: page.getByRole('searchbox', { name: 'Поиск пациента' }),
  };
}

test.describe('Dental draft ownership and sidebar navigation', () => {
  test.use({ viewport: { width: 1440, height: 1000 }, serviceWorkers: 'block' });

  test('choosing another patient retires the old visit link across tabs', async ({ page }) => {
    const { field, posts, patients, visit, search, readCount } = await openVisit(page);
    await page.route('**/api/v1/patients/**', route => route.fulfill({ json: [{
      id: 98772, first_name: 'Bravo', last_name: 'SYNTHETIC', full_name: 'SYNTHETIC Bravo',
      created_at: '2026-01-01T10:10:00Z',
    }] }));
    await patients.click();
    await search.fill('Bravo');
    const before = readCount();
    await page.getByRole('button', { name: /SYNTHETIC Bravo/ }).click();
    await expect(page).not.toHaveURL(/98771|94101/);
    await visit.click();
    await expect(page).toHaveURL(/\/doctor\/dentistry\?tab=visit$/);
    await expect(page.getByText(/Для протокола визита нужен канонический visit_id/)).toBeVisible();
    await expect(field).toHaveCount(0);
    await page.locator('.mac-sidebar-nav').getByRole('button', { name: 'Фотоархив' }).click();
    await expect(page).toHaveURL(/tab=photos/);
    await expect(page.getByRole('heading', { name: /Bravo/ })).toBeVisible();
    expect(readCount()).toBe(before);
    expect(posts).toHaveLength(0);
  });

  test('Back and Forward cannot carry a linked visit over a different manual selection', async ({ page }) => {
    const { field, posts, patients, visit, search } = await openVisit(page);
    await page.route('**/api/v1/patients/**', route => route.fulfill({ json: [{
      id: 98772, first_name: 'Bravo', last_name: 'SYNTHETIC', full_name: 'SYNTHETIC Bravo',
      created_at: '2026-01-01T10:10:00Z',
    }] }));
    await patients.click();
    await search.fill('Bravo');
    await page.getByRole('button', { name: /SYNTHETIC Bravo/ }).click();
    await expect(page).not.toHaveURL(/98771|94101/);
    await visit.click();
    await expect(page).toHaveURL(/\/doctor\/dentistry\?tab=visit$/);
    await expect(page.getByText(/Для протокола визита нужен канонический visit_id/)).toBeVisible();
    await expect(field).toHaveCount(0);

    await page.evaluate(() => history.back());
    await expect(search).toBeVisible();
    await page.evaluate(() => history.back());
    await expect(field).toHaveValue(original);
    await page.evaluate(() => history.forward());
    await expect(search).toBeVisible();
    await page.evaluate(() => history.forward());
    await expect(page).toHaveURL(/\/doctor\/dentistry\?tab=visit$/);
    await expect(page.getByRole('heading', { name: 'Протоколы визитов' })).toBeVisible();
    await expect(field).toHaveCount(0);
    expect(posts).toHaveLength(0);
  });

  test('closing the compact menu cannot clear the dental selection or fire a panel shortcut', async ({ page }) => {
    await page.setViewportSize({ width: 375, height: 844 });
    const { field, posts } = await openVisit(page);
    const opener = page.getByRole('button', { name: 'Развернуть боковую панель' });
    await opener.click();
    const menu = page.getByRole('dialog', { name: 'Основная навигация' });
    await expect(menu).toBeVisible();
    await page.keyboard.press('Control+3');
    await expect(menu).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(opener).toBeFocused();
    await expect(field).toHaveValue(original);
    await expect(page).toHaveURL(/visitId=94101&tab=visit/);
    expect(posts).toHaveLength(0);
  });

  test('sidebar Stay preserves a draft and Save commits once before leaving', async ({ page }) => {
    const { field, posts, patients, visit, search, dialog } = await openVisit(page);
    await field.fill(edited);
    await visit.click();
    await expect(dialog).toHaveCount(0);
    await patients.click();
    await dialog.getByRole('button', { name: 'Отмена' }).click();
    await expect(field).toHaveValue(edited);
    await expect(page).toHaveURL(/tab=visit/);
    expect(posts).toHaveLength(0);
    await patients.click();
    await dialog.getByRole('button', { name: 'Сохранить и перейти' }).click();
    await expect(search).toBeVisible();
    expect(posts).toEqual([expect.objectContaining({
      row_version: 1, is_draft: true, data: expect.objectContaining({ anamnesis_morbi: edited }),
    })]);
    await visit.click();
    await expect(field).toHaveValue(edited);
  });

  test('the visit queue button saves once and clears the previous patient link', async ({ page }) => {
    const { field, posts, dialog } = await openVisit(page);
    await field.fill(edited);
    await page.locator('.dentist-panel').getByRole('button', { name: 'Очередь', exact: true }).click();
    await expect(page).toHaveURL(/\/doctor\/dentistry\?tab=queue$/);
    await expect(field).toHaveCount(0);
    await expect(dialog).toHaveCount(0);
    expect(posts).toEqual([expect.objectContaining({
      is_draft: true, data: expect.objectContaining({ anamnesis_morbi: edited }),
    })]);
  });

  test('Ctrl+3 after Discard adds one tab transition with no duplicate visit on Back', async ({ page }) => {
    const { field, posts, visit, search, dialog } = await openVisit(page);
    await page.locator('.mac-sidebar-nav').getByRole('button', { name: 'Фотоархив' }).click();
    await expect(page).toHaveURL(/tab=photos/);
    await visit.click();
    await expect(field).toHaveValue(original);
    await field.fill(edited);
    await field.blur();
    await page.keyboard.press('Control+3');
    await dialog.getByRole('button', { name: 'Выйти без сохранения' }).click();
    await expect(search).toBeVisible();

    await page.evaluate(() => window.history.back());
    await expect(page).toHaveURL(/tab=visit/);
    await expect(field).toHaveValue(original);
    await page.evaluate(() => window.history.back());
    await expect(page).toHaveURL(/tab=photos/);
    await expect(field).toHaveCount(0);
    expect(posts).toHaveLength(0);
  });

  test('Escape and Discard clear the selected visit even after returning from Patients', async ({ page }) => {
    const { field, posts, patients, search, dialog } = await openVisit(page);
    await field.fill(edited);
    await field.blur();
    await page.keyboard.press('Escape');
    await dialog.getByRole('button', { name: 'Выйти без сохранения' }).click();
    const empty = page.getByRole('heading', { name: 'Протоколы визитов' });
    await expect(empty).toBeVisible();
    await expect(page).toHaveURL(/\/doctor\/dentistry\?tab=visit$/);
    await patients.click();
    await expect(search).toBeVisible();
    await page.evaluate(() => window.history.back());
    await expect(page).toHaveURL(/\/doctor\/dentistry\?tab=visit$/);
    await expect(empty).toBeVisible();
    await expect(field).toHaveCount(0);
    expect(posts).toHaveLength(0);
  });

  test('browser Back waits for explicit Discard and returns to the preceding tab', async ({ page }) => {
    const { field, posts, patients, visit, search, dialog } = await openVisit(page);
    await patients.click();
    await expect(search).toBeVisible();
    await visit.click();
    await expect(field).toHaveValue(original);
    await field.fill(edited);
    await page.evaluate(() => window.history.back());
    await expect(dialog).toBeVisible();
    await expect(field).toHaveValue(edited);
    await expect(page).toHaveURL(/tab=visit/);
    await dialog.getByRole('button', { name: 'Выйти без сохранения' }).click();
    await expect(search).toBeVisible();
    await visit.click();
    await expect(field).toHaveValue(original);
    expect(posts).toHaveLength(0);
  });
});
