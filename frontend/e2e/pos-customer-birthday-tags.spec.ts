import { test, expect } from '@playwright/test';
import { E2E_BASE_URL as BASE } from './helpers/urls';
import { E2E_PASSWORD, getE2eToken, setLanguage } from './helpers/test-auth';

/**
 * The POS customer modals take a birthday (MM-DD) and tags, as the dashboard form does, through the
 * same customers API, so birthday and tag offers can be set up at the till. Editing loads the stored
 * values and sends only the fields the cashier changed.
 */
test('POS customer modals save and edit a birthday and tags', async ({ page }) => {
  test.setTimeout(60_000);
  await page.setViewportSize({ width: 1280, height: 800 });
  const attemptId = Date.now();
  const name = `Birthday Guest ${attemptId}`;
  const phone = `081${String(attemptId).slice(-7)}`;
  const auth = {
    Authorization: `Bearer ${getE2eToken('e2e-manager', 'manager@flo.local', 'manager')}`,
  };

  await page.goto(`${BASE}/auth/login`);
  await page.locator('#email').fill('manager@flo.local');
  await page.locator('#password').fill(E2E_PASSWORD);
  await page.locator('button[type="submit"]').click();
  await page.waitForURL('**/pos/**', { timeout: 20_000 });
  await setLanguage(page, 'en');
  await page.goto(`${BASE}/pos`);
  await expect(page.getByTestId('pos-product-grid')).toBeVisible();

  const search = page.getByTestId('pos-customer-search-input').first();
  await search.fill(phone);
  await expect(page.getByText('No matching results')).toBeVisible({ timeout: 5_000 });
  await page.getByRole('button').filter({ hasText: phone }).first().click();

  const addModal = page.locator('div.fixed.inset-0').filter({
    has: page.getByRole('heading', { name: 'Add Customer' }),
  });
  await expect(addModal).toBeVisible();
  await addModal.getByRole('textbox').first().fill(name);
  await addModal.getByLabel('Month', { exact: true }).selectOption('03');
  await addModal.getByLabel('Day', { exact: true }).selectOption('14');
  await addModal.getByLabel('Tags', { exact: true }).fill('VIP, regular');
  await page.screenshot({ path: test.info().outputPath('pos-add-customer-birthday-tags.png') });

  const created = page.waitForResponse(
    (response) =>
      response.request().method() === 'POST' &&
      new URL(response.url()).pathname === '/api/customers',
  );
  await addModal.getByRole('button', { name: 'Save', exact: true }).click();
  const createdResponse = await created;
  expect(createdResponse.status()).toBe(201);
  const customer = (await createdResponse.json()).customer as {
    id: string;
    birthday: string | null;
    tags: string[];
  };
  expect(customer.birthday).toBe('03-14');
  expect(customer.tags).toEqual(['VIP', 'regular']);
  await expect(addModal).not.toBeVisible();
  await expect(page.getByText(name, { exact: true }).first()).toBeVisible({ timeout: 10_000 });

  await page.getByTestId('pos-customer-select-btn').first().click();
  const editModal = page.locator('div.fixed.inset-0').filter({
    has: page.getByRole('heading', { name: 'Edit Customer' }),
  });
  await expect(editModal).toBeVisible();
  await expect(editModal.getByLabel('Month', { exact: true })).toHaveValue('03');
  await expect(editModal.getByLabel('Day', { exact: true })).toHaveValue('14');
  await expect(editModal.getByLabel('Tags', { exact: true })).toHaveValue('VIP, regular');
  await editModal.getByLabel('Tags', { exact: true }).fill('VIP, regular, birthday club');
  await page.screenshot({ path: test.info().outputPath('pos-edit-customer-tags.png') });

  const updated = page.waitForRequest(
    (request) =>
      request.method() === 'PUT' &&
      new URL(request.url()).pathname === `/api/customers/${customer.id}`,
  );
  await editModal.getByRole('button', { name: 'Save', exact: true }).click();
  const body = (await updated).postDataJSON() as Record<string, unknown>;
  expect(body.tags).toEqual(['VIP', 'regular', 'birthday club']);
  expect('birthday' in body, 'an unchanged birthday is not sent').toBe(false);
  await expect(editModal).not.toBeVisible();

  const stored = await page.request.get(`${BASE}/api/customers/${customer.id}`, { headers: auth });
  expect(stored.ok()).toBeTruthy();
  const storedCustomer = (await stored.json()).customer as { birthday: string; tags: string[] };
  expect(storedCustomer.birthday).toBe('03-14');
  expect(storedCustomer.tags).toEqual(['VIP', 'regular', 'birthday club']);
});
