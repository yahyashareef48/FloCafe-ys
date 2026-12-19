/**
 * GET /api/offers/stats: per-offer performance from retained order data.
 *
 * Covers the full route table (the stats router must answer ahead of the offers
 * router's `/:id`), the reports.view gate, date validation, the daily export's
 * line filter and split allocation, net sales, and the store-local hour split.
 *
 * Usage: node tests/run-electron-node-test.cjs tests/offer-stats.test.ts
 */

const Module = require('module');
const originalLoad = Module._load;
const fs = require('fs');
const os = require('os');
const path = require('path');
const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flo-offer-stats-'));

Module._load = function (request: string, parent: unknown, isMain: boolean) {
  if (request === 'electron') {
    return { app: { isPackaged: true, getPath: () => testDir, getVersion: () => 'test' } };
  }
  return originalLoad.apply(this, arguments as any);
};

const jwt = require('jsonwebtoken');
const {
  initTestDb,
  createApp,
  startServer,
  seedOwnerUser,
  assertOrThrow,
  assertEqualOrThrow,
  getResults,
  closeDatabase,
  now,
} = require('./helpers/test-setup');
const { registerRoutes } = require('../main/routes/index');
const { getJWTSecret } = require('../main/routes/auth');

function dbTimestamp(date: Date): string {
  return date.toISOString().replace('T', ' ').replace(/\..*$/, '');
}

