import { test, expect, type Page, type Route } from '@playwright/test';
import { E2E_PASSWORD, getE2eToken, setLanguage } from './helpers/test-auth';
import { E2E_BASE_URL as BASE } from './helpers/urls';

/**
 * Happy hour on the POS: the grid badge, the discounted cart line, the cart's Offers row, and the
 * prepaid re-confirm when the server's offers changed. With offers off nothing shows. The offers
 * routes are mocked to the API contract so the spec does not depend on server pricing; so is the
 * preview's guard total, which the real server only returns while its own offers are on.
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
  schedule: { windows: [] as { days: number[]; start: string; end: string }[] },
  channels: { includeOnlinePlatformOrders: false },
  limits: {},
  params: { mode: 'percent', value: 20, applyToAddons: false },
};

type OfferSettings = { allow_manual_discount?: boolean; remove_requires_pin?: boolean };

function activeOffers(enabled: boolean, settings: OfferSettings = {}, definition = happyHour) {
  return {
    enabled,
    server_now: new Date().toISOString(),
    timezone: 'UTC',
    resolution: 'best_for_customer',
    allow_manual_discount: true,
    remove_requires_pin: true,
    ...settings,
    definitions: enabled ? [definition] : [],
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

async function mockOffers(
  page: Page,
  enabled: boolean,
  options: { settings?: OfferSettings; definition?: typeof happyHour; failQuotes?: number } = {},
): Promise<{ quotes: number }> {
  const calls = { quotes: 0 };
  await page.route('**/api/offers/active', (route) =>
    route.fulfill({ json: activeOffers(enabled, options.settings, options.definition) }),
  );
  await page.route('**/api/offers/quote', (route) => {
    calls.quotes += 1;
    if (calls.quotes <= (options.failQuotes ?? 0)) {
      return route.fulfill({ status: 500, json: { error: 'Internal server error' } });
    }
    return route.fulfill({ json: quoteFor(route.request().postDataJSON() ?? {}, 20) });
  });
  return calls;
}

/** Adds the guard total to the real preview; `minorFor` gets what the preview collects. */
async function mockPreviewGuard(
  page: Page,
  minorFor: (collectedMinor: number) => number,
): Promise<number[]> {
  const sent: number[] = [];
  await page.route('**/api/tax/preview', async (route) => {
    const response = await route.fetch();
    const json = await response.json();
    const minor = minorFor(Math.round(Number(json.summary.total) * 100));
    json.summary.order_total_before_manual_minor = minor;
    sent.push(minor);
    await route.fulfill({ response, json });
  });
  return sent;
}

/** Stops checkout at order create with `409 offers_changed`, recording each body. */
async function refuseOrders(page: Page, percent: () => number): Promise<Record<string, unknown>[]> {
  const bodies: Record<string, unknown>[] = [];
  await page.route('**/api/orders', (route: Route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    const body = route.request().postDataJSON() ?? {};
    bodies.push(body);
    return route.fulfill({
      status: 409,
      json: { error: 'Offers changed', code: 'offers_changed', quote: quoteFor(body, percent()) },
    });
  });
  return bodies;
}

