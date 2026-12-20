import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import {
  E2E_PASSWORD,
  getE2eToken,
  readOrdersLayout,
  setLanguage,
  setOrdersLayout,
  type E2EOrdersLayout,
} from './helpers/test-auth';
import { E2E_BASE_URL as BASE } from './helpers/urls';

/**
 * Card-payment offers on the POS against the real server. When a live offer is priced for a
 * payment method, the cashier picks the tender first: the open bill is repriced
 * (`PUT /api/bills/:id/payment-method`) before payment, and a prepaid order is priced for it once
 * created and confirmed at the new amount. With offers off, or no such offer live, checkout is
 * unchanged.
 */

test.describe.configure({ mode: 'serial' });

const ownerHeaders = { Authorization: `Bearer ${getE2eToken()}` };
const OFFER_NAME = `Card 10% off ${Date.now()}`;

type OffersSettings = {
  offers_enabled: boolean;
  offers_resolution: string;
  offers_allow_manual_discount: boolean;
  offers_remove_requires_pin: boolean;
};
type BillRow = { id: number; total: number; balance: number; payment_status: string };

let offersBefore: OffersSettings;
let cardBefore = 'false';
let slipBefore = 'false';
let ordersLayoutBefore: E2EOrdersLayout = 'split';
let offerId = '';

async function readSetting(request: APIRequestContext, key: string): Promise<string> {
  const res = await request.get(`${BASE}/api/settings/${key}`, { headers: ownerHeaders });
  return res.ok() ? ((await res.json())?.setting?.value ?? 'false') : 'false';
}

async function writeSetting(request: APIRequestContext, key: string, value: string) {
  const res = await request.put(`${BASE}/api/settings/${key}`, {
    headers: ownerHeaders,
    data: { value },
  });
  expect(res.ok(), `${key} is saved`).toBeTruthy();
}

async function setOffersEnabled(request: APIRequestContext, enabled: boolean) {
  const res = await request.put(`${BASE}/api/settings/offers`, {
    headers: ownerHeaders,
    data: { ...offersBefore, offers_enabled: enabled },
  });
  expect(res.ok()).toBeTruthy();
}

async function offerAction(request: APIRequestContext, action: 'pause' | 'resume' | 'archive') {
  const res = await request.post(`${BASE}/api/offers/${offerId}/${action}`, {
    headers: ownerHeaders,
  });
  expect(res.ok(), `offer ${action}`).toBeTruthy();
}

async function createOrder(
  request: APIRequestContext,
): Promise<{ id: number; order_number: string }> {
  const res = await request.post(`${BASE}/api/orders`, {
    headers: ownerHeaders,
    data: { type: 'takeaway', items: [{ product_id: 'e2e-product', quantity: 2 }] },
  });
  expect(res.status()).toBe(201);
  return (await res.json()).order;
}

async function billFor(request: APIRequestContext, orderId: number): Promise<BillRow> {
  const res = await request.get(`${BASE}/api/bills/order/${orderId}`, { headers: ownerHeaders });
  expect(res.ok()).toBeTruthy();
  const bill = (await res.json()).bill;
  return { ...bill, total: Number(bill.total), balance: Number(bill.balance) };
}

async function login(page: Page): Promise<void> {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`${BASE}/auth/login`);
  await page.locator('#email').fill('manager@flo.local');
  await page.locator('#password').fill(E2E_PASSWORD);
  await page.locator('button[type="submit"]').click();
  await page.waitForURL('**/pos/**', { timeout: 20_000 });
  await setLanguage(page, 'en');
}

async function openOrderCheckout(page: Page, orderNumber: string): Promise<void> {
  await page.goto(`${BASE}/orders`);
  const row = page
    .getByRole('button')
    .filter({ hasText: `#${orderNumber}` })
    .first();
  await expect(row).toBeVisible();
  await row.click();
  await page
    .getByRole('button', { name: /Checkout|Take Payment/ })
    .first()
    .click();
  await expect(page.getByRole('heading', { name: 'Payment' })).toBeVisible();
}

