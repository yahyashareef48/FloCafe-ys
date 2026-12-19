/**
 * Coupon codes, customer offers, daily caps, cashback boosts, payment-method offers, the clock
 * guard and offer stats, through the real Express routes.
 */
const Module = require('module');
const originalLoad = Module._load;
const fs = require('fs');
const os = require('os');
const path = require('path');
const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flo-offers-extras-'));
Module._load = function (request: string, parent: unknown, isMain: boolean) {
  if (request === 'electron')
    return { app: { isPackaged: true, getPath: () => testDir, getVersion: () => 'test' } };
  return originalLoad.apply(this, arguments as any);
};

process.env.JWT_SECRET = 'test-secret-offers-extras';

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
const jwt = require('jsonwebtoken');
const { setClockForTests, now } = require('../main/services/clock');
const { orderRoutes, resetPinRateLimitForTests } = require('../main/routes/orders');
const { offerRoutes } = require('../main/routes/offers');
const { settingsRoutes } = require('../main/routes/settings');
const { billRoutes } = require('../main/routes/bills');
const { refundRoutes } = require('../main/routes/refunds');
const { getJWTSecret } = require('../main/routes/auth');

type Call = (
  method: string,
  urlPath: string,
  body?: unknown,
  headers?: Record<string, string>,
) => Promise<{ status: number; data: any }>;

interface Ctx {
  call: Call;
  baseUrl: string;
  db: any;
  managerId: string;
  ownerHeader: Record<string, string>;
  cashierHeader: Record<string, string>;
  serverHeader: Record<string, string>;
}

/** The UTC instant of a store-local (Asia/Kolkata, UTC+05:30) wall-clock time. */
function kolkata(time: string, date = '2026-06-05'): string {
  const [hour, minute, second = '0'] = time.split(':');
  const [year, month, day] = date.split('-').map(Number);
  return new Date(
    Date.UTC(year, month - 1, day, Number(hour), Number(minute), Number(second)) - 330 * 60_000,
  ).toISOString();
}
const clockAt = (time: string, date?: string) => setClockForTests(kolkata(time, date));

const coffee = (quantity = 1) => ({ product_id: 'prod-coffee', quantity });
const burger = (quantity = 1) => ({ product_id: 'prod-burger', quantity });

async function createOffer(ctx: Ctx, definition: Record<string, unknown>) {
  const response = await ctx.call('POST', '/api/offers', { definition });
  assert.equal(response.status, 201, JSON.stringify(response.data));
  return response.data.offer.id as string;
}

async function pauseOffer(ctx: Ctx, id: string) {
  assert.equal((await ctx.call('POST', `/api/offers/${id}/pause`)).status, 200);
}

async function createdOrder(ctx: Ctx, items: unknown[], extra: Record<string, unknown> = {}) {
  const response = await ctx.call('POST', '/api/orders', { type: 'takeaway', items, ...extra });
  assert.equal(response.status, 201, JSON.stringify(response.data));
  return response.data.order;
}

async function payBill(ctx: Ctx, orderId: number, method = 'cash') {
  const bill = await ctx.call('POST', '/api/bills/generate', { order_id: orderId });
  assert.ok([200, 201].includes(bill.status), JSON.stringify(bill.data));
  const paid = await ctx.call('POST', `/api/bills/${bill.data.bill.id}/payment`, {
    method,
    amount: null,
  });
  assert.equal(paid.status, 200, JSON.stringify(paid.data));
  return bill.data.bill.id as number;
}

async function refundWholeBill(ctx: Ctx, orderId: number, billId: number) {
  const lines = ctx.db
    .prepare("SELECT id FROM order_items WHERE order_id = ? AND status != 'cancelled'")
    .all(orderId) as { id: number }[];
  ctx.db
    .prepare("UPDATE order_items SET status = 'ready' WHERE order_id = ? AND status != 'cancelled'")
    .run(orderId);
  // The refund window reads the wall clock, not the pinned one.
  ctx.db
    .prepare('UPDATE orders SET created_at = ? WHERE id = ?')
    .run(new Date().toISOString().replace('T', ' ').replace(/\..*$/, ''), orderId);
  for (const line of lines) {
    const refund = await ctx.call('POST', '/api/refunds', {
      bill_id: billId,
      order_item_id: line.id,
      method: 'cash',
      override_pin: '1234',
      manager_id: ctx.managerId,
    });
    assert.equal(refund.status, 201, JSON.stringify(refund.data));
  }
  assert.equal(
    ctx.db.prepare('SELECT payment_status FROM bills WHERE id = ?').get(billId).payment_status,
    'refunded',
  );
}

