import { test, expect, type Page, type Route } from '@playwright/test';
import { E2E_PASSWORD, setLanguage } from './helpers/test-auth';
import { E2E_BASE_URL as BASE } from './helpers/urls';

/**
 * Happy hour on the POS: the grid badge, the discounted cart line, the cart's Offers row, and the
 * prepaid re-confirm when the server's offers changed. With offers off nothing shows. The offers
 * routes are mocked to the API contract so the spec does not depend on server pricing.
 */

const PRODUCT_PRICE = 60;
const TAX_RATE = 0.07;
const paymentsPath = /^\/api\/bills\/[^/]+\/payments$/;

const happyHour = {
  id: 'happy-hour',
  revision: 1,
  name: 'Happy hour',
  kind: 'item_discount',
  activation: 'auto',
  priority: 0,
  combinable: false,
  schedule: { windows: [] },
  channels: { includeOnlinePlatformOrders: false },
  limits: {},
  params: { mode: 'percent', value: 20, applyToAddons: false },
};

function activeOffers(enabled: boolean) {
  return {
    enabled,
    server_now: new Date().toISOString(),
    timezone: 'UTC',
    resolution: 'best_for_customer',
    definitions: enabled ? [happyHour] : [],
  };
}

const round2 = (value: number) => Math.round(value * 100) / 100;

/** A quote for the posted cart with every line `percent` off, in the contract's shape. */
function quoteFor(body: { items?: { quantity?: number }[] }, percent: number) {
  const lines = (body.items ?? []).map((item, index) => {
    const gross = PRODUCT_PRICE * Number(item.quantity ?? 1);
    const offerDiscount = round2((gross * percent) / 100);
    return {
      index,
      gross,
      offer_discount: offerDiscount,
      net: round2(gross - offerDiscount),
      offers: [{ offer_id: happyHour.id, name: happyHour.name, amount: offerDiscount }],
    };
  });
  const subtotal = round2(lines.reduce((sum, line) => sum + line.net, 0));
  const offerDiscount = round2(lines.reduce((sum, line) => sum + line.offer_discount, 0));
  const tax = round2(subtotal * TAX_RATE);
  const total = round2(subtotal + tax);
  return {
    lines,
    applied: offerDiscount
      ? [
          {
            offer_id: happyHour.id,
            name: happyHour.name,
            kind: 'item_discount',
            amount: offerDiscount,
          },
        ]
      : [],
    suggestions: [],
    rejected_coupons: [],
    subtotal,
    offer_discount: offerDiscount,
    charges: [],
    tax,
    total,
    order_total_before_manual_minor: Math.round(total * 100),
    server_now: new Date().toISOString(),
  };
}

async function mockOffers(page: Page, enabled: boolean): Promise<{ quotes: number }> {
  const calls = { quotes: 0 };
  await page.route('**/api/offers/active', (route) =>
    route.fulfill({ json: activeOffers(enabled) }),
  );
  await page.route('**/api/offers/quote', (route) => {
    calls.quotes += 1;
    return route.fulfill({ json: quoteFor(route.request().postDataJSON() ?? {}, 20) });
  });
  return calls;
}

async function openPos(page: Page): Promise<void> {
  await page.goto(`${BASE}/auth/login`);
  await page.locator('#email').fill('manager@flo.local');
  await page.locator('#password').fill(E2E_PASSWORD);
  await page.locator('button[type="submit"]').click();
  await page.waitForURL('**/pos/**', { timeout: 20000 });
  await setLanguage(page, 'en');
  await page.getByRole('button', { name: 'Takeaway' }).click();
}

async function payExactCash(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'Cash', exact: true }).click();
  await page.getByRole('button', { name: 'Exact due' }).click();
}

test('happy hour shows on the grid, the cart line and the Offers row', async ({ page }) => {
  await mockOffers(page, true);
  await openPos(page);

  const card = page.getByTestId('pos-product-card').first();
  await expect(card.getByTestId('pos-product-offer-badge')).toContainText('−20%', {
    timeout: 10000,
  });
  await expect(card.getByTestId('pos-product-offer-price')).toContainText('48');

  await card.click();
  const line = page.getByTestId('cart-item').first();
  await expect(line.getByTestId('cart-item-offer')).toContainText('Happy hour');
  await expect(line.getByTestId('cart-item-offer-price')).toContainText('48');

  const offersRow = page.getByTestId('cart-offers');
  await expect(offersRow).toBeVisible();
  await expect(offersRow.getByTestId('cart-offers-total')).toContainText('12');
  await expect(offersRow.getByTestId('cart-offers-estimate')).toHaveCount(0);
});

