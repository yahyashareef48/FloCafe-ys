import { test, expect, type Page } from '@playwright/test';
import { E2E_BASE_URL as BASE } from './helpers/urls';

const PRODUCT_NAMES = [
  'Cappuccino',
  'Flat White',
  'Iced Caramel Latte',
  'Masala Chai',
  'Blueberry Muffin',
  'Chocolate Croissant',
];

type CatalogItem = { name: string; price: number; tags?: string[] };

const DEFAULT_CATALOG: CatalogItem[] = PRODUCT_NAMES.map((name, index) => ({
  name,
  price: 3 + index,
}));

const OFFER_CATALOG: CatalogItem[] = [
  { name: 'Mini Shawarma Samoli', price: 50, tags: ['non-veg'] },
  { name: 'Shawarma Samoli', price: 100, tags: ['non-veg'] },
  { name: 'Special Shawarma Samoli', price: 120, tags: ['non-veg'] },
  { name: 'Shawarma Rumali', price: 120, tags: ['non-veg'] },
  { name: 'Special Shawarma Rumali', price: 140, tags: ['non-veg'] },
  { name: 'Grill Shawarma Rumali', price: 150 },
  { name: 'Fries', price: 80 },
  { name: 'Crispy Chicken Wrap', price: 140 },
];

const SHOT_DIR = process.env.POS_CARD_LAYOUT_SHOTS;

async function shot(page: Page, name: string) {
  if (!SHOT_DIR) return;
  // Lets color transitions settle so the capture shows the final state.
  await page.waitForTimeout(300);
  await page.screenshot({ path: `${SHOT_DIR}/${name}.png` });
}

async function seedCatalog(page: Page, catalog: CatalogItem[] = DEFAULT_CATALOG) {
  await page.setViewportSize({ width: 1366, height: 820 });
  await page.goto(`${BASE}/auth/login`);
  await page.locator('#email').fill('owner@flo.local');
  await page.locator('#password').fill('E2ePass123!');
  await page.locator('button[type="submit"]').click();
  await page.waitForURL(/\/pos/, { timeout: 20000 });
  const token = await page.evaluate(() => localStorage.getItem('token'));
  const headers = { Authorization: `Bearer ${token}` };
  const category = await page.request.post(`${BASE}/api/categories`, {
    headers,
    data: { name: 'Card Layout Cafe' },
  });
  expect(category.ok()).toBeTruthy();
  const categoryId = (await category.json()).category.id as string;
  const productIds: string[] = [];
  const cleanup = async () => {
    for (const id of productIds) {
      await page.request.delete(`${BASE}/api/products/${id}`, { headers }).catch(() => {});
    }
    await page.request.delete(`${BASE}/api/categories/${categoryId}`, { headers }).catch(() => {});
  };
  try {
    for (const { name, price, tags } of catalog) {
      const response = await page.request.post(`${BASE}/api/products`, {
        headers,
        data: {
          name,
          category_id: categoryId,
          price,
          tags,
          tax_category_id: null,
          tax_behavior: 'exempt',
        },
      });
      expect(response.status()).toBe(201);
      productIds.push((await response.json()).product.id);
    }
    await page.reload();
    await page.getByRole('button', { name: 'Card Layout Cafe' }).click();
    await expect(page.getByTestId('pos-product-card')).toHaveCount(catalog.length);
  } catch (error) {
    await cleanup();
    throw error;
  }
  return cleanup;
}