function tenderPut(page: Page) {
  return page.waitForResponse(
    (res) =>
      res.request().method() === 'PUT' &&
      /^\/api\/bills\/\d+\/payment-method$/.test(new URL(res.url()).pathname),
  );
}

function paymentsPost(page: Page) {
  return page.waitForResponse(
    (res) =>
      res.request().method() === 'POST' &&
      /^\/api\/bills\/\d+\/payments$/.test(new URL(res.url()).pathname),
  );
}

function shot(page: Page, name: string) {
  return page.screenshot({ path: test.info().outputPath(`${name}.png`), animations: 'disabled' });
}

test.beforeAll(async ({ request }) => {
  const settings = await request.get(`${BASE}/api/settings/offers`, { headers: ownerHeaders });
  offersBefore = (await settings.json()) as OffersSettings;
  cardBefore = await readSetting(request, 'card_payments_enabled');
  slipBefore = await readSetting(request, 'card_transaction_id_required');
  await writeSetting(request, 'card_payments_enabled', 'true');
  await writeSetting(request, 'card_transaction_id_required', 'false');
  await setOffersEnabled(request, true);
  const created = await request.post(`${BASE}/api/offers`, {
    headers: ownerHeaders,
    data: {
      definition: {
        id: 'new',
        name: OFFER_NAME,
        kind: 'item_discount',
        activation: 'auto',
        priority: 0,
        combinable: false,
        schedule: { windows: [] },
        channels: { includeOnlinePlatformOrders: false },
        paymentMethods: ['card'],
        limits: {},
        params: { mode: 'percent', value: 10, applyToAddons: false },
      },
    },
  });
  expect(created.status()).toBe(201);
  offerId = (await created.json()).offer.id;
});

test.afterAll(async ({ request }) => {
  if (offerId) await offerAction(request, 'archive');
  await request.put(`${BASE}/api/settings/offers`, { headers: ownerHeaders, data: offersBefore });
  await writeSetting(request, 'card_payments_enabled', cardBefore);
  await writeSetting(request, 'card_transaction_id_required', slipBefore);
});

test.beforeEach(async ({ page }) => {
  ordersLayoutBefore = await readOrdersLayout(page);
  await setOrdersLayout(page, 'split');
});

test.afterEach(async ({ page }) => {
  await setOrdersLayout(page, ordersLayoutBefore);
});

test('postpaid: the cashier picks Card first and pays the repriced bill by card', async ({
  page,
  request,
}) => {
  test.setTimeout(90_000);
  const order = await createOrder(request);
  const regular = await billFor(request, order.id).catch(() => null);
  await login(page);
  await openOrderCheckout(page, order.order_number);

  const picker = page.getByTestId('offer-tender-picker');
  await expect(picker).toBeVisible();
  await expect(picker).toContainText(`${OFFER_NAME}: pay by Card`);
  await shot(page, 'postpaid-1-picker');
  const before = regular ?? (await billFor(request, order.id));

  let put = tenderPut(page);
  await picker.getByRole('radio', { name: 'Card', exact: true }).click();
  expect((await put).status()).toBe(200);
  await expect(picker.getByRole('radio', { name: 'Card', exact: true })).toHaveAttribute(
    'aria-checked',
    'true',
  );
  const byCard = await billFor(request, order.id);
  expect(byCard.total, 'the bill is repriced for the card offer').toBeLessThan(before.total);
  await expect(
    page.getByTitle('Cash', { exact: true }),
    'only the chosen tender is offered',
  ).toHaveCount(0);
  const cardRow = page.getByTitle('Card', { exact: true }).locator('..');
  await expect
    .poll(async () => Number(await cardRow.getByRole('spinbutton').inputValue()))
    .toBe(byCard.balance);
  const paymentModal = page
    .locator('div.fixed.inset-0')
    .filter({ has: page.getByRole('heading', { name: 'Payment', exact: true }) });
  await expect(paymentModal.getByTestId('offers-discount-row')).toContainText(OFFER_NAME);
  await expect(page.getByRole('button', { name: 'Split payment equally' })).toHaveCount(0);
  await shot(page, 'postpaid-2-card-chosen');

  put = tenderPut(page);
  await picker.getByRole('radio', { name: 'Any method' }).click();
  expect((await put).status()).toBe(200);
  await expect(page.getByTitle('Cash', { exact: true })).toBeVisible();
  expect((await billFor(request, order.id)).total, 'any method restores the price').toBe(
    before.total,
  );

  put = tenderPut(page);
  await picker.getByRole('radio', { name: 'Card', exact: true }).click();
  expect((await put).status()).toBe(200);
  await expect(page.getByTitle('Cash', { exact: true })).toHaveCount(0);

  const paid = paymentsPost(page);
  await page.getByRole('button', { name: /^Pay / }).click();
  const paidResponse = await paid;
  expect(paidResponse.status()).toBe(200);
  expect(paidResponse.request().postDataJSON().payments).toEqual([
    { method: 'card', amount: byCard.total },
  ]);
  await shot(page, 'postpaid-3-paid');
  const settled = await billFor(request, order.id);
  expect(settled.payment_status).toBe('paid');
  expect(settled.total).toBe(byCard.total);
});