function usesCount(db: any, code: string): number {
  return db.prepare('SELECT uses_count FROM offer_coupons WHERE code = ?').get(code).uses_count;
}

function auditActions(db: any, orderId: number, prefix: string) {
  return db
    .prepare(
      'SELECT action, details_json FROM order_audit_log WHERE order_id = ? AND action LIKE ? ORDER BY id',
    )
    .all(orderId, `${prefix}%`) as { action: string; details_json: string }[];
}

const couponBurger = {
  kind: 'item_discount',
  name: 'Burger code',
  activation: 'coupon',
  targets: { productIds: ['prod-burger'] },
  params: { mode: 'percent', value: 10, applyToAddons: false },
};

async function couponCodes(ctx: Ctx) {
  console.log('\n1. Coupon codes: managing codes, the quote and open orders');
  const { call, db } = ctx;
  const offOrder = await call('POST', '/api/orders', {
    type: 'takeaway',
    items: [burger(1)],
    offer_selections: { coupon_codes: ['ANY'] },
  });
  assert.equal(offOrder.status, 201, JSON.stringify(offOrder.data));
  assert.equal(offOrder.data.rejected_coupons, undefined, 'offers off reports nothing');
  assert.equal(offOrder.data.order.total, 200);
  const offApply = await call('POST', `/api/orders/${offOrder.data.order.id}/coupons`, {
    code: 'ANY',
  });
  assert.equal(offApply.status, 400);
  assert.equal(offApply.data.code, 'coupon_rejected');
  assert.equal(offApply.data.reason, 'inactive', 'offers off takes no codes');

  const enabled = await call('PUT', '/api/settings/offers', {
    offers_enabled: true,
    offers_resolution: 'best_for_customer',
    offers_allow_manual_discount: true,
    offers_remove_requires_pin: true,
  });
  assert.equal(enabled.status, 200);

  const offerId = await createOffer(ctx, couponBurger);
  const autoOffer = await createOffer(ctx, {
    kind: 'item_discount',
    name: 'Not a coupon offer',
    activation: 'manual',
    targets: { productIds: ['prod-coffee'] },
    params: { mode: 'percent', value: 5, applyToAddons: false },
  });
  const notCoupon = await call('POST', `/api/offers/${autoOffer}/coupons`, { code: 'X1' });
  assert.equal(notCoupon.status, 409);
  assert.equal(notCoupon.data.code, 'offer_not_coupon');

  const single = await call('POST', `/api/offers/${offerId}/coupons`, { code: ' save10 ' });
  assert.equal(single.status, 201, JSON.stringify(single.data));
  assert.equal(single.data.coupons.length, 1);
  assert.equal(single.data.coupons[0].code, 'SAVE10', 'codes are stored upper case');
  assert.equal(single.data.coupons[0].max_uses, null, 'no max_uses means unlimited');
  assert.equal(single.data.coupons[0].is_active, true);
  const duplicate = await call('POST', `/api/offers/${offerId}/coupons`, { code: 'Save10' });
  assert.equal(duplicate.status, 409);
  assert.equal(duplicate.data.code, 'coupon_exists', 'codes are unique without case');
  for (const body of [
    { code: 'bad code' },
    { code: 'A'.repeat(33) },
    { code: 'DATES', valid_from: '2026-06-10', valid_to: '2026-06-01' },
    { code: 'DATES', valid_to: '06/10/2026' },
    { code: 'USES', max_uses: 0 },
    { batch: { count: 0 } },
    { batch: { count: 1001 } },
    { batch: { count: 2, prefix: 'P'.repeat(17) } },
  ]) {
    const invalid = await call('POST', `/api/offers/${offerId}/coupons`, body);
    assert.equal(invalid.status, 400, JSON.stringify(body));
    assert.equal(invalid.data.code, 'invalid_coupon');
  }
  const batch = await call('POST', `/api/offers/${offerId}/coupons`, {
    batch: { count: 3, prefix: 'vip-' },
  });
  assert.equal(batch.status, 201, JSON.stringify(batch.data));
  assert.equal(batch.data.coupons.length, 3, 'a batch returns only the codes it made');
  for (const coupon of batch.data.coupons) {
    assert.match(coupon.code, /^VIP-[A-Z2-9]{8}$/);
    assert.equal(coupon.max_uses, 1, 'batch codes are single-use by default');
    assert.equal(coupon.batch_id, batch.data.coupons[0].batch_id);
  }
  for (const body of [
    { code: 'OLD', valid_to: '2026-06-04' },
    { code: 'SOON', valid_from: '2026-06-06' },
    { code: 'OFF' },
    { code: 'ONCE', max_uses: 1 },
  ]) {
    assert.equal((await call('POST', `/api/offers/${offerId}/coupons`, body)).status, 201);
  }
  const listed = await call('GET', `/api/offers/${offerId}/coupons`);
  assert.equal(listed.status, 200);
  assert.equal(listed.data.coupons.length, 8);
  const csv = await (globalThis as any).fetch(`${ctx.baseUrl}/api/offers/${offerId}/coupons.csv`, {
    headers: ctx.ownerHeader,
  });
  assert.equal(csv.status, 200);
  assert.match(csv.headers.get('content-type'), /^text\/csv/);
  const csvLines = (await csv.text()).trim().split('\r\n');
  assert.equal(
    csvLines[0],
    'code,max_uses,uses_count,valid_from,valid_to,is_active,batch_id,created_at',
  );
  assert.equal(csvLines.length, 9);
  assert.ok(csvLines.some((line: string) => line.startsWith('OLD,,0,,2026-06-04,1,,')));
  const cashierList = await call(
    'GET',
    `/api/offers/${offerId}/coupons`,
    undefined,
    ctx.cashierHeader,
  );
  assert.equal(cashierList.status, 403, 'managing codes takes offers.manage');

  const deactivated = await call('PATCH', '/api/offers/coupons/off', { is_active: false });
  assert.equal(deactivated.status, 200, JSON.stringify(deactivated.data));
  assert.equal(deactivated.data.coupon.is_active, false);
  assert.equal((await call('PATCH', '/api/offers/coupons/OFF', { is_active: 'no' })).status, 400);
  const missing = await call('PATCH', '/api/offers/coupons/NOPE', { is_active: false });
  assert.equal(missing.status, 404);
  assert.equal(missing.data.code, 'coupon_not_found');

  clockAt('12:00');
  const quote = async (items: unknown[], codes: string[]) => {
    const response = await call('POST', '/api/offers/quote', {
      type: 'takeaway',
      items,
      offer_selections: { coupon_codes: codes },
    });
    assert.equal(response.status, 200, JSON.stringify(response.data));
    return response.data;
  };
  const plain = await quote([burger(2)], []);
  assert.equal(plain.offer_discount, 0, 'a coupon offer needs its code');
  const withCode = await quote([burger(2)], ['save10']);
  assert.equal(withCode.offer_discount, 40);
  assert.deepEqual(
    withCode.applied.map((entry: { offer_id: string }) => entry.offer_id),
    [offerId],
  );
  assert.deepEqual(withCode.rejected_coupons, []);
  const rejected = await quote([burger(1)], ['NOPE', 'OLD', 'SOON', 'OFF']);
  assert.equal(rejected.offer_discount, 0);
  assert.deepEqual(rejected.rejected_coupons, [
    { code: 'NOPE', reason: 'unknown' },
    { code: 'OLD', reason: 'expired' },
    { code: 'SOON', reason: 'inactive' },
    { code: 'OFF', reason: 'inactive' },
  ]);
  const unmet = await quote([coffee(1)], ['SAVE10']);
  assert.deepEqual(unmet.rejected_coupons, [{ code: 'SAVE10', reason: 'conditions_not_met' }]);

  const order = await createdOrder(ctx, [burger(1)]);
  assert.equal(order.total, 200);
  const applied = await call('POST', `/api/orders/${order.id}/coupons`, { code: 'save10' });
  assert.equal(applied.status, 200, JSON.stringify(applied.data));
  assert.equal(applied.data.order.total, 180);
  assert.deepEqual(applied.data.order.offer_selections.coupon_codes, ['SAVE10']);
  const appliedAudit = auditActions(db, order.id, 'coupon_');
  assert.equal(appliedAudit.length, 1);
  assert.equal(appliedAudit[0].action, 'coupon_applied');
  assert.deepEqual(JSON.parse(appliedAudit[0].details_json), {
    code: 'SAVE10',
    offer_id: offerId,
    name: 'Burger code',
  });
  const again = await call('POST', `/api/orders/${order.id}/coupons`, { code: 'SAVE10' });
  assert.equal(again.status, 200, 'adding a held code is a no-op');
  assert.equal(auditActions(db, order.id, 'coupon_').length, 1);
  const unknown = await call('POST', `/api/orders/${order.id}/coupons`, { code: 'nope' });
  assert.equal(unknown.status, 400);
  assert.equal(unknown.data.reason, 'unknown');
  const waiter = await call(
    'POST',
    `/api/orders/${order.id}/coupons`,
    { code: 'SAVE10' },
    ctx.serverHeader,
  );
  assert.equal(waiter.status, 403, 'applying a code takes orders.coupon.apply');

  const coffeeOrder = await createdOrder(ctx, [coffee(1)]);
  const notMet = await call('POST', `/api/orders/${coffeeOrder.id}/coupons`, { code: 'SAVE10' });
  assert.equal(notMet.status, 400);
  assert.equal(notMet.data.reason, 'conditions_not_met');
  assert.equal(
    db.prepare('SELECT offers_snapshot_json FROM orders WHERE id = ?').get(coffeeOrder.id)
      .offers_snapshot_json,
    null,
    'a rejected code leaves the order as it was',
  );

  const removed = await call('DELETE', `/api/orders/${order.id}/coupons/save10`);
  assert.equal(removed.status, 200, JSON.stringify(removed.data));
  assert.equal(removed.data.order.total, 200);
  assert.deepEqual(removed.data.order.offer_selections.coupon_codes, []);
  assert.deepEqual(
    auditActions(db, order.id, 'coupon_').map((row) => row.action),
    ['coupon_applied', 'coupon_removed'],
  );

  const createBody = {
    type: 'takeaway',
    items: [burger(1)],
    offer_selections: { coupon_codes: ['save10', 'NOPE'] },
  };
  const createHeaders = { ...ctx.ownerHeader, 'Idempotency-Key': 'coupon-create-1' };
  const withCodes = await call('POST', '/api/orders', createBody, createHeaders);
  assert.equal(withCodes.status, 201, JSON.stringify(withCodes.data));
  assert.equal(withCodes.data.order.total, 180);
  assert.deepEqual(withCodes.data.rejected_coupons, [{ code: 'NOPE', reason: 'unknown' }]);
  assert.deepEqual(withCodes.data.order.offer_selections.coupon_codes, ['SAVE10']);
  const replay = await call('POST', '/api/orders', createBody, createHeaders);
  assert.equal(replay.status, 200);
  assert.deepEqual(replay.data.rejected_coupons, withCodes.data.rejected_coupons);
  const changedCodes = await call(
    'POST',
    '/api/orders',
    { ...createBody, offer_selections: { coupon_codes: ['SAVE10'] } },
    createHeaders,
  );
  assert.equal(changedCodes.status, 409, 'the codes are part of the replay identity');
  const waiterCreate = await call(
    'POST',
    '/api/orders',
    { ...createBody, offer_selections: { coupon_codes: ['SAVE10'] } },
    ctx.serverHeader,
  );
  assert.equal(waiterCreate.status, 403, 'codes on a new order take orders.coupon.apply');

  const added = await call('POST', `/api/orders/${coffeeOrder.id}/items`, {
    items: [burger(1)],
    offer_selections: { coupon_codes: ['SAVE10', 'OLD'] },
  });
  assert.equal(added.status, 200, JSON.stringify(added.data));
  assert.deepEqual(added.data.rejected_coupons, [{ code: 'OLD', reason: 'expired' }]);
  assert.equal(added.data.order.total, 280);

  console.log('   a capped code is reserved by the open order that holds it');
  const first = await createdOrder(ctx, [burger(1)], {
    offer_selections: { coupon_codes: ['ONCE'] },
  });
  assert.equal(first.total, 180);
  const second = await createdOrder(ctx, [burger(1)]);
  const taken = await call('POST', `/api/orders/${second.id}/coupons`, { code: 'ONCE' });
  assert.equal(taken.status, 400);
  assert.equal(taken.data.reason, 'used_up');
  assert.deepEqual((await quote([burger(1)], ['ONCE'])).rejected_coupons, [
    { code: 'ONCE', reason: 'used_up' },
  ]);
  const reapply = await call('POST', `/api/orders/${first.id}/coupons`, { code: 'ONCE' });
  assert.equal(reapply.status, 200, 'the holder is not blocked by its own reservation');

  assert.equal(usesCount(db, 'ONCE'), 0);
  const firstBill = await payBill(ctx, first.id);
  assert.equal(usesCount(db, 'ONCE'), 1, 'a use is counted when the bill is paid');
  assert.equal(usesCount(db, 'SAVE10'), 0);
  const savedBill = await payBill(ctx, withCodes.data.order.id);
  assert.equal(usesCount(db, 'SAVE10'), 1);
  const regenerate = await call('POST', '/api/bills/generate', { order_id: first.id });
  assert.ok([200, 201, 409].includes(regenerate.status));
  assert.equal(usesCount(db, 'ONCE'), 1, 'a paid order counts once');
  assert.equal(
    (await call('POST', `/api/orders/${second.id}/coupons`, { code: 'ONCE' })).data.reason,
    'used_up',
  );

  await refundWholeBill(ctx, first.id, firstBill);
  assert.equal(usesCount(db, 'ONCE'), 0, 'a full refund gives the use back');
  const freed = await call('POST', `/api/orders/${second.id}/coupons`, { code: 'ONCE' });
  assert.equal(freed.status, 200, JSON.stringify(freed.data));
  assert.equal(freed.data.order.total, 180);
  await refundWholeBill(ctx, withCodes.data.order.id, savedBill);
  assert.equal(usesCount(db, 'SAVE10'), 0);

  db.prepare('UPDATE offer_coupons SET uses_count = 1 WHERE code = ?').run('ONCE');
  await payBill(ctx, second.id);
  assert.equal(usesCount(db, 'ONCE'), 1, 'the count never passes max_uses');
  assert.equal(auditActions(db, second.id, 'coupon_cap_exceeded').length, 1);

  await pauseOffer(ctx, offerId);
  await pauseOffer(ctx, autoOffer);
}