test('POS card layout sets cards per row, text size, and text-only cards per device', async ({
  page,
}) => {
  const cleanup = await seedCatalog(page);
  try {
    const cards = page.getByTestId('pos-product-card');
    await shot(page, '1-default');

    const rowWidth = async () => {
      const boxes = await cards.evaluateAll((elements) =>
        elements.map((element) => element.getBoundingClientRect().top),
      );
      return boxes.filter((top) => top === boxes[0]).length;
    };

    await page.getByTestId('pos-card-layout-button').click();
    const menu = page.getByTestId('pos-card-layout-menu');
    await expect(menu).toBeVisible();
    await menu.getByRole('button', { name: '3', exact: true }).click();
    await menu.getByRole('button', { name: 'Larger text' }).click();
    await menu.getByRole('button', { name: 'Larger text' }).click();
    await expect(menu.getByTestId('pos-card-text-size')).toHaveText('120%');
    await shot(page, '2-menu-3-per-row-120');
    expect(await rowWidth()).toBe(3);

    await menu.getByRole('switch', { name: 'Show pictures' }).click();
    await expect(page.getByTestId('pos-product-text-tile')).toHaveCount(PRODUCT_NAMES.length);
    await page.keyboard.press('Escape');
    await expect(menu).toBeHidden();
    const nameSize = await page
      .getByTestId('pos-product-text-tile')
      .first()
      .locator('h3')
      .evaluate((element) => parseFloat(getComputedStyle(element).fontSize));
    expect(nameSize).toBeCloseTo(16 * 1.2, 0);
    await shot(page, '3-text-cards-3-per-row');

    await page.getByTestId('pos-card-layout-button').click();
    await menu.getByRole('button', { name: '6', exact: true }).click();
    await menu.getByRole('button', { name: 'Smaller text' }).click();
    await menu.getByRole('button', { name: 'Smaller text' }).click();
    await menu.getByRole('button', { name: 'Smaller text' }).click();
    await expect(menu.getByTestId('pos-card-text-size')).toHaveText('90%');
    await page.keyboard.press('Escape');
    await expect(menu).toBeHidden();
    expect(await rowWidth()).toBe(6);
    await shot(page, '4-text-cards-6-per-row-90');

    await page.reload();
    await page.getByRole('button', { name: 'Card Layout Cafe' }).click();
    await expect(page.getByTestId('pos-product-text-tile')).toHaveCount(PRODUCT_NAMES.length);
    expect(await rowWidth()).toBe(6);

    await page.getByTestId('pos-card-layout-button').click();
    await menu.getByRole('button', { name: '8', exact: true }).click();
    for (let i = 0; i < 7; i++) await menu.getByRole('button', { name: 'Larger text' }).click();
    await expect(menu.getByTestId('pos-card-text-size')).toHaveText('160%');
    await page.keyboard.press('Escape');
    await expect(menu).toBeHidden();
    const overflowing = await cards.evaluateAll((elements) =>
      elements.flatMap((card) => {
        const box = card.getBoundingClientRect();
        return [...card.querySelectorAll('h3, p')]
          .filter((text) => {
            const r = text.getBoundingClientRect();
            return r.left < box.left - 1 || r.right > box.right + 1;
          })
          .map((text) => text.textContent);
      }),
    );
    expect(overflowing, 'names and prices stay inside narrow cards').toEqual([]);

    await page.getByTestId('pos-card-layout-button').click();
    await menu.getByRole('button', { name: 'Auto' }).click();
    await menu.getByRole('switch', { name: 'Show pictures' }).click();
    await expect(page.getByTestId('pos-product-text-tile')).toHaveCount(0);
  } finally {
    await cleanup();
  }
});

test('POS card shape switches between square, rectangle, tall, and rows', async ({ page }) => {
  const cleanup = await seedCatalog(page);
  try {
    const cards = page.getByTestId('pos-product-card');
    const menu = page.getByTestId('pos-card-layout-menu');
    const pick = async (shape: string, closeMenu = true) => {
      await page.getByTestId('pos-card-layout-button').click();
      await expect(menu).toBeVisible();
      await menu.getByTestId(`pos-card-shape-${shape}`).click();
      await expect(menu.getByTestId(`pos-card-shape-${shape}`)).toHaveAttribute(
        'aria-pressed',
        'true',
      );
      if (closeMenu) {
        await page.keyboard.press('Escape');
        await expect(menu).toBeHidden();
      }
      await expect(cards.first()).toHaveAttribute('data-shape', shape);
    };
    const pictureRatio = () =>
      cards
        .first()
        .locator('div.rounded-lg')
        .first()
        .evaluate((element) => {
          const box = element.getBoundingClientRect();
          return box.width / box.height;
        });

    await page.getByTestId('pos-card-layout-button').click();
    await menu.getByRole('button', { name: '4', exact: true }).click();
    await page.keyboard.press('Escape');
    await expect(menu).toBeHidden();

    await pick('rectangle', false);
    await shot(page, '5-menu-rectangle');
    await page.keyboard.press('Escape');
    await expect(menu).toBeHidden();
    expect(await pictureRatio()).toBeCloseTo(4 / 3, 1);

    await pick('tall');
    expect(await pictureRatio()).toBeCloseTo(3 / 4, 1);
    await shot(page, '6-tall');

    await pick('square');
    expect(await pictureRatio()).toBeCloseTo(1, 1);

    await page.getByTestId('pos-card-layout-button').click();
    await menu.getByRole('button', { name: 'Auto' }).click();
    await page.keyboard.press('Escape');
    await expect(menu).toBeHidden();
    await pick('rows');
    const rowLefts = await cards.evaluateAll((elements) =>
      elements.map((element) => Math.round(element.getBoundingClientRect().left)),
    );
    expect(new Set(rowLefts).size, 'rows stack in one column').toBe(1);
    await expect(cards.first()).toContainText('Blueberry Muffin');
    await shot(page, '7-rows');

    await page.reload();
    await page.getByRole('button', { name: 'Card Layout Cafe' }).click();
    await expect(cards.first()).toHaveAttribute('data-shape', 'rows');
    await pick('square');
  } finally {
    await cleanup();
  }
});