test('prepaid checkout shows the new total and asks again when offers changed', async ({
  page,
}) => {
  await mockOffers(page, true);
  const counts = { payments: 0 };
  page.on('request', (request) => {
    if (request.method() === 'POST' && paymentsPath.test(new URL(request.url()).pathname)) {
      counts.payments += 1;
    }
  });
  const orderBodies: Record<string, unknown>[] = [];
  // The server now applies only 10%: it refuses the order and returns its own quote.
  await page.route('**/api/orders', (route: Route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    const body = route.request().postDataJSON() ?? {};
    orderBodies.push(body);
    return route.fulfill({
      status: 409,
      json: { error: 'Offers changed', code: 'offers_changed', quote: quoteFor(body, 10) },
    });
  });
  await openPos(page);

  await page.getByTestId('pos-product-card').first().click();
  await expect(page.getByTestId('cart-offers-total')).toContainText('12');
  await page.getByRole('button', { name: 'Place Order' }).click();
  const checkout = page.getByTestId('prepaid-checkout-modal');
  await expect(checkout).toBeVisible();
  await expect(checkout.getByTestId('offers-discount-row')).toContainText('12');
  await expect(checkout.getByTestId('offers-you-saved')).toBeVisible();

  await payExactCash(page);
  const firstOrder = page.waitForResponse(
    (r) => r.request().method() === 'POST' && new URL(r.url()).pathname === '/api/orders',
  );
  await checkout.getByRole('button', { name: /Confirm Payment/ }).click();
  expect((await firstOrder).status()).toBe(409);
  expect(orderBodies[0].expected_total_minor).toBe(5136);
  expect(orderBodies[0].offer_selections).toMatchObject({
    manual_offer_ids: [],
    suppressed_offer_ids: [],
    coupon_codes: [],
    shown_offer_ids_by_line: [[happyHour.id]],
  });

  const changed = page.getByTestId('prepaid-offers-changed');
  await expect(changed).toBeVisible();
  await expect(changed).toContainText('57.78');
  await expect(page.getByTestId('prepaid-checkout-modal')).toBeVisible();
  expect(counts.payments, 'no payment before the cashier confirms the new total').toBe(0);

  await payExactCash(page);
  const secondOrder = page.waitForRequest(
    (r) => r.method() === 'POST' && new URL(r.url()).pathname === '/api/orders',
  );
  await page
    .getByTestId('prepaid-checkout-modal')
    .getByRole('button', { name: /Confirm Payment/ })
    .click();
  await secondOrder;
  expect(orderBodies[1].expected_total_minor, 'the re-confirm sends the server total').toBe(5778);
  expect(counts.payments).toBe(0);
});

test('with offers off the POS shows no offers anywhere', async ({ page }) => {
  const calls = await mockOffers(page, false);
  await openPos(page);

  const card = page.getByTestId('pos-product-card').first();
  await expect(card).toBeVisible();
  await card.click();
  await expect(page.getByTestId('cart-item').first()).toBeVisible();

  await expect(page.getByTestId('pos-product-offer-badge')).toHaveCount(0);
  await expect(page.getByTestId('pos-product-offer-price')).toHaveCount(0);
  await expect(page.getByTestId('cart-item-offer')).toHaveCount(0);
  await expect(page.getByTestId('cart-item-offer-price')).toHaveCount(0);
  await expect(page.getByTestId('cart-offers')).toHaveCount(0);
  await expect(page.getByTestId('offer-suggestions')).toHaveCount(0);
  await expect(page.getByTestId('cart-add-offer')).toHaveCount(0);
  await expect(page.getByTestId('cart-add-code')).toHaveCount(0);

  await page.getByRole('button', { name: 'Place Order' }).click();
  const checkout = page.getByTestId('prepaid-checkout-modal');
  await expect(checkout).toBeVisible();
  await expect(checkout.getByTestId('offers-discount-row')).toHaveCount(0);
  await expect(checkout.getByTestId('offers-you-saved')).toHaveCount(0);
  await expect(checkout.getByTestId('prepaid-offers-changed')).toHaveCount(0);
  expect(calls.quotes, 'no quote is requested while offers are off').toBe(0);
});