async function main() {
  console.log('GET /api/offers/stats');
  console.log('='.repeat(64));

  const db = initTestDb();
  const { authHeader } = seedOwnerUser(db);
  db.prepare(
    `INSERT INTO users (id, name, email, password, role, is_active, created_at, updated_at)
     VALUES ('cashier-stats', 'Cashier', 'cashier-stats@test.local', 'hash', 'cashier', 1, ?, ?)`,
  ).run(now(), now());
  const cashierHeader = {
    Authorization: `Bearer ${jwt.sign(
      { userId: 'cashier-stats', email: 'cashier-stats@test.local', role: 'cashier' },
      getJWTSecret(),
      { expiresIn: '1h' },
    )}`,
  };
  const app = createApp({});
  registerRoutes(app);
  const { baseUrl, server } = await startServer(app);

  const insertOrder = db.prepare(`
    INSERT INTO orders (order_number, user_id, type, status, subtotal, total, created_at, updated_at, completed_at)
    VALUES (?, 'owner-test-001', 'takeaway', 'completed', ?, ?, ?, ?, ?)
  `);
  const insertItem = db.prepare(`
    INSERT INTO order_items (order_id, product_id, product_name, quantity, unit_price, subtotal,
      discount_amount, offer_discount_amount, manual_discount_amount, tax_amount, total, status, created_at, updated_at)
    VALUES (?, 'prod-stats', 'Latte', ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)
  `);
  const insertAllocation = db.prepare(`
    INSERT INTO order_item_offers (order_item_id, order_id, offer_id, offer_revision, offer_name, amount, free_qty)
    VALUES (?, ?, ?, 1, ?, ?, 0)
  `);
  const insertBill = db.prepare(`
    INSERT INTO bills (bill_number, order_id, subtotal, total, paid_amount, balance, payment_status,
      payment_details, paid_at, offer_discount_amount, split_group_id, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, 0, 'paid', ?, ?, ?, ?, ?, ?)
  `);

  function seedOrder(opts: {
    number: string;
    paidAt: string;
    qty: number;
    gross: number;
    offer: number;
    manual?: number;
    status?: string;
    splitChecks?: number;
  }) {
    const manual = opts.manual ?? 0;
    const net = opts.gross - opts.offer - manual;
    const orderId = Number(
      insertOrder.run(opts.number, net, net, opts.paidAt, opts.paidAt, opts.paidAt).lastInsertRowid,
    );
    const itemId = Number(
      insertItem.run(
        orderId,
        opts.qty,
        opts.gross / opts.qty,
        net,
        opts.offer + manual,
        opts.offer,
        manual,
        net,
        opts.status ?? 'ready',
        opts.paidAt,
        opts.paidAt,
      ).lastInsertRowid,
    );
    insertAllocation.run(itemId, orderId, 'offer-happy', 'Happy hour', opts.offer);
    const checks = opts.splitChecks ?? 1;
    for (let index = 0; index < checks; index++) {
      const amount = net / checks;
      const billId = Number(
        insertBill.run(
          `${opts.number}-${index}`,
          orderId,
          amount,
          amount,
          amount,
          JSON.stringify([{ method: 'cash', amount, timestamp: opts.paidAt }]),
          opts.paidAt,
          opts.offer / checks,
          checks > 1 ? `${opts.number}-split` : null,
          opts.paidAt,
          opts.paidAt,
        ).lastInsertRowid,
      );
      if (checks > 1) {
        db.prepare(
          'INSERT INTO bill_items (bill_id, order_item_id, quantity) VALUES (?, ?, ?)',
        ).run(billId, itemId, opts.qty / checks);
      }
    }
  }

  // Store timezone is Asia/Kolkata (UTC+05:30) in the test defaults.
  const at = (iso: string) => dbTimestamp(new Date(iso));
  seedOrder({
    number: 'S-1',
    paidAt: at('2026-09-20T04:30:00Z'),
    qty: 2,
    gross: 20,
    offer: 4,
    manual: 1,
  });
  seedOrder({
    number: 'S-2',
    paidAt: at('2026-09-21T12:30:00Z'),
    qty: 2,
    gross: 20,
    offer: 4,
    splitChecks: 2,
  });
  seedOrder({
    number: 'S-ADJ',
    paidAt: at('2026-09-21T12:30:00Z'),
    qty: 1,
    gross: 10,
    offer: 9,
    status: 'void_adjustment',
  });
  seedOrder({ number: 'S-LATER', paidAt: at('2026-09-22T06:30:00Z'), qty: 1, gross: 10, offer: 3 });

  const stats = (query: string, headers: Record<string, string> = authHeader) =>
    fetch(`${baseUrl}/api/offers/stats${query}`, { headers });

  try {
    console.log('\n─── Access and validation ───');
    assertEqualOrThrow((await stats('', {})).status, 401, 'unauthenticated → 401');
    assertEqualOrThrow(
      (await stats('?from=2026-09-20', cashierHeader)).status,
      403,
      'cashier without reports.view → 403',
    );
    assertEqualOrThrow((await stats('?from=20-09-2026')).status, 400, 'malformed date → 400');
    assertEqualOrThrow(
      (await stats('?from=2026-09-21&to=2026-09-20')).status,
      400,
      'from after to → 400',
    );
    assertEqualOrThrow(
      (await stats('?from=2025-01-01&to=2026-09-20')).status,
      400,
      'a range over 366 days → 400',
    );

    console.log('\n─── Totals ───');
    const res = await stats('?from=2026-09-20&to=2026-09-21');
    assertEqualOrThrow(res.status, 200, 'stats answer through the full route table');
    const body = await res.json();
    assertEqualOrThrow(body.from, '2026-09-20', 'echoes from');
    assertEqualOrThrow(body.to, '2026-09-21', 'echoes to');
    assertEqualOrThrow(body.offers.length, 1, 'one offer in the range');
    const [happy] = body.offers;
    assertEqualOrThrow(happy.offer_id, 'offer-happy', 'offer id');
    assertEqualOrThrow(happy.name, 'Happy hour', 'offer name');
    assertEqualOrThrow(happy.applications, 2, 'applied on 2 orders (split checks count once)');
    assertEqualOrThrow(happy.units, 4, 'units: 2 + split 1 + 1; the adjustment row is left out');
    assertEqualOrThrow(happy.discount, 8, 'discount: 4 + split 2 + 2');
    assertEqualOrThrow(happy.net_sales, 31, 'net sales of the discounted lines: 15 + 8 + 8');
    assertEqualOrThrow(happy.by_hour.length, 24, 'by_hour has 24 slots');
    assertEqualOrThrow(happy.by_hour[10], 4, '04:30Z is 10:00 in the store');
    assertEqualOrThrow(happy.by_hour[18], 4, '12:30Z is 18:00 in the store');
    assertOrThrow(
      happy.by_hour.reduce((sum: number, value: number) => sum + value, 0) === happy.discount,
      'by_hour sums to the discount',
    );

    const later = await (await stats('?from=2026-09-22')).json();
    assertEqualOrThrow(later.to, '2026-09-22', 'to defaults to from');
    assertEqualOrThrow(later.offers[0]?.discount, 3, 'a single day reads only that day');
    const empty = await (await stats('?from=2026-09-23&to=2026-09-23')).json();
    assertEqualOrThrow(empty.offers.length, 0, 'a day without offer sales is empty');
  } finally {
    server.close();
    closeDatabase();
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
