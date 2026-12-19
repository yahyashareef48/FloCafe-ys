/**
 * Customer display "Today's offers": which offers the list holds, the `show_offers` config flag,
 * and the paired feed, which carries `offers` only while the flag and offers are both on.
 *
 * Usage: node tests/run-electron-node-test.cjs tests/customer-display-offers.test.ts
 */

const Module = require('module');
const originalLoad = Module._load;
const fs = require('fs');
const os = require('os');
const path = require('path');
const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flo-customer-display-offers-'));

Module._load = function (request: string, parent: unknown, isMain: boolean) {
  if (request === 'electron') {
    return { app: { isPackaged: true, getPath: () => testDir, getVersion: () => 'test' } };
  }
  return originalLoad.apply(this, arguments as any);
};

const {
  initTestDb,
  startServer,
  seedOwnerUser,
  assertOrThrow,
  assertEqualOrThrow,
  getResults,
  closeDatabase,
} = require('./helpers/test-setup');
const express = require('express');
const { registerRoutes } = require('../main/routes/index');
const { requireAuth } = require('../main/server');
const { setClockForTests } = require('../main/services/clock');
const { normalizeOfferDefinition } = require('../shared/offers');
const { todaysDisplayOffers } = require('../shared/customer-display-offers');
const { parseCustomerDisplayConfig } = require('../main/services/customer-display-config');

function assertSameOrThrow(actual: unknown, expected: unknown, message: string) {
  assertEqualOrThrow(JSON.stringify(actual), JSON.stringify(expected), message);
}

const DISCOUNT = {
  kind: 'item_discount',
  targets: { productIds: ['prod-coffee'] },
  params: { mode: 'percent', value: 20, applyToAddons: false },
};
const EVERY_DAY = [0, 1, 2, 3, 4, 5, 6];
// 2026-09-23 is a Wednesday (3); the day before is a Tuesday (2).
const TODAY = '2026-09-23';
const AT_LUNCH = { localDate: TODAY, minuteOfDay: 13 * 60 };
const AFTER_MIDNIGHT = { localDate: TODAY, minuteOfDay: 60 };

function offer(id: string, overrides: Record<string, unknown> = {}) {
  return normalizeOfferDefinition({ ...DISCOUNT, id, name: id, ...overrides }, 2);
}

function window(start: string, end: string, days: number[] = EVERY_DAY) {
  return { days, start, end };
}

function summary(list: Array<{ id: string; live: boolean; windows: any[] }>) {
  return list.map(
    (entry) =>
      `${entry.id}:${entry.live ? 'live' : 'later'}:${entry.windows.map((w) => `${w.start}-${w.end}`).join(',')}`,
  );
}

function listLogic() {
  console.log('\n1. Which offers the list holds');
  const definitions = [
    offer('all-day'),
    offer('lunch', { schedule: { windows: [window('12:00', '15:00')] } }),
    offer('evening', { schedule: { windows: [window('18:00', '20:00')] } }),
    offer('breakfast', { schedule: { windows: [window('07:00', '10:00')] } }),
    offer('late', { schedule: { windows: [window('22:00', '02:00')] } }),
    offer('tuesday-late', { schedule: { windows: [window('22:00', '02:00', [2])] } }),
    offer('split', {
      schedule: { windows: [window('18:00', '20:00'), window('07:00', '10:00')] },
    }),
    offer('weekend', { schedule: { windows: [window('12:00', '15:00', [0, 6])] } }),
    offer('ended', { schedule: { dateTo: '2026-09-22', windows: [] } }),
    offer('not-yet', { schedule: { dateFrom: '2026-09-24', windows: [] } }),
    offer('manual', { activation: 'manual' }),
    offer('coupon', { activation: 'coupon' }),
    offer('first-order', { customer: { firstOrder: true } }),
    offer('delivery-only', { channels: { orderTypes: ['delivery', 'online'] } }),
    offer('dine-in-too', { channels: { orderTypes: ['dine_in', 'delivery'] } }),
  ];

  assertSameOrThrow(
    summary(todaysDisplayOffers(definitions, AT_LUNCH)),
    [
      'all-day:live:',
      'dine-in-too:live:',
      'lunch:live:12:00-15:00',
      'evening:later:18:00-20:00',
      'split:later:18:00-20:00',
      'late:later:22:00-02:00',
    ],
    'at 13:00: live first, then by first window; ended windows, other days, manual, coupon, customer-targeted and delivery-only offers are left out',
  );

  assertSameOrThrow(
    summary(todaysDisplayOffers(definitions, AFTER_MIDNIGHT)),
    [
      'all-day:live:',
      'dine-in-too:live:',
      'late:live:22:00-02:00',
      'tuesday-late:live:22:00-02:00',
      'breakfast:later:07:00-10:00',
      'split:later:07:00-10:00,18:00-20:00',
      'lunch:later:12:00-15:00',
      'evening:later:18:00-20:00',
    ],
    "at 01:00: yesterday's overnight window still counts, and today's repeat of it is listed once",
  );

  assertSameOrThrow(
    summary(todaysDisplayOffers(definitions, { localDate: TODAY, minuteOfDay: 23 * 60 })),
    ['all-day:live:', 'dine-in-too:live:', 'late:live:22:00-02:00'],
    'at 23:00 only all-day offers and the running overnight window remain',
  );

  assertSameOrThrow(
    todaysDisplayOffers([offer('lunch', { schedule: { windows: [window('12:00', '15:00')] } })], {
      localDate: TODAY,
      minuteOfDay: 15 * 60,
    }),
    [],
    'a window is over at its exclusive end',
  );
}

