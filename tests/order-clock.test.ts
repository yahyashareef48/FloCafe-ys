/**
 * Order lines take their timestamps from the clock seam, so a test can place an order at a chosen
 * instant: the line's pricing instant is the moment it was added and never moves afterwards.
 */
const Module = require('module');
const originalLoad = Module._load;
const fs = require('fs');
const os = require('os');
const path = require('path');
const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flo-order-clock-'));
Module._load = function (request: string, parent: unknown, isMain: boolean) {
  if (request === 'electron')
    return { app: { isPackaged: true, getPath: () => testDir, getVersion: () => 'test' } };
  return originalLoad.apply(this, arguments as any);
};

process.env.JWT_SECRET = 'test-secret-order-clock';

const {
  initTestDb,
  createApp,
  startServer,
  api,
  assertEqualOrThrow,
  assertOrThrow,
  closeDatabase,
  seedOwnerUser,
  seedCategory,
  seedProduct,
} = require('./helpers/test-setup');
const { setClockForTests, now } = require('../main/services/clock');
const { orderRoutes, resetPinRateLimitForTests } = require('../main/routes/orders');

async function main() {
  resetPinRateLimitForTests();
  const db = initTestDb();
  db.prepare(
    "INSERT INTO settings (key, value, updated_at) VALUES ('require_open_shift', 'false', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
  ).run(now());
  const { authHeader } = seedOwnerUser(db);
  seedCategory(db, 'cat-clock', 'Clock');
  seedProduct(db, 'prod-tea', 'cat-clock', 'Tea', 20);
  const { baseUrl, server } = await startServer(createApp({ '/api/orders': orderRoutes }));
  const call = (method: string, urlPath: string, body?: unknown) =>
    api(baseUrl, urlPath, { method, body, headers: authHeader });
  const lines = (orderId: number) =>
    db
      .prepare('SELECT created_at, offer_priced_at FROM order_items WHERE order_id = ? ORDER BY id')
      .all(orderId) as { created_at: string; offer_priced_at: string }[];

  try {
    setClockForTests('2026-06-01T17:59:30.250Z');
    assertEqualOrThrow(now(), '2026-06-01 17:59:30', 'a pinned clock answers the pinned instant');
    const created = await call('POST', '/api/orders', {
      type: 'takeaway',
      items: [{ product_id: 'prod-tea', quantity: 1 }],
    });
    assertEqualOrThrow(created.status, 201, 'order placed at 17:59');
    const orderId = created.data.order.id as number;
    assertEqualOrThrow(
      created.data.order.created_at,
      '2026-06-01 17:59:30',
      'the order is stamped from the clock',
    );
    assertEqualOrThrow(
      JSON.stringify(lines(orderId)),
      JSON.stringify([
        { created_at: '2026-06-01 17:59:30', offer_priced_at: '2026-06-01 17:59:30' },
      ]),
      'the first line is priced at 17:59',
    );

    setClockForTests('2026-06-01T18:01:00Z');
    const added = await call('POST', `/api/orders/${orderId}/items`, {
      items: [{ product_id: 'prod-tea', quantity: 2 }],
    });
    assertEqualOrThrow(added.status, 200, 'items added at 18:01');
    assertEqualOrThrow(
      JSON.stringify(lines(orderId).map((line) => line.offer_priced_at)),
      JSON.stringify(['2026-06-01 17:59:30', '2026-06-01 18:01:00']),
      'the added line is priced at 18:01 and the first line keeps 17:59',
    );

    setClockForTests(null);
    const realNow = Date.parse(now().replace(' ', 'T') + 'Z');
    assertOrThrow(Math.abs(realNow - Date.now()) < 5000, 'releasing the pin returns the real time');
    console.log('order clock: all assertions passed');
  } finally {
    setClockForTests(null);
    server.close();
    closeDatabase();
    fs.rmSync(testDir, { recursive: true, force: true });
  }
  process.exit(0);
}

main().catch((err: unknown) => {
  console.error('Test runner error:', err);
  process.exit(1);
});