async function main() {
  resetPinRateLimitForTests();
  const db = initTestDb();
  for (const [key, value] of [
    ['require_open_shift', 'false'],
    ['discount_mode', 'both'],
    ['discount_requires_approval', 'false'],
  ]) {
    db.prepare(
      `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    ).run(key, value, now());
  }
  const owner = seedOwnerUser(db);
  const manager = seedManagerUser(db);
  const staffHeader = (id: string, role: string) => {
    db.prepare(
      `INSERT INTO users (id, name, email, password, role, is_active, created_at, updated_at)
       VALUES (?, ?, ?, 'x', ?, 1, ?, ?)`,
    ).run(id, id, `${id}@test.local`, role, now(), now());
    const token = jwt.sign({ userId: id, email: `${id}@test.local`, role }, getJWTSecret(), {
      expiresIn: '1h',
    });
    return { Authorization: `Bearer ${token}` };
  };
  seedCategory(db, 'cat-drinks', 'Drinks');
  seedCategory(db, 'cat-food', 'Food');
  seedProduct(db, 'prod-coffee', 'cat-drinks', 'Coffee', 100);
  seedProduct(db, 'prod-burger', 'cat-food', 'Burger', 200);
  const { baseUrl, server } = await startServer(
    createApp({
      '/api/orders': orderRoutes,
      '/api/offers': offerRoutes,
      '/api/settings': settingsRoutes,
      '/api/bills': billRoutes,
      '/api/refunds': refundRoutes,
    }),
  );
  const call: Call = (method, urlPath, body, headers) =>
    api(baseUrl, urlPath, { method, body, headers: headers ?? owner.authHeader });

  try {
    setClockForTests(kolkata('11:00'));
    const ctx: Ctx = {
      call,
      baseUrl,
      db,
      managerId: manager.userId,
      ownerHeader: owner.authHeader,
      cashierHeader: staffHeader('cashier-extras', 'cashier'),
      serverHeader: staffHeader('server-extras', 'server'),
    };
    await couponCodes(ctx);
    console.log('\nAll offers extras API checks passed');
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