function configFlag() {
  console.log('\n2. show_offers in the display config');
  const base = { statuses: ['ready'], refresh_seconds: 5, show_updated: true };
  assertSameOrThrow(parseCustomerDisplayConfig(base), base, 'absent stays absent');
  assertSameOrThrow(
    parseCustomerDisplayConfig({ ...base, show_offers: false }),
    base,
    'false is stored as absent',
  );
  assertSameOrThrow(
    parseCustomerDisplayConfig({ ...base, show_offers: true }),
    { ...base, show_offers: true },
    'true is kept',
  );
  assertEqualOrThrow(
    parseCustomerDisplayConfig({ ...base, show_offers: 'yes' }),
    null,
    'a non-boolean is rejected',
  );
}

async function feed() {
  console.log('\n3. The paired feed');
  const db = initTestDb();
  const { authHeader } = seedOwnerUser(db);
  // The production auth middleware, which lets the display token through to the feed handler.
  const app = express();
  app.use(express.json());
  app.use(requireAuth);
  registerRoutes(app);
  const { baseUrl, server } = await startServer(app);
  // 07:30Z is 13:00 in the store (Asia/Kolkata in the test defaults).
  setClockForTests('2026-09-23T07:30:00Z');

  const call = async (method: string, url: string, body?: unknown, headers = authHeader) => {
    const response = await fetch(`${baseUrl}${url}`, {
      method,
      headers: { 'Content-Type': 'application/json', ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, data: await response.json() };
  };

  try {
    const paired = await call('POST', '/api/settings/customer-display/tokens', { label: 'TV' });
    assertEqualOrThrow(paired.status, 201, 'display paired');
    const display = { Authorization: `Bearer ${paired.data.token}` };
    const readFeed = () => call('GET', '/api/customer-display/feed', undefined, display);
    const baseKeys = ['business_name', 'config', 'has_more', 'next_cursor', 'orders'];

    for (const [name, definition] of [
      ['Lunch deal', { schedule: { windows: [window('12:00', '15:00')] } }],
      ['Evening deal', { schedule: { windows: [window('18:00', '20:00')] } }],
      ['Breakfast deal', { schedule: { windows: [window('07:00', '10:00')] } }],
      ['Staff preset', { activation: 'manual' }],
    ] as const) {
      const created = await call('POST', '/api/offers', {
        definition: { ...DISCOUNT, name, ...definition },
      });
      assertEqualOrThrow(created.status, 201, `${name} created`);
    }

    const untouched = await readFeed();
    assertEqualOrThrow(untouched.status, 200, 'feed answers');
    assertSameOrThrow(Object.keys(untouched.data).sort(), baseKeys, 'default feed has no offers');
    assertOrThrow(!('show_offers' in untouched.data.config), 'default config has no show_offers');

    const config = {
      statuses: ['pending', 'preparing', 'ready'],
      refresh_seconds: 3,
      show_updated: true,
    };
    const rejected = await call('PUT', '/api/settings/customer-display', {
      ...config,
      show_offers: 'yes',
    });
    assertEqualOrThrow(rejected.status, 400, 'a non-boolean show_offers is rejected');
    const on = await call('PUT', '/api/settings/customer-display', {
      ...config,
      show_offers: true,
    });
    assertSameOrThrow(on.data, { ...config, show_offers: true }, 'show_offers saved');
    const read = await call('GET', '/api/settings/customer-display');
    assertEqualOrThrow(read.data.show_offers, true, 'show_offers read back');

    const offersOff = await readFeed();
    assertSameOrThrow(
      Object.keys(offersOff.data).sort(),
      baseKeys,
      'no offers in the feed while offers are off',
    );
    assertEqualOrThrow(offersOff.data.config.show_offers, true, 'the feed config carries the flag');

    const enabled = await call('PUT', '/api/settings/offers', {
      offers_enabled: true,
      offers_resolution: 'best_for_customer',
      offers_allow_manual_discount: true,
      offers_remove_requires_pin: true,
    });
    assertEqualOrThrow(enabled.status, 200, 'offers enabled');

    const live = await readFeed();
    assertSameOrThrow(
      live.data.offers.map((entry: any) => ({ ...entry, id: typeof entry.id })),
      [
        {
          id: 'string',
          name: 'Lunch deal',
          live: true,
          windows: [{ start: '12:00', end: '15:00' }],
        },
        {
          id: 'string',
          name: 'Evening deal',
          live: false,
          windows: [{ start: '18:00', end: '20:00' }],
        },
      ],
      'feed lists running and later auto offers, not ended or manual ones',
    );

    const offPanel = await call('PUT', '/api/settings/customer-display', {
      ...config,
      show_offers: false,
    });
    assertSameOrThrow(offPanel.data, config, 'show_offers false is stored as absent');
    const panelOff = await readFeed();
    assertSameOrThrow(
      Object.keys(panelOff.data).sort(),
      baseKeys,
      'no offers in the feed while the panel is off',
    );
  } finally {
    setClockForTests(null);
    server.close();
    closeDatabase();
  }
}

async function main() {
  console.log("Customer display: today's offers");
  console.log('='.repeat(64));
  try {
    listLogic();
    configFlag();
    await feed();
  } finally {
    try {
      fs.rmSync(testDir, { recursive: true, force: true });
    } catch {}
  }
  const { passed, failed, total } = getResults();
  console.log('\n' + '='.repeat(64));
  console.log(`${passed}/${total} passed, ${failed} failed`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error('Test crashed:', err);
  process.exit(1);
});
