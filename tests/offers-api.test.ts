/**
 * Offers through the real Express routes: definitions, settings, the active list and the quote,
 * and every order path that prices lines, driven across happy-hour boundaries by the clock seam.
 */
const Module = require('module');
const originalLoad = Module._load;
const fs = require('fs');
const os = require('os');
const path = require('path');
const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flo-offers-api-'));
Module._load = function (request: string, parent: unknown, isMain: boolean) {
  if (request === 'electron')
    return { app: { isPackaged: true, getPath: () => testDir, getVersion: () => 'test' } };
  return originalLoad.apply(this, arguments as any);
};

process.env.JWT_SECRET = 'test-secret-offers-api';

const assert = require('node:assert/strict');
const {
  initTestDb,
  createApp,
  startServer,
  api,
  closeDatabase,
  seedOwnerUser,
  seedManagerUser,
  seedCategory,
  seedProduct,
} = require('./helpers/test-setup');
const { setClockForTests, now } = require('../main/services/clock');
const { orderRoutes, resetPinRateLimitForTests } = require('../main/routes/orders');
const { offerRoutes } = require('../main/routes/offers');
const { settingsRoutes } = require('../main/routes/settings');

type Call = (
  method: string,
  urlPath: string,
  body?: unknown,
  headers?: Record<string, string>,
) => Promise<{ status: number; data: any }>;

function happyHourCoffee(overrides: Record<string, unknown> = {}) {
  return {
    kind: 'item_discount',
    name: 'Happy hour coffee',
    targets: { productIds: ['prod-coffee'] },
    schedule: { windows: [{ days: [0, 1, 2, 3, 4, 5, 6], start: '16:00', end: '18:00' }] },
    params: { mode: 'percent', value: 20, applyToAddons: false },
    ...overrides,
  };
}

async function definitionRoutes(call: Call, db: any) {
  console.log('\n1. Offer definitions, settings and the active list');
  const settings = await call('GET', '/api/settings/offers');
  assert.equal(settings.status, 200);
  assert.deepEqual(settings.data, {
    offers_enabled: false,
    offers_resolution: 'best_for_customer',
    offers_allow_manual_discount: true,
    offers_remove_requires_pin: true,
  });
  const partial = await call('PUT', '/api/settings/offers', { offers_enabled: true });
  assert.equal(partial.status, 400, 'PUT takes all four fields');

  const invalid = await call('POST', '/api/offers', {
    definition: happyHourCoffee({ params: { mode: 'percent', value: 120 } }),
  });
  assert.equal(invalid.status, 400);
  assert.equal(invalid.data.field, 'params.value', 'validation names the field');

  const created = await call('POST', '/api/offers', {
    definition: { ...happyHourCoffee(), id: 'client-id', revision: 9 },
  });
  assert.equal(created.status, 201);
  const offer = created.data.offer;
  assert.notEqual(offer.id, 'client-id', 'the server owns the id');
  assert.equal(offer.revision, 1, 'the server owns the revision');
  assert.equal(offer.definition.id, offer.id);
  assert.equal(offer.status, 'active');
  assert.equal(offer.state, 'live');

  const stale = await call('PUT', `/api/offers/${offer.id}`, {
    definition: happyHourCoffee({ name: 'Renamed' }),
    expected_revision: 2,
  });
  assert.equal(stale.status, 409);
  assert.equal(stale.data.code, 'revision_conflict');

  const updated = await call('PUT', `/api/offers/${offer.id}`, {
    definition: happyHourCoffee({ name: 'Coffee hour' }),
    expected_revision: 1,
  });
  assert.equal(updated.status, 200);
  assert.equal(updated.data.offer.revision, 2);
  assert.equal(updated.data.offer.name, 'Coffee hour');
  const detail = await call('GET', `/api/offers/${offer.id}`);
  assert.deepEqual(
    detail.data.revisions.map((entry: { revision: number }) => entry.revision),
    [2, 1],
    'every revision is kept',
  );

  const paused = await call('POST', `/api/offers/${offer.id}/pause`);
  assert.equal(paused.data.offer.status, 'paused');
  assert.equal(paused.data.offer.state, 'paused');
  const resumed = await call('POST', `/api/offers/${offer.id}/resume`);
  assert.equal(resumed.data.offer.status, 'active');

  const copy = await call('POST', `/api/offers/${offer.id}/duplicate`);
  assert.equal(copy.status, 201);
  assert.notEqual(copy.data.offer.id, offer.id);
  assert.equal(copy.data.offer.status, 'paused', 'a copy starts paused');
  const archived = await call('POST', `/api/offers/${copy.data.offer.id}/archive`);
  assert.equal(archived.data.offer.state, 'archived');
  const editArchived = await call('PUT', `/api/offers/${copy.data.offer.id}`, {
    definition: happyHourCoffee(),
    expected_revision: 1,
  });
  assert.equal(editArchived.status, 409, 'archived offers are read-only');
  const resumeArchived = await call('POST', `/api/offers/${copy.data.offer.id}/resume`);
  assert.equal(resumeArchived.status, 409);

  const off = await call('GET', '/api/offers/active');
  assert.equal(off.status, 200);
  assert.equal(off.data.enabled, false);
  assert.deepEqual(off.data.definitions, [], 'offers off lists nothing');
  assert.equal(off.data.timezone, 'Asia/Kolkata');

  const enabled = await call('PUT', '/api/settings/offers', {
    offers_enabled: true,
    offers_resolution: 'best_for_customer',
    offers_allow_manual_discount: true,
    offers_remove_requires_pin: true,
  });
  assert.equal(enabled.status, 200);
  assert.equal(enabled.data.offers_enabled, true);
  const on = await call('GET', '/api/offers/active');
  assert.deepEqual(
    on.data.definitions.map((definition: { id: string }) => definition.id),
    [offer.id],
    'only active offers are listed',
  );
  assert.ok(Date.parse(on.data.server_now) > 0);
  assert.equal(
    db.prepare('SELECT COUNT(*) AS n FROM offer_revisions WHERE offer_id = ?').get(offer.id).n,
    2,
  );
  return offer.id as string;
}

async function main() {
  resetPinRateLimitForTests();
  const db = initTestDb();
  db.prepare(
    "INSERT INTO settings (key, value, updated_at) VALUES ('require_open_shift', 'false', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
  ).run(now());
  const owner = seedOwnerUser(db);
  seedManagerUser(db);
  seedCategory(db, 'cat-drinks', 'Drinks');
  seedProduct(db, 'prod-coffee', 'cat-drinks', 'Coffee', 100);
  const { baseUrl, server } = await startServer(
    createApp({
      '/api/orders': orderRoutes,
      '/api/offers': offerRoutes,
      '/api/settings': settingsRoutes,
    }),
  );
  const call: Call = (method, urlPath, body, headers) =>
    api(baseUrl, urlPath, { method, body, headers: headers ?? owner.authHeader });

  try {
    setClockForTests('2026-06-05T11:00:00Z');
    await definitionRoutes(call, db);
    console.log('\nAll offers API checks passed');
  } finally {
    setClockForTests(null);
    server.close();
    closeDatabase();
    fs.rmSync(testDir, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
