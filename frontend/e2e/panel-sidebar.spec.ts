import { expect, test } from '@playwright/test';
import { installAuthenticatedQaHarness } from './support/authenticatedQa';

test.use({ serviceWorkers: 'block' });

for (const width of [320, 375, 767]) {
  test.describe('Compact sidebar at ' + width, () => {
    test.use({ viewport: { width, height: 844 }, hasTouch: true });

    test('touch reaches the requested item, Escape returns focus and the workspace stays put', async ({ page }) => {
      await installAuthenticatedQaHarness(page, { role: 'Doctor' });
      await page.goto('/doctor');
      const trigger = page.getByRole('button', { name: 'Развернуть боковую панель' });
      const nav = page.locator('.mac-sidebar-nav');
      const workspace = page.locator('#main-content');
      await expect(trigger).toBeVisible();
      const first = nav.getByRole('button').first();
      await expect(first.locator('svg')).toHaveCSS('width', '20px');
      expect((await first.boundingBox())!.height).toBeGreaterThanOrEqual(44);
      const before = await workspace.boundingBox();
      await trigger.tap();
      const menu = page.getByRole('dialog', { name: 'Основная навигация' });
      await expect(menu).toBeVisible();
      await expect(menu.locator('[aria-current="page"]')).toBeFocused();
      expect(await workspace.boundingBox()).toEqual(before);
      await page.keyboard.press('Escape');
      await expect(menu).toBeHidden();
      await expect(trigger).toBeFocused();
      await trigger.tap();
      await menu.getByRole('button', { name: 'Пациенты', exact: true }).tap();
      await expect(page).toHaveURL(/\/doctor\?tab=patients$/);
      await expect(menu).toBeHidden();
      await expect(nav.getByRole('button', { name: 'Пациенты' })).toHaveAttribute('aria-current', 'page');
      await trigger.tap();
      await page.touchscreen.tap(width - 8, 210);
      await expect(menu).toBeHidden();
      await expect(trigger).toBeFocused();
    });
  });
}

test('admin nav scrolls independently and reopening the lower section keeps it visible', async ({ page }) => {
  await installAuthenticatedQaHarness(page, { role: 'Admin' });
  await page.setViewportSize({ width: 1280, height: 844 });
  await page.goto('/admin');
  const nav = page.locator('.mac-sidebar-nav');
  await expect(nav.getByRole('heading')).toHaveCount(6);
  const settings = nav.getByRole('button', { name: 'Настройки', exact: true });
  await settings.click();
  await expect(page).toHaveURL(/\/admin\/settings$/);
  await expect(page.locator('#main-content').getByRole('heading', { name: 'Настройки', exact: true }).first()).toBeInViewport();
  await expect(settings).toBeInViewport();
  expect(await page.locator('.app-shell-grid').evaluate(grid => grid.scrollTop)).toBe(0);
  await page.reload();
  await expect(settings).toBeInViewport();
  await page.locator('.mac-sidebar-header button').click();
  await expect(settings.locator('svg')).toHaveCSS('width', '20px');
  await expect(settings).toBeInViewport();
  await page.reload();
  await expect(page.locator('.mac-sidebar-header button')).toHaveAttribute('aria-expanded', 'false');
  await expect(settings).toBeInViewport();
});