test('offer labels, prices, and tags fit inside picture-free cards in every layout', async ({
  page,
}) => {
  await page.route('**/api/offers/active', (route) =>
    route.fulfill({
      json: {
        enabled: true,
        server_now: new Date().toISOString(),
        timezone: 'UTC',
        resolution: 'best_for_customer',
        allow_manual_discount: true,
        remove_requires_pin: true,
        definitions: [
          {
            id: 'happy-hours',
            revision: 1,
            name: 'Happy Hours',
            kind: 'item_discount',
            activation: 'auto',
            priority: 0,
            combinable: false,
            schedule: { windows: [{ days: [0, 1, 2, 3, 4, 5, 6], start: '00:00', end: '23:59' }] },
            channels: { includeOnlinePlatformOrders: false },
            limits: {},
            targets: {},
            params: { mode: 'fixed_price', value: 10000, applyToAddons: false },
          },
        ],
      },
    }),
  );
  const cleanup = await seedCatalog(page, OFFER_CATALOG);
  try {
    await page.evaluate(() => document.documentElement.classList.add('dark'));
    const menu = page.getByTestId('pos-card-layout-menu');
    const cards = page.getByTestId('pos-product-card');
    const change = async (apply: () => Promise<void>) => {
      await page.getByTestId('pos-card-layout-button').click();
      await expect(menu).toBeVisible();
      await apply();
      await page.keyboard.press('Escape');
      await expect(menu).toBeHidden();
    };
    // Everything the cashier reads must end inside the card, which clips the rest.
    const cutOff = () =>
      cards.evaluateAll((elements) =>
        elements.flatMap((card) => {
          const box = card.getBoundingClientRect();
          return [...card.querySelectorAll('span, p, h3')]
            .filter((node) => node.childElementCount === 0 || node.matches('[data-testid]'))
            .filter((node) => !node.matches('[data-testid="pos-product-offer-until"]'))
            .filter((node) => {
              const r = node.getBoundingClientRect();
              return r.width > 0 && (r.left < box.left - 1 || r.right > box.right + 1);
            })
            .map((node) => `${card.querySelector('h3')?.textContent}: ${node.textContent}`);
        }),
      );
    const shortenedLabels = () =>
      page.getByTestId('pos-product-offer-amount').evaluateAll(
        (labels) =>
          labels.filter((label) => {
            const text = label.firstElementChild as HTMLElement;
            return text.scrollWidth > text.clientWidth;
          }).length,
      );

    await change(() => menu.getByRole('switch', { name: 'Show pictures' }).click());
    await expect(page.getByTestId('pos-product-offer-badge')).toHaveCount(5);

    for (const shape of ['rectangle', 'square', 'tall']) {
      await change(() => menu.getByTestId(`pos-card-shape-${shape}`).click());
      for (const columns of ['3', '4', '5', '6', '8']) {
        await change(() => menu.getByRole('button', { name: columns, exact: true }).click());
        expect(await cutOff(), `${shape}, ${columns} per row`).toEqual([]);
        if (Number(columns) <= 5) {
          expect(await shortenedLabels(), `${shape}, ${columns} per row: full label`).toBe(0);
        }
        const priceSizes = await page
          .getByTestId('pos-product-offer-price')
          .first()
          .evaluate((price) =>
            [price, price.previousElementSibling!].map((node) =>
              parseFloat(getComputedStyle(node).fontSize),
            ),
          );
        expect(priceSizes[0], 'the offer price is the larger one').toBeGreaterThan(priceSizes[1]);
        const offsets = await cards.evaluateAll((elements) =>
          elements.map((card) =>
            Math.round(
              card.querySelector('[data-testid="pos-product-text-tile"]')!.getBoundingClientRect()
                .top - card.getBoundingClientRect().top,
            ),
          ),
        );
        expect(new Set(offsets).size, 'tiles start at the same height').toBe(1);
        if (columns === '4') await shot(page, `8-offers-${shape}-4-per-row`);
        if (columns === '8') await shot(page, `8-offers-${shape}-8-per-row`);
      }
    }

    await change(() => menu.getByRole('button', { name: 'Auto' }).click());
    await change(() => menu.getByTestId('pos-card-shape-rows').click());
    expect(await cutOff(), 'rows').toEqual([]);
    await shot(page, '9-offers-rows');
  } finally {
    await cleanup();
  }
});