test('postpaid: a tender chosen on another till is named when the cashier pays otherwise', async ({
  page,
  request,
}) => {
  test.setTimeout(60_000);
  const order = await createOrder(request);
  await login(page);
  await openOrderCheckout(page, order.order_number);
  await expect(page.getByTestId('offer-tender-picker')).toBeVisible();

  const bill = await billFor(request, order.id);
  const elsewhere = await request.put(`${BASE}/api/bills/${bill.id}/payment-method`, {
    headers: ownerHeaders,
    data: { method: 'card' },
  });
  expect(elsewhere.ok()).toBeTruthy();

  await page.getByTitle('Cash', { exact: true }).click();
  const refused = paymentsPost(page);
  await page.getByRole('button', { name: /^Pay / }).click();
  const response = await refused;
  expect(response.status()).toBe(409);
  expect((await response.json()).code).toBe('offer_payment_method_mismatch');
  await expect(
    page
      .getByText(
        'This bill is priced for payment by Card. Take it by Card, or choose another method first.',
      )
      .first(),
  ).toBeVisible();
  const byCard = await billFor(request, order.id);
  expect(byCard.payment_status).toBe('unpaid');
  const picker = page.getByTestId('offer-tender-picker');
  await expect(
    picker.getByRole('radio', { name: 'Card', exact: true }),
    'the till shows the tender the bill is priced for',
  ).toHaveAttribute('aria-checked', 'true');
  await expect(page.getByTitle('Cash', { exact: true })).toHaveCount(0);
  await expect(
    page.getByTitle('Card', { exact: true }),
    'the card tender is open to take',
  ).toBeEnabled();
  const cardRow = page.getByTitle('Card', { exact: true }).locator('..');
  await expect
    .poll(async () => Number(await cardRow.getByRole('spinbutton').inputValue()))
    .toBe(byCard.balance);
  await shot(page, 'postpaid-4-mismatch-message');

  const paid = paymentsPost(page);
  await page.getByRole('button', { name: /^Pay / }).click();
  const paidResponse = await paid;
  expect(paidResponse.status()).toBe(200);
  expect(paidResponse.request().postDataJSON().payments).toEqual([
    { method: 'card', amount: byCard.total },
  ]);
  expect((await billFor(request, order.id)).payment_status).toBe('paid');
});

