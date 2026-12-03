import { test, expect } from '@playwright/test';

test('navigates', async ({ page }) => {
  await page.goto('/');
  await expect(page).toHaveTitle('Test Home');
  await page.getByRole('link', { name: 'Page two' }).click();
  await expect(page.getByRole('heading')).toHaveText('Second page');
});

test('clicks', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'Increment' }).click();
  await page.getByRole('button', { name: 'Increment' }).click();
  await expect(page.locator('#count')).toHaveText('Count: 2');
});

test('fills a form', async ({ page }) => {
  await page.goto('/');
  await page.getByLabel('Name').fill('Ada');
  await page.getByLabel('Name').press('Enter');
  await expect(page.locator('#out')).toHaveText('Hi Ada');
});

test('takes a screenshot', async ({ page }, info) => {
  await page.goto('/');
  const png = await page.screenshot();
  expect(png.length).toBeGreaterThan(1000);
  await info.attach('shot', { body: png, contentType: 'image/png' });
});

test('reads console and evaluates', async ({ page }) => {
  const logs = [];
  page.on('console', (m) => logs.push(m.text()));
  await page.goto('/');
  await expect.poll(() => logs).toContain('api true');
  expect(await page.evaluate(() => 6 * 7)).toBe(42);
});
