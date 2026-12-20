import { test, expect, type Page } from '@playwright/test';
import { E2E_PASSWORD, getE2eToken, setLanguage } from './helpers/test-auth';
import { E2E_BASE_URL as BASE } from './helpers/urls';

/**
 * The offer editor on a touch-only POS screen: the daily cap loads, is entered on the on-screen
 * number pad and saves as `limits.maxApplicationsPerDay`; a stored payment method the store no
 * longer lists stays visible as a chip so it can be removed.
 */

const ownerHeaders = { Authorization: `Bearer ${getE2eToken()}` };

/** A touch-only screen: number fields take the on-screen pad, never the system keyboard. */
async function emulateTouchOnly(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const original = window.matchMedia.bind(window);
    window.matchMedia = (query: string) => {
      if (query !== '(any-pointer: coarse)' && query !== '(any-pointer: fine)')
        return original(query);
      const noop = () => {};
      return {
        matches: query === '(any-pointer: coarse)',
        media: query,
        onchange: null,
        addEventListener: noop,
        removeEventListener: noop,
        addListener: noop,
        removeListener: noop,
        dispatchEvent: () => false,
      } as MediaQueryList;
    };
  });
}

test('the daily cap is entered on the number pad and a stored tender stays removable', async ({
  page,
  request,
}) => {
  test.setTimeout(60_000);
  const created = await request.post(`${BASE}/api/offers`, {
    headers: ownerHeaders,
    data: {
      definition: {
        id: 'new',
        name: `Card lunch cap ${Date.now()}`,
        kind: 'item_discount',
        activation: 'auto',
        priority: 0,
        combinable: false,
        schedule: { windows: [] },
        channels: { includeOnlinePlatformOrders: false },
        paymentMethods: ['card', 'old voucher'],
        limits: { maxApplicationsPerDay: 30 },
        params: { mode: 'percent', value: 10, applyToAddons: false },
      },
    },
  });
  expect(created.status()).toBe(201);
  const offer = (await created.json()).offer as { id: string; name: string };

  try {
    await emulateTouchOnly(page);
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto(`${BASE}/auth/login`);
    await page.locator('#email').fill('owner@flo.local');
    await page.locator('#password').fill(E2E_PASSWORD);
    await page.locator('button[type="submit"]').click();
    await page.waitForURL((url) => !url.pathname.startsWith('/auth'), { timeout: 20_000 });
    await setLanguage(page, 'en');
    await page.goto(`${BASE}/offers`);

    await page
      .getByTestId('offer-row')
      .filter({ hasText: offer.name })
      .getByRole('button')
      .first()
      .click();
    const editor = page.getByTestId('offer-editor');
    await expect(editor).toBeVisible();

    const perDay = editor.getByLabel('Max times per day');
    await expect(perDay).toHaveValue('30');
    const staleTender = editor.getByRole('button', { name: 'old voucher', exact: true });
    await expect(staleTender, 'a stored tender the store no longer lists is shown').toHaveAttribute(
      'aria-pressed',
      'true',
    );

    await perDay.scrollIntoViewIfNeeded();
    await perDay.click();
    await expect(perDay, 'the field takes only the on-screen pad').toHaveAttribute('readonly', '');
    const pad = editor.getByLabel('Numeric keypad');
    await expect(pad).toBeVisible();
    await pad.getByRole('button', { name: 'Clear amount' }).click();
    await pad.getByRole('button', { name: '1', exact: true }).click();
    await pad.getByRole('button', { name: '2', exact: true }).click();
    await expect(perDay).toHaveValue('12');
    await page.screenshot({ path: test.info().outputPath('editor-daily-cap-pad.png') });
    await editor.getByRole('button', { name: 'Done', exact: true }).click();

    await staleTender.click();
    await expect(staleTender).toHaveAttribute('aria-pressed', 'false');
    await page.screenshot({ path: test.info().outputPath('editor-stale-tender-removed.png') });

    const saved = page.waitForRequest(
      (req) => req.method() === 'PUT' && new URL(req.url()).pathname === `/api/offers/${offer.id}`,
    );
    await page.getByTestId('offer-save').click();
    const body = (await saved).postDataJSON() as {
      definition: { limits: { maxApplicationsPerDay?: number }; paymentMethods?: string[] };
    };
    expect(body.definition.limits.maxApplicationsPerDay).toBe(12);
    expect(body.definition.paymentMethods).toEqual(['card']);

    const stored = await request.get(`${BASE}/api/offers/${offer.id}`, { headers: ownerHeaders });
    const storedOffer = (await stored.json()).offer as {
      definition: { limits: { maxApplicationsPerDay?: number }; paymentMethods?: string[] };
    };
    expect(storedOffer.definition.limits.maxApplicationsPerDay).toBe(12);
    expect(storedOffer.definition.paymentMethods).toEqual(['card']);
  } finally {
    await request.post(`${BASE}/api/offers/${offer.id}/archive`, { headers: ownerHeaders });
  }
});
