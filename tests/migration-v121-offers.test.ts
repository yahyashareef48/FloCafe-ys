/**
 * Migration v121 ("add_offers") on a store upgraded from v120: every line discount stored before
 * offers existed becomes the manual part, each line keeps its own pricing instant, and offers start
 * switched off.
 */
const Module = require('module');
const originalLoad = Module._load;
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('node:assert/strict');

const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flo-migration-v121-'));
Module._load = function (request: string, parent: unknown, isMain: boolean) {
  if (request === 'electron')
    return { app: { isPackaged: true, getPath: () => testDir, getVersion: () => 'test' } };
  return originalLoad.apply(this, arguments as any);
};

const {
  initDatabase,
  getDatabase,
  getCurrentSchemaVersion,
  MIGRATIONS,
  closeDatabase,
} = require('../main/db');
const { runHealthCheck } = require('../main/services/schema-health');

const offersIndex = MIGRATIONS.findIndex((migration: any) => migration.name === 'add_offers');
assert.equal(MIGRATIONS[offersIndex].version, 121, 'the offers migration is v121');

const laterMigrations = MIGRATIONS.splice(offersIndex);
let discountedLine: number;
let plainLine: number;
try {
  initDatabase();
  assert.equal(getCurrentSchemaVersion(), 120, 'the store stops at v120');
  const db = getDatabase();
  db.prepare("INSERT INTO products (id, name, price) VALUES ('p-latte', 'Latte', 50)").run();
  const orderId = db
    .prepare("INSERT INTO orders (order_number, subtotal, total) VALUES ('ORD-V120', 100, 104.5)")
    .run().lastInsertRowid;
  const insertLine = db.prepare(`
    INSERT INTO order_items (order_id, product_id, product_name, unit_price, quantity, subtotal, discount_amount, total, created_at, updated_at)
    VALUES (?, 'p-latte', 'Latte', ?, ?, ?, ?, ?, ?, ?)
  `);
  discountedLine = Number(
    insertLine.run(orderId, 50, 2, 90, 10, 94.5, '2026-07-01 10:00:00', '2026-07-01 10:00:00')
      .lastInsertRowid,
  );
  plainLine = Number(
    insertLine.run(orderId, 10, 1, 10, null, 10, '2026-07-01 10:01:00', '2026-07-01 10:01:00')
      .lastInsertRowid,
  );
} finally {
  MIGRATIONS.push(...laterMigrations);
}
closeDatabase();

initDatabase();
const db = getDatabase();
assert.equal(getCurrentSchemaVersion(), 121, 'the store migrates to v121');

const line = (id: number) =>
  db
    .prepare(
      'SELECT discount_amount, offer_discount_amount, manual_discount_amount, offer_priced_at FROM order_items WHERE id = ?',
    )
    .get(id);
assert.deepEqual(
  line(discountedLine),
  {
    discount_amount: 10,
    offer_discount_amount: 0,
    manual_discount_amount: 10,
    offer_priced_at: '2026-07-01 10:00:00',
  },
  'a stored line discount is all manual and the line keeps its own pricing instant',
);
assert.deepEqual(
  line(plainLine),
  {
    discount_amount: null,
    offer_discount_amount: 0,
    manual_discount_amount: 0,
    offer_priced_at: '2026-07-01 10:01:00',
  },
  'a line without a discount gets a zero manual part',
);

const offerSettings = () =>
  Object.fromEntries(
    (
      db.prepare("SELECT key, value FROM settings WHERE key LIKE 'offers^_%' ESCAPE '^'").all() as {
        key: string;
        value: string;
      }[]
    ).map((row) => [row.key, row.value]),
  );
assert.deepEqual(
  offerSettings(),
  {
    offers_enabled: 'false',
    offers_resolution: 'best_for_customer',
    offers_allow_manual_discount: 'true',
    offers_remove_requires_pin: 'true',
  },
  'offers start switched off',
);

db.prepare("UPDATE settings SET value = 'true' WHERE key = 'offers_enabled'").run();
db.prepare('UPDATE order_items SET manual_discount_amount = 4 WHERE id = ?').run(discountedLine);
MIGRATIONS[offersIndex].up();
assert.equal(
  (line(discountedLine) as { manual_discount_amount: number }).manual_discount_amount,
  4,
  're-running the migration keeps the manual part it finds',
);
assert.equal(offerSettings().offers_enabled, 'true', 're-running keeps an operator setting');

for (const table of [
  'offers',
  'offer_revisions',
  'order_item_offers',
  'offer_coupons',
  'offer_daily_usage',
]) {
  assert.equal(
    (db.prepare('SELECT COUNT(*) AS c FROM ' + table).get() as { c: number }).c,
    0,
    `${table} starts empty`,
  );
}
assert.deepEqual(runHealthCheck().findings, [], 'the upgraded schema matches a fresh install');

closeDatabase();
fs.rmSync(testDir, { recursive: true, force: true });
console.log('migration v121 offers: all assertions passed');
process.exit(0);