test('prepaid: Card is chosen before the order and the new amount is confirmed before payment', async ({
  page,
}) => {
  test.setTimeout(90_000);
  await login(page);
  await page.goto(`${BASE}/pos`);
  await page.getByRole('button', { name: 'Takeaway' }).click();
  await page.getByTestId('pos-product-card').filter({ hasText: 'E2E Coffee' }).first().click();
  await page.getByRole('button', { name: 'Place Order' }).click();
  const modal = page.getByTestId('prepaid-checkout-modal');
  await expect(modal.getByRole('button', { name: /^Confirm Payment/ })).toBeVisible();

  const picker = modal.getByTestId('offer-tender-picker');
  await expect(picker).toBeVisible();
  await picker.getByRole('radio', { name: 'Card', exact: true }).click();
  await expect(picker).toContainText('The amount due is confirmed after the order is placed.');
  await expect(modal.getByTitle('Cash', { exact: true })).toHaveCount(0);
  await shot(page, 'prepaid-1-card-chosen');

  const put = tenderPut(page);
  await modal.getByRole('button', { name: /^Confirm Payment/ }).click();
  expect((await put).status()).toBe(200);
  const confirm = page.getByTestId('offer-tender-confirm');
  await expect(confirm).toBeVisible();
  await expect(confirm).toContainText('Amount due by Card');
  await expect(confirm.getByTestId('offers-discount-row')).toContainText(OFFER_NAME);
  await shot(page, 'prepaid-2-confirm-amount');

  const paid = paymentsPost(page);
  await confirm.getByRole('button', { name: /^Take .* by Card$/ }).click();
  const paidResponse = await paid;
  expect(paidResponse.status()).toBe(200);
  const body = await paidResponse.json();
  expect(body.bill.payment_status).toBe('paid');
  const lines = paidResponse.request().postDataJSON().payments as {
    method: string;
    amount: number;
  }[];
  expect(lines).toEqual([{ method: 'card', amount: Number(body.bill.total) }]);
  expect(Number(body.bill.offer_discount_amount)).toBeGreaterThan(0);
  await expect(page.getByText(/Order #\S+ paid/).first()).toBeVisible();
  await shot(page, 'prepaid-3-paid');
});

test('checkout is unchanged with no card offer live or with offers off', async ({
  page,
  request,
}) => {
  test.setTimeout(90_000);
  const puts: string[] = [];
  page.on('request', (req) => {
    if (req.method() === 'PUT' && req.url().includes('/payment-method')) puts.push(req.url());
  });

  await offerAction(request, 'pause');
  try {
    const paused = await createOrder(request);
    await login(page);
    await openOrderCheckout(page, paused.order_number);
    await expect(page.getByTitle('Cash', { exact: true })).toBeVisible();
    await expect(page.getByTitle('Card', { exact: true })).toBeVisible();
    await expect(page.getByTestId('offer-tender-picker')).toHaveCount(0);
    await shot(page, 'unchanged-1-no-card-offer');

    await offerAction(request, 'resume');
    await setOffersEnabled(request, false);
    const off = await createOrder(request);
    await openOrderCheckout(page, off.order_number);
    await expect(page.getByTitle('Cash', { exact: true })).toBeVisible();
    await expect(page.getByTitle('Card', { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Split payment equally' })).toBeVisible();
    await expect(page.getByTestId('offer-tender-picker')).toHaveCount(0);
    await shot(page, 'unchanged-2-offers-off-postpaid');

    await page.goto(`${BASE}/pos`);
    await page.getByRole('button', { name: 'Takeaway' }).click();
    await page.getByTestId('pos-product-card').filter({ hasText: 'E2E Coffee' }).first().click();
    await page.getByRole('button', { name: 'Place Order' }).click();
    const modal = page.getByTestId('prepaid-checkout-modal');
    await expect(modal.getByRole('button', { name: /^Confirm Payment/ })).toBeVisible();
    await expect(modal.getByTitle('Cash', { exact: true })).toBeVisible();
    await expect(modal.getByTestId('offer-tender-picker')).toHaveCount(0);
    await shot(page, 'unchanged-3-offers-off-prepaid');
    expect(puts, 'no tender request is made').toEqual([]);
  } finally {
    await setOffersEnabled(request, true);
  }
});