/** Signs in and opens the POS on takeaway; a cashier cannot change the store language itself. */
async function openPos(
  page: Page,
  { email = 'manager@flo.local', chooseTakeaway = true } = {},
): Promise<void> {
  await page.goto(`${BASE}/auth/login`);
  await page.locator('#email').fill(email);
  await page.locator('#password').fill(E2E_PASSWORD);
  await page.locator('button[type="submit"]').click();
  await page.waitForURL('**/pos/**', { timeout: 20000 });
  if (email === 'manager@flo.local') await setLanguage(page, 'en');
  if (chooseTakeaway) await page.getByRole('button', { name: 'Takeaway' }).click();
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
  // The server now applies only 10%: it refuses the order and returns its own quote, and the
  // reopened checkout previews at 10%.
  let serverPercent = 20;
  await mockPreviewGuard(page, () =>
    Math.round(quoteFor({ items: [{ quantity: 1 }] }, serverPercent).total * 100),
  );
  const orderBodies = await refuseOrders(page, () => {
    serverPercent = 10;
    return serverPercent;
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

const checkoutConfirm = (page: Page) =>
  page.getByTestId('prepaid-checkout-modal').getByRole('button', { name: /Confirm Payment/ });

test('prepaid checkout guards the total its own preview collects, not the cart quote', async ({
  page,
}) => {
  await mockOffers(page, true);
  // The preview prices without the happy hour (it just ended); the cart quote still has it.
  const previewMinors = await mockPreviewGuard(page, (collectedMinor) => collectedMinor);
  const orderBodies = await refuseOrders(page, () => 0);
  await openPos(page);

  await page.getByTestId('pos-product-card').first().click();
  await expect(page.getByTestId('cart-offers-total')).toContainText('12');
  await page.getByRole('button', { name: 'Place Order' }).click();
  const checkout = page.getByTestId('prepaid-checkout-modal');
  await expect(checkout).toBeVisible();
  await expect(checkout.getByRole('button', { name: 'Discounts' })).toBeVisible();
  await payExactCash(page);
  const order = page.waitForRequest(
    (r) => r.method() === 'POST' && new URL(r.url()).pathname === '/api/orders',
  );
  await checkoutConfirm(page).click();
  await order;
  const collected = previewMinors.at(-1);
  expect(collected, 'the preview answered').toBeGreaterThan(0);
  expect(orderBodies[0].expected_total_minor, 'the guard is what the checkout collects').toBe(
    collected,
  );
  expect(orderBodies[0].expected_total_minor).not.toBe(5136);
});

test('a failed quote is retried after a short wait', async ({ page }) => {
  const calls = await mockOffers(page, true, { failQuotes: 2 });
  await openPos(page);

  await page.getByTestId('pos-product-card').first().click();
  await expect(page.getByTestId('cart-offers-estimate')).toBeVisible();
  await expect(page.getByTestId('cart-offers-estimate')).toHaveCount(0, { timeout: 12000 });
  expect(calls.quotes, 'two failures, then the quote that answered').toBe(3);
  await expect(page.getByTestId('cart-offers-total')).toContainText('12');
});

test('a failing quote does not hold back prepaid checkout', async ({ page }) => {
  await mockOffers(page, true, { failQuotes: 1000 });
  await mockPreviewGuard(page, (collectedMinor) => collectedMinor);
  const orderBodies = await refuseOrders(page, () => 20);
  await openPos(page);

  await page.getByTestId('pos-product-card').first().click();
  await page.getByRole('button', { name: 'Place Order' }).click();
  await expect(page.getByTestId('prepaid-checkout-modal')).toBeVisible();
  await payExactCash(page);
  await expect(checkoutConfirm(page)).toBeEnabled({ timeout: 5000 });
  const order = page.waitForRequest(
    (r) => r.method() === 'POST' && new URL(r.url()).pathname === '/api/orders',
  );
  await checkoutConfirm(page).click();
  await order;
  expect(orderBodies).toHaveLength(1);
});

test('with manual discounts off on top of offers, checkout hides the discount controls', async ({
  page,
}) => {
  await mockOffers(page, true, { settings: { allow_manual_discount: false } });
  await openPos(page);

  await page.getByTestId('pos-product-card').first().click();
  await expect(page.getByTestId('cart-offers-total')).toContainText('12');
  await page.getByRole('button', { name: 'Place Order' }).click();
  const checkout = page.getByTestId('prepaid-checkout-modal');
  await expect(checkout.getByTestId('offers-discount-row')).toContainText('12');
  await expect(checkout.getByRole('button', { name: 'Discounts' })).toHaveCount(0);
});

test('with the removal PIN off, a cashier sees no remove action', async ({ page, request }) => {
  const ownerHeaders = {
    Authorization: `Bearer ${getE2eToken()}`,
    'Content-Type': 'application/json',
  };
  const staff = await request.post(`${BASE}/api/staff`, {
    headers: ownerHeaders,
    data: {
      name: 'E2E Offers Cashier',
      email: 'offers-cashier@flo.local',
      password: E2E_PASSWORD,
      role: 'cashier',
    },
  });
  expect([201, 409], `creating the cashier (got ${staff.status()})`).toContain(staff.status());
  const language = await request.put(`${BASE}/api/settings/language`, {
    headers: ownerHeaders,
    data: { value: 'en' },
  });
  expect(language.ok()).toBeTruthy();
  await mockOffers(page, true, { settings: { remove_requires_pin: false } });
  await openPos(page, { email: 'offers-cashier@flo.local' });

  await page.getByTestId('pos-product-card').first().click();
  const offersRow = page.getByTestId('cart-offers');
  await offersRow.getByRole('button', { name: /Offers/ }).click();
  await expect(offersRow.getByText('Happy hour')).toBeVisible();
  await expect(offersRow.getByRole('button', { name: 'Remove offer' })).toHaveCount(0);
});

test('reload recovery resends the offer selections of an add-items attempt', async ({ page }) => {
  await mockOffers(page, true);
  await openPos(page);
  const selections = {
    manual_offer_ids: [],
    suppressed_offer_ids: [happyHour.id],
    coupon_codes: [],
  };
  const items = [{ product_id: 'e2e-product', quantity: 1 }];
  await page.evaluate(
    ({ selections, items }) => {
      localStorage.setItem(
        'flo.pos.append-items.attempt.user.e2e-manager',
        JSON.stringify({
          userId: 'e2e-manager',
          orderId: '990001',
          fingerprint: JSON.stringify({
            order_id: '990001',
            items,
            offer_selections: selections,
          }),
          idempotencyKey: 'e2e-append-recovery-1',
          items,
          offerSelections: selections,
          orderNumber: 'R-1',
          createdAt: Date.now(),
        }),
      );
    },
    { selections, items },
  );
  await page.route('**/api/orders/990001/items', (route) =>
    route.fulfill({ json: { order: { id: 990001, order_number: 'R-1', items: [] } } }),
  );
  const recovery = page.waitForRequest(
    (r) => r.method() === 'POST' && new URL(r.url()).pathname === '/api/orders/990001/items',
  );
  await page.reload();
  const sent = (await recovery).postDataJSON();
  expect(sent.items).toEqual(items);
  expect(sent.offer_selections, 'the replay sends the same selections').toEqual(selections);
});

test('a code the server refused gets a notice naming it', async ({ page }) => {
  await mockOffers(page, true);
  await page.route('**/api/orders', (route: Route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    return route.fulfill({
      status: 201,
      json: {
        order: { id: 990002, order_number: 'C-1', items: [], status: 'pending', total: 48 },
        rejected_coupons: [{ code: 'SAVE10', reason: 'used_up' }],
        offers_changed_lines: [],
      },
    });
  });
  await page.route('**/api/bills/generate', (route) =>
    route.fulfill({ status: 503, json: { error: 'Stopped by the test' } }),
  );
  await openPos(page);

  await page.getByTestId('pos-product-card').first().click();
  await page.getByRole('button', { name: 'Place Order' }).click();
  await payExactCash(page);
  await checkoutConfirm(page).click();
  await expect(
    page.getByText("Code SAVE10 wasn't applied: This code has been used up"),
  ).toBeVisible();
});

test('the edit modal guards its previewed total and asks again when offers changed', async ({
  page,
  request,
}) => {
  const ownerHeaders = {
    Authorization: `Bearer ${getE2eToken('e2e-owner', 'owner@flo.local', 'owner')}`,
    'Content-Type': 'application/json',
  };
  const pinRes = await request.put(`${BASE}/api/staff/e2e-owner`, {
    headers: ownerHeaders,
    data: { pin: '1111' },
  });
  expect(pinRes.ok(), `setting the owner PIN (got ${pinRes.status()})`).toBeTruthy();
  const created = await request.post(`${BASE}/api/orders`, {
    headers: ownerHeaders,
    data: { type: 'takeaway', items: [{ product_id: 'e2e-product', quantity: 1 }] },
  });
  expect(created.ok()).toBeTruthy();
  const order = (await created.json()).order as { id: number; order_number: string };

  const CHANGED_TOTAL = 99;
  let changed = false;
  const previewTotals: number[] = [];
  const saves: Record<string, unknown>[] = [];
  await page.route(`**/api/orders/${order.id}/edit`, async (route) => {
    const body = route.request().postDataJSON() ?? {};
    if (body.preview) {
      const response = await route.fetch();
      const json = await response.json();
      if (changed) json.order_total = CHANGED_TOTAL;
      previewTotals.push(Number(json.order_total));
      return route.fulfill({ response, json });
    }
    saves.push(body);
    if (saves.length === 1) {
      changed = true;
      return route.fulfill({
        status: 409,
        json: {
          error: 'Offers changed since this edit was previewed',
          code: 'offers_changed',
          order_total: CHANGED_TOTAL,
        },
      });
    }
    return route.fulfill({
      json: {
        deleted: false,
        version: 'e2e-2',
        order_total: CHANGED_TOTAL,
        bill_total: null,
        paid_amount: 0,
        payments_must_match_total: false,
        payments: [],
        kitchen_items: [],
      },
    });
  });

  await openPos(page);
  await page.goto(`${BASE}/orders`);
  await page.getByRole('button', { name: 'All', exact: true }).click();
  await page
    .getByRole('button')
    .filter({ hasText: `#${order.order_number}` })
    .click();
  await page.getByTestId('orders-detail-panel').locator('[aria-haspopup="menu"]').click();
  await page.getByRole('menuitem', { name: 'Edit order' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: /^One more / }).click();
  await expect(dialog.getByTestId('edit-order-qty')).toHaveValue('2');
  await expect.poll(() => previewTotals.length).toBeGreaterThan(1);
  await expect(dialog.getByTestId('edit-order-new-total')).not.toContainText(/^$/);
  const previewed = previewTotals.at(-1) as number;

  await dialog.locator('#editOrderPin').fill('1111');
  await dialog.getByRole('button', { name: 'Save changes' }).click();
  await expect(dialog.getByTestId('edit-order-offers-changed')).toContainText('99');
  expect(saves[0].expected_total_minor, 'the save names the total it showed').toBe(
    Math.round(previewed * 100),
  );
  await expect(dialog.getByTestId('edit-order-new-total')).toContainText('99');

  await dialog.getByRole('button', { name: 'Save changes' }).click();
  await expect(dialog).toHaveCount(0);
  expect(saves[1].expected_total_minor, 'the second save confirms the new total').toBe(9900);
});

const allDayHappyHour = {
  ...happyHour,
  schedule: {
    windows: [
      { days: [0, 1, 2, 3, 4, 5, 6], start: '00:00', end: '12:00' },
      { days: [0, 1, 2, 3, 4, 5, 6], start: '12:00', end: '00:00' },
    ],
  },
};

for (const viewport of [
  { name: 'tablet', width: 1280, height: 800 },
  { name: 'phone', width: 390, height: 844 },
]) {
  test(`the grid badge shows the whole amount on a ${viewport.width} px ${viewport.name}`, async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width: viewport.width, height: viewport.height });
    await mockOffers(page, true, { definition: allDayHappyHour });
    await openPos(page, { chooseTakeaway: false });

    const card = page.getByTestId('pos-product-card').first();
    const badge = card.getByTestId('pos-product-offer-badge');
    await expect(badge).toContainText('−20%', { timeout: 10000 });
    await card.screenshot({ path: testInfo.outputPath(`badge-${viewport.name}.png`) });
    // Every piece of the badge is either shown whole or wrapped out of sight, never cut off.
    const clipped = await badge.evaluate((root) => {
      const box = root.getBoundingClientRect();
      return Array.from(root.querySelectorAll('span'))
        .filter((el) => el.textContent?.trim() && el.children.length === 0)
        .filter((el) => {
          const rect = el.getBoundingClientRect();
          const hidden = rect.top >= box.bottom - 1;
          const cut = el.scrollWidth > el.clientWidth + 1 || rect.right > box.right + 1;
          return !hidden && cut;
        })
        .map((el) => el.textContent);
    });
    expect(clipped, 'no badge text is cut off').toEqual([]);
    const amount = await badge.evaluate((root) =>
      Array.from(root.querySelectorAll('span')).some((el) => {
        const rect = el.getBoundingClientRect();
        const box = root.getBoundingClientRect();
        return (
          el.children.length === 0 &&
          el.textContent?.startsWith('−20%') &&
          rect.top < box.bottom - 1 &&
          el.scrollWidth <= el.clientWidth + 1
        );
      }),
    );
    expect(amount, 'the amount itself is readable').toBe(true);
  });
}
