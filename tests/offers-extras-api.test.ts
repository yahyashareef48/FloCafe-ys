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
  getDatabase,
  seedOwnerUser,
  seedManagerUser,
  seedCategory,
  seedProduct,
  seedTable,
} = require('./helpers/test-setup');
const jwt = require('jsonwebtoken');
const { setClockForTests, now } = require('../main/services/clock');
const { orderRoutes, resetPinRateLimitForTests } = require('../main/routes/orders');
const { offerRoutes } = require('../main/routes/offers');
const { settingsRoutes } = require('../main/routes/settings');
const { billRoutes } = require('../main/routes/bills');
const { refundRoutes } = require('../main/routes/refunds');
const { customerRoutes } = require('../main/routes/customers');
const { registerRoutes } = require('../main/routes');
const { getJWTSecret } = require('../main/routes/auth');

type Call = (
  method: string,
  urlPath: string,
  body?: unknown,
  headers?: Record<string, string>,
) => Promise<{ status: number; data: any }>;

interface Ctx {
  call: Call;
  /** The full route table, for routes mounted outside the route modules (customer lookups). */
  allRoutesCall: Call;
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
/** Moves the test clock; a scripted jump back is not a wound-back device clock. */
function clockAt(time: string, date?: string) {
  setClockForTests(kolkata(time, date));
  getDatabase().prepare("DELETE FROM settings WHERE key = 'offers_clock_guard_last_seen'").run();
}

const coffee = (quantity = 1) => ({ product_id: 'prod-coffee', quantity });
const burger = (quantity = 1) => ({ product_id: 'prod-burger', quantity });
const tea = (quantity = 1) => ({ product_id: 'prod-tea', quantity });
const cake = (quantity = 1) => ({ product_id: 'prod-cake', quantity });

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

function percentOff(name: string, productId: string, value: number, extra: object = {}) {
  return {
    kind: 'item_discount',
    name,
    targets: { productIds: [productId] },
    params: { mode: 'percent', value, applyToAddons: false },
    ...extra,
  };
}

async function quoteFor(ctx: Ctx, items: unknown[], customerId: string | null) {
  const response = await ctx.call('POST', '/api/offers/quote', {
    type: 'takeaway',
    customer_id: customerId,
    items,
    offer_selections: {},
  });
  assert.equal(response.status, 200, JSON.stringify(response.data));
  return response.data;
}

async function customerOffers(ctx: Ctx) {
  console.log('\n2. Customer offers: first order, every Nth visit, birthday week, tags, customers');
  const { call } = ctx;
  clockAt('12:00');
  const created = await call('POST', '/api/customers', {
    name: 'Asha',
    phone: '+919876500001',
    birthday: '06-07',
    tags: ['VIP', 'vip', ' regular '],
  });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  assert.equal(created.data.customer.birthday, '06-07');
  assert.deepEqual(created.data.customer.tags, ['VIP', 'regular'], 'tags are trimmed and deduped');
  const asha = created.data.customer.id as string;
  for (const body of [
    { birthday: '13-01' },
    { birthday: '02-30' },
    { birthday: '6-7' },
    { tags: 'vip' },
    { tags: ['ok', ''] },
  ]) {
    const invalid = await call('POST', '/api/customers', { name: 'Bad', ...body });
    assert.equal(invalid.status, 400, JSON.stringify(body));
  }
  const ben = (await call('POST', '/api/customers', { name: 'Ben', phone: '+919876500002' })).data
    .customer.id as string;
  const cleared = await call('PUT', `/api/customers/${ben}`, { birthday: '02-29', tags: ['x'] });
  assert.equal(cleared.status, 200, JSON.stringify(cleared.data));
  assert.equal(cleared.data.customer.birthday, '02-29');
  const reset = await call('PUT', `/api/customers/${ben}`, { birthday: null, tags: [] });
  assert.equal(reset.data.customer.birthday, null);
  assert.deepEqual(reset.data.customer.tags, []);
  const kept = await call('PUT', `/api/customers/${asha}`, { notes: 'likes tea' });
  assert.equal(kept.data.customer.birthday, '06-07', 'leaving the fields out keeps them');
  assert.deepEqual(kept.data.customer.tags, ['VIP', 'regular']);
  const list = await call('GET', '/api/customers');
  assert.deepEqual(list.data.data.find((row: { id: string }) => row.id === asha).tags, [
    'VIP',
    'regular',
  ]);
  const searched = await ctx.allRoutesCall('GET', '/api/customers-search?q=Asha');
  assert.equal(searched.status, 200, JSON.stringify(searched.data));
  assert.deepEqual(searched.data[0].tags, ['VIP', 'regular'], 'POS search returns a tag array');
  const looked = await ctx.allRoutesCall(
    'GET',
    `/api/crm/lookup?phone=${encodeURIComponent('+919876500001')}`,
  );
  assert.equal(looked.status, 200, JSON.stringify(looked.data));
  assert.deepEqual(looked.data.customer.tags, ['VIP', 'regular'], 'CRM lookup returns a tag array');

  const firstOrder = await createOffer(
    ctx,
    percentOff('First order coffee', 'prod-coffee', 50, { customer: { firstOrder: true } }),
  );
  assert.equal(
    (await quoteFor(ctx, [coffee(1)], null)).offer_discount,
    0,
    'walk-ins never qualify',
  );
  assert.equal((await quoteFor(ctx, [coffee(1)], asha)).offer_discount, 50);
  const firstVisit = await createdOrder(ctx, [coffee(1)], { customer_id: asha });
  assert.equal(firstVisit.total, 50);
  await payBill(ctx, firstVisit.id);
  assert.equal(
    (await quoteFor(ctx, [coffee(1)], asha)).offer_discount,
    0,
    'a paid bill makes the next order a repeat visit',
  );
  await pauseOffer(ctx, firstOrder);

  const thirdVisit = await createOffer(
    ctx,
    percentOff('Every third visit', 'prod-burger', 25, { customer: { everyNthVisit: 3 } }),
  );
  assert.equal((await quoteFor(ctx, [burger(1)], asha)).offer_discount, 0, 'visit 2 of 3');
  const unpaid = await createdOrder(ctx, [coffee(1)], { customer_id: asha });
  assert.equal(
    (await quoteFor(ctx, [burger(1)], asha)).offer_discount,
    0,
    'an unpaid order is not a visit',
  );
  await payBill(ctx, unpaid.id);
  assert.equal((await quoteFor(ctx, [burger(1)], asha)).offer_discount, 50, 'visit 3 of 3');
  const third = await createdOrder(ctx, [burger(1)], { customer_id: asha });
  assert.equal(third.total, 150, 'the order being priced is not counted as a past visit');
  await pauseOffer(ctx, thirdVisit);

  const birthday = await createOffer(
    ctx,
    percentOff('Birthday cake', 'prod-cake', 50, { customer: { birthdayWithinDays: 3 } }),
  );
  assert.equal((await quoteFor(ctx, [cake(1)], asha)).offer_discount, 40, 'two days before');
  assert.equal((await quoteFor(ctx, [cake(1)], ben)).offer_discount, 0, 'no birthday on file');
  clockAt('12:00', '2026-06-11');
  assert.equal((await quoteFor(ctx, [cake(1)], asha)).offer_discount, 0, 'four days after');
  clockAt('12:00');
  await pauseOffer(ctx, birthday);

  const tagged = await createOffer(
    ctx,
    percentOff('Regulars tea', 'prod-tea', 10, { customer: { tags: ['Regular'] } }),
  );
  const named = await createOffer(
    ctx,
    percentOff('Ben tea', 'prod-tea', 20, { customer: { customerIds: [ben] } }),
  );
  assert.equal((await quoteFor(ctx, [tea(2)], asha)).offer_discount, 10, 'tags match in any case');
  assert.equal((await quoteFor(ctx, [tea(2)], ben)).offer_discount, 20);
  const order = await createdOrder(ctx, [tea(1)], { customer_id: ben });
  assert.equal(order.total, 40);
  const toAsha = await call('PATCH', `/api/orders/${order.id}/customer`, { customer_id: asha });
  assert.equal(toAsha.status, 200, JSON.stringify(toAsha.data));
  const total = () =>
    Number(ctx.db.prepare('SELECT total FROM orders WHERE id = ?').get(order.id).total);
  assert.equal(total(), 45, 'changing the customer prices the order again');
  await call('PATCH', `/api/orders/${order.id}/customer`, { customer_id: null });
  assert.equal(total(), 50);
  await pauseOffer(ctx, tagged);
  await pauseOffer(ctx, named);
}

function dailyUsage(db: any, offerId: string, businessDate: string) {
  return db
    .prepare(
      'SELECT applications, units FROM offer_daily_usage WHERE offer_id = ? AND business_date = ?',
    )
    .get(offerId, businessDate) as { applications: number; units: number } | undefined;
}

async function dailyCaps(ctx: Ctx) {
  console.log('\n3. Daily caps count paid bills per business date');
  const { call, db } = ctx;
  clockAt('12:00');
  const invalid = await call('POST', '/api/offers', {
    definition: percentOff('Bad cap', 'prod-coffee', 50, { limits: { maxApplicationsPerDay: 0 } }),
  });
  assert.equal(invalid.status, 400);
  assert.equal(invalid.data.field, 'limits.maxApplicationsPerDay');
  const offerId = await createOffer(
    ctx,
    percentOff('First three coffees', 'prod-coffee', 50, { limits: { maxApplicationsPerDay: 3 } }),
  );
  assert.equal((await quoteFor(ctx, [coffee(2)], null)).offer_discount, 100);
  const first = await createdOrder(ctx, [coffee(2)]);
  assert.equal(first.total, 100);
  assert.equal(dailyUsage(db, offerId, '2026-06-05'), undefined, 'nothing counts before payment');
  assert.equal(
    (await quoteFor(ctx, [coffee(2)], null)).offer_discount,
    100,
    'open orders do not reserve the daily cap',
  );
  const firstBill = await payBill(ctx, first.id);
  assert.deepEqual(dailyUsage(db, offerId, '2026-06-05'), { applications: 2, units: 2 });
  assert.equal((await quoteFor(ctx, [coffee(2)], null)).offer_discount, 50, 'one left today');
  const second = await createdOrder(ctx, [coffee(2)]);
  assert.equal(second.total, 150);
  await payBill(ctx, second.id);
  assert.deepEqual(dailyUsage(db, offerId, '2026-06-05'), { applications: 3, units: 2 + 2 });
  assert.equal((await quoteFor(ctx, [coffee(1)], null)).offer_discount, 0, 'the cap is reached');

  await refundWholeBill(ctx, first.id, firstBill);
  assert.deepEqual(
    dailyUsage(db, offerId, '2026-06-05'),
    { applications: 1, units: 2 },
    'a full refund gives the day back its applications',
  );

  clockAt('12:00', '2026-06-06');
  db.prepare(
    "INSERT INTO offer_daily_usage (offer_id, business_date, units, applications) VALUES (?, '2026-05-20', 1, 1), (?, '2026-05-30', 1, 1)",
  ).run(offerId, offerId);
  const held = await createdOrder(ctx, [coffee(1)]);
  assert.equal(held.total, 50, 'a new business day starts a new count');
  const rush = await createdOrder(ctx, [coffee(3)]);
  assert.equal(rush.total, 150);
  await payBill(ctx, rush.id);
  assert.deepEqual(dailyUsage(db, offerId, '2026-06-06'), { applications: 3, units: 3 });
  assert.equal(dailyUsage(db, offerId, '2026-05-20'), undefined, 'rows older than 7 days go');
  assert.ok(dailyUsage(db, offerId, '2026-05-30'), 'the last 7 days are kept');
  const more = await call('POST', `/api/orders/${held.id}/items`, { items: [coffee(1)] });
  assert.equal(more.status, 200, JSON.stringify(more.data));
  assert.equal(more.data.order.total, 150, 'an open order keeps the applications it holds');
  await pauseOffer(ctx, offerId);
}

function cashbackCredit(db: any, billId: number): number {
  return Number(
    db
      .prepare(
        "SELECT COALESCE(SUM(amount), 0) AS n FROM loyalty_ledger WHERE bill_id = ? AND type = 'credit'",
      )
      .get(billId).n,
  );
}

async function cashbackBoost(ctx: Ctx) {
  console.log('\n4. Cashback boosts add to the earned percent on boosted lines');
  const { call, db } = ctx;
  clockAt('12:00', '2026-06-07');
  for (const [key, value] of [
    ['loyalty_enabled', 'true'],
    ['global_cashback_percent', '0'],
  ]) {
    db.prepare(
      `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    ).run(key, value, now());
  }
  db.prepare("UPDATE products SET cb_percent = 10 WHERE id = 'prod-cake'").run();
  const customer = (
    await call('POST', '/api/customers', { name: 'Chandra', phone: '+919876500003' })
  ).data.customer.id as string;
  const plain = await createdOrder(ctx, [cake(1)], { customer_id: customer });
  assert.equal(cashbackCredit(db, await payBill(ctx, plain.id)), 8, '10% of 80');

  const boost = await createOffer(ctx, {
    kind: 'cashback_boost',
    name: 'Double cashback',
    targets: { productIds: ['prod-cake'] },
    params: { extraPercent: 10 },
  });
  const boosted = await createdOrder(ctx, [cake(1), burger(1)], { customer_id: customer });
  assert.equal(boosted.total, 280, 'a boost changes no price');
  assert.equal(cashbackCredit(db, await payBill(ctx, boosted.id)), 16, '20% of 80, 0% of 200');

  const partial = await createdOrder(ctx, [cake(1)], { customer_id: customer });
  const bill = await call('POST', '/api/bills/generate', { order_id: partial.id });
  const first = await call('POST', `/api/bills/${bill.data.bill.id}/payment`, {
    method: 'cash',
    amount: 30,
  });
  assert.equal(first.status, 200, JSON.stringify(first.data));
  const added = await call('POST', `/api/orders/${partial.id}/items`, { items: [coffee(1)] });
  assert.equal(added.status, 200, JSON.stringify(added.data));
  const rest = await call('POST', `/api/bills/${bill.data.bill.id}/payment`, {
    method: 'cash',
    amount: null,
  });
  assert.equal(rest.status, 200, JSON.stringify(rest.data));
  assert.equal(
    cashbackCredit(db, bill.data.bill.id),
    16,
    'a line priced before the first payment keeps its boost',
  );
  await pauseOffer(ctx, boost);
}

async function paymentMethodOffers(ctx: Ctx) {
  console.log('\n5. Payment-method offers price the bill for one tender before payment');
  const { call, db } = ctx;
  clockAt('12:00', '2026-06-08');
  db.prepare(
    "INSERT INTO payment_methods (name, is_active, sort_order, created_at, updated_at) VALUES ('UPI', 1, 1, ?, ?) ON CONFLICT(name) DO UPDATE SET is_active = 1",
  ).run(now(), now());
  const offerId = await createOffer(
    ctx,
    percentOff('Card burger', 'prod-burger', 10, { paymentMethods: ['card', 'UPI'] }),
  );
  assert.equal(
    (await quoteFor(ctx, [burger(1)], null)).offer_discount,
    0,
    'no tender is chosen in a cart',
  );
  const order = await createdOrder(ctx, [burger(1)]);
  assert.equal(order.total, 200);
  const generated = await call('POST', '/api/bills/generate', { order_id: order.id });
  const billId = generated.data.bill.id as number;
  const setMethod = (id: number, method: unknown) =>
    call('PUT', `/api/bills/${id}/payment-method`, { method });

  const unknown = await setMethod(billId, 'bitcoin');
  assert.equal(unknown.status, 400);
  assert.equal(unknown.data.code, 'payment_method_unavailable');
  const card = await setMethod(billId, 'Card');
  assert.equal(card.status, 200, JSON.stringify(card.data));
  assert.equal(card.data.payment_method, 'card');
  const pricedOrder = await call('GET', `/api/orders/${order.id}`);
  assert.equal(
    pricedOrder.data.order.offer_selections.payment_method,
    'card',
    'the order payload names the chosen tender',
  );
  assert.equal(card.data.bill.total, 180, 'the bill is priced for the chosen tender');
  assert.equal(
    Number(db.prepare('SELECT total FROM orders WHERE id = ?').get(order.id).total),
    180,
  );
  const cash = await call('POST', `/api/bills/${billId}/payment`, { method: 'cash', amount: null });
  assert.equal(cash.status, 409, JSON.stringify(cash.data));
  assert.equal(cash.data.code, 'offer_payment_method_mismatch');
  assert.equal(cash.data.offer_payment_method, 'card', 'the refusal names the tender to take');
  const mixed = await call('POST', `/api/bills/${billId}/payments`, {
    payments: [
      { method: 'card', amount: 100, transaction_id: 'T-MIXED-1' },
      { method: 'cash', amount: 80 },
    ],
  });
  assert.equal(mixed.status, 409, JSON.stringify(mixed.data));
  assert.equal(mixed.data.code, 'offer_payment_method_mismatch', 'mixed tenders are refused');
  const partial = await call('POST', `/api/bills/${billId}/payment`, {
    method: 'card',
    amount: 100,
    transaction_id: 'T-PART-1',
  });
  assert.equal(partial.status, 409, JSON.stringify(partial.data));
  assert.equal(partial.data.code, 'offer_payment_partial');
  assert.equal(partial.data.offer_payment_method, 'card');
  assert.equal(
    Number(db.prepare('SELECT paid_amount FROM bills WHERE id = ?').get(billId).paid_amount || 0),
    0,
    'a refused tender records nothing',
  );
  const paid = await call('POST', `/api/bills/${billId}/payment`, {
    method: 'card',
    amount: null,
    transaction_id: 'T-FULL-1',
  });
  assert.equal(paid.status, 200, JSON.stringify(paid.data));
  assert.equal(paid.data.bill.payment_status, 'paid');
  assert.equal(paid.data.bill.paid_amount, 180);
  const afterPaid = await setMethod(billId, null);
  assert.equal(afterPaid.status, 409);
  assert.equal(afterPaid.data.code, 'bill_already_paid');

  const custom = await createdOrder(ctx, [burger(1)]);
  const customBill = (await call('POST', '/api/bills/generate', { order_id: custom.id })).data.bill
    .id as number;
  assert.equal((await setMethod(customBill, 'upi')).data.bill.total, 180, 'custom methods by name');
  assert.equal((await setMethod(customBill, null)).data.bill.total, 200, 'null clears the choice');
  assert.equal(
    (await call('GET', `/api/orders/${custom.id}`)).data.order.offer_selections.payment_method,
    null,
  );
  assert.equal((await setMethod(customBill, 'UPI')).data.bill.total, 180);
  const upi = await call('POST', `/api/bills/${customBill}/payment`, {
    method: 'upi',
    amount: null,
  });
  assert.equal(upi.status, 200, JSON.stringify(upi.data));

  const taken = await createdOrder(ctx, [burger(1)]);
  const takenBill = (await call('POST', '/api/bills/generate', { order_id: taken.id })).data.bill
    .id as number;
  assert.equal(
    (await call('POST', `/api/bills/${takenBill}/payment`, { method: 'cash', amount: 50 })).status,
    200,
  );
  const late = await setMethod(takenBill, 'card');
  assert.equal(late.status, 409, 'a bill that has taken money keeps its price');
  assert.equal(late.data.code, 'below_collected_funds');
  assert.equal(
    (await call('POST', `/api/bills/${takenBill}/payment`, { method: 'cash', amount: null }))
      .status,
    200,
  );
  const methodAudit = db
    .prepare("SELECT COUNT(*) AS n FROM order_audit_log WHERE action = 'offer_payment_method_set'")
    .get().n;
  assert.equal(methodAudit, 4);
  await pauseOffer(ctx, offerId);

  console.log('   a bill a tender offer brings to zero settles only in that tender');
  const freeCake = await createOffer(
    ctx,
    percentOff('Free cake by card', 'prod-cake', 100, { paymentMethods: ['card'] }),
  );
  const billStatus = (id: number) =>
    db.prepare('SELECT payment_status, paid_amount FROM bills WHERE id = ?').get(id);
  const zero = await createdOrder(ctx, [cake(1)]);
  const zeroBill = (await call('POST', '/api/bills/generate', { order_id: zero.id })).data.bill
    .id as number;
  const zeroCard = await setMethod(zeroBill, 'card');
  assert.equal(zeroCard.data.bill.total, 0, JSON.stringify(zeroCard.data));
  assert.equal(zeroCard.data.bill.payment_status, 'unpaid', 'choosing the tender closes nothing');
  const zeroCash = await call('POST', `/api/bills/${zeroBill}/payment`, {
    method: 'cash',
    amount: null,
  });
  assert.equal(zeroCash.status, 409, JSON.stringify(zeroCash.data));
  assert.equal(zeroCash.data.code, 'offer_payment_method_mismatch');
  const zeroCashBatch = await call('POST', `/api/bills/${zeroBill}/payments`, {
    payments: [{ method: 'cash', amount: 0 }],
  });
  assert.equal(zeroCashBatch.status, 409, JSON.stringify(zeroCashBatch.data));
  assert.equal(zeroCashBatch.data.code, 'offer_payment_method_mismatch');
  assert.equal(billStatus(zeroBill).payment_status, 'unpaid', 'a refused tender settles nothing');
  db.prepare(
    "INSERT INTO settings (key, value, updated_at) VALUES ('card_transaction_id_required', 'true', ?) ON CONFLICT(key) DO UPDATE SET value = 'true'",
  ).run(now());
  const zeroSettled = await call('POST', `/api/bills/${zeroBill}/payments`, {
    payments: [{ method: 'card', amount: 0 }],
  });
  db.prepare("DELETE FROM settings WHERE key = 'card_transaction_id_required'").run();
  assert.equal(zeroSettled.status, 200, JSON.stringify(zeroSettled.data));
  assert.equal(
    zeroSettled.data.bill.payment_status,
    'paid',
    'nothing to charge needs no card slip',
  );
  assert.equal(Number(zeroSettled.data.bill.paid_amount || 0), 0);

  const table = 'table-zero-tender';
  seedTable(db, table, 91);
  const shared = await createdOrder(ctx, [cake(1), cake(1), cake(1)], {
    type: 'dine_in',
    table_id: table,
  });
  const sharedBill = (await call('POST', '/api/bills/generate', { order_id: shared.id })).data.bill
    .id as number;
  assert.equal((await setMethod(sharedBill, 'card')).data.bill.total, 0);
  const lines = db
    .prepare('SELECT id FROM order_items WHERE order_id = ? ORDER BY id')
    .all(shared.id) as { id: number }[];
  const split = await call('POST', `/api/bills/${sharedBill}/split-check`, {
    checks: [
      { label: 'Guest 1', items: [{ order_item_id: lines[0].id, quantity: 1 }] },
      {
        label: 'Guest 2',
        items: lines.slice(1).map((line) => ({ order_item_id: line.id, quantity: 1 })),
      },
    ],
  });
  assert.equal(split.status, 201, JSON.stringify(split.data));
  const checks = split.data.bills.map((bill: { id: number }) => bill.id) as number[];
  const repriced = await call('PATCH', `/api/orders/${shared.id}/items/${lines[2].id}/cancel`, {
    reason: 'guest left',
  });
  assert.equal(repriced.status, 200, JSON.stringify(repriced.data));
  for (const check of checks) {
    assert.equal(
      billStatus(check).payment_status,
      'unpaid',
      'repricing never closes a zero check priced for a tender',
    );
  }
  const checkCash = await call('POST', `/api/bills/${checks[0]}/payment`, {
    method: 'cash',
    amount: null,
  });
  assert.equal(checkCash.data.code, 'offer_payment_method_mismatch');
  for (const check of checks) {
    const settled = await call('POST', `/api/bills/${check}/payment`, {
      method: 'card',
      amount: null,
    });
    assert.equal(settled.status, 200, JSON.stringify(settled.data));
    assert.equal(settled.data.bill.payment_status, 'paid');
  }
  await pauseOffer(ctx, freeCake);
}

async function clockGuard(ctx: Ctx) {
  console.log('\n6. The clock guard holds back time-scoped offers when the clock goes back');
  const { call, db } = ctx;
  const at = (time: string) => setClockForTests(kolkata(time, '2026-06-09'));
  clockAt('16:30', '2026-06-09');
  const happyHour = await createOffer(
    ctx,
    percentOff('Coffee hour', 'prod-coffee', 20, {
      schedule: { windows: [{ days: [0, 1, 2, 3, 4, 5, 6], start: '16:00', end: '18:00' }] },
    }),
  );
  const allDay = await createOffer(ctx, percentOff('Tea all day', 'prod-tea', 10));
  const active = async () => (await call('GET', '/api/offers/active')).data;
  const listed = (body: { definitions: { id: string }[] }) =>
    body.definitions.map((definition) => definition.id).sort();

  at('18:05');
  assert.equal((await active()).clock_guard, false);
  at('17:58');
  const within = await active();
  assert.equal(within.clock_guard, false, 'seven minutes back is within the tolerance');
  assert.equal((await quoteFor(ctx, [coffee(1)], null)).offer_discount, 20);

  at('17:50');
  const tripped = await active();
  assert.equal(tripped.clock_guard, true, 'fifteen minutes back trips the guard');
  assert.deepEqual(listed(tripped), [allDay], 'time-scoped offers are not listed');
  assert.equal((await quoteFor(ctx, [coffee(1)], null)).offer_discount, 0);
  assert.equal(
    (await quoteFor(ctx, [tea(2)], null)).offer_discount,
    10,
    'other offers still apply',
  );
  const first = await createdOrder(ctx, [coffee(1), tea(2)]);
  assert.equal(first.total, 190, 'coffee at full price, tea discounted');
  const second = await createdOrder(ctx, [coffee(1)]);
  assert.equal(second.total, 100);
  const guardRows = db
    .prepare(
      "SELECT order_id, details_json FROM order_audit_log WHERE action = 'offer_clock_guard'",
    )
    .all();
  assert.equal(guardRows.length, 1, 'one audit row per trip');
  assert.equal(guardRows[0].order_id, first.id);
  assert.equal(JSON.parse(guardRows[0].details_json).last_seen, '2026-06-09 12:35:00');

  const saved = await call('PUT', '/api/settings/offers', {
    offers_enabled: true,
    offers_resolution: 'best_for_customer',
    offers_allow_manual_discount: true,
    offers_remove_requires_pin: true,
  });
  assert.equal(saved.status, 200);
  const confirmed = await active();
  assert.equal(confirmed.clock_guard, false, 'saving the offer settings confirms the clock');
  assert.deepEqual(listed(confirmed), [allDay, happyHour].sort());
  assert.equal((await quoteFor(ctx, [coffee(1)], null)).offer_discount, 20);
  await pauseOffer(ctx, happyHour);
  await pauseOffer(ctx, allDay);
}

async function offerStats(ctx: Ctx) {
  console.log('\n7. Offer stats come from offer rows on bills paid in the range');
  const { call, db } = ctx;
  clockAt('10:15', '2026-06-10');
  const offerId = await createOffer(ctx, percentOff('Stats coffee', 'prod-coffee', 50));
  const whole = await createdOrder(ctx, [coffee(2)]);
  clockAt('10:20', '2026-06-10');
  await payBill(ctx, whole.id);

  clockAt('14:05', '2026-06-10');
  seedTable(db, 'tbl-stats', 12);
  const shared = await createdOrder(ctx, [coffee(2), tea(1)], {
    type: 'dine_in',
    table_id: 'tbl-stats',
  });
  const [coffeeLine, teaLine] = shared.items.map((item: { id: number }) => item.id);
  const bill = await call('POST', '/api/bills/generate', { order_id: shared.id });
  const split = await call('POST', `/api/bills/${bill.data.bill.id}/split-check`, {
    checks: [
      { label: 'Guest 1', items: [{ order_item_id: coffeeLine, quantity: 1 }] },
      {
        label: 'Guest 2',
        items: [
          { order_item_id: coffeeLine, quantity: 1 },
          { order_item_id: teaLine, quantity: 1 },
        ],
      },
    ],
  });
  assert.equal(split.status, 201, JSON.stringify(split.data));
  const paidCheck = await call('POST', `/api/bills/${split.data.bills[0].id}/payment`, {
    method: 'cash',
    amount: null,
  });
  assert.equal(paidCheck.status, 200, JSON.stringify(paidCheck.data));

  clockAt('15:00', '2026-06-10');
  const refunded = await createdOrder(ctx, [coffee(1)]);
  await refundWholeBill(ctx, refunded.id, await payBill(ctx, refunded.id));
  const cancelled = await createdOrder(ctx, [coffee(1), tea(1)]);
  const cancelLine = await call(
    'PATCH',
    `/api/orders/${cancelled.id}/items/${cancelled.items[0].id}/cancel`,
    { reason: 'customer changed mind', override_pin: '1234', manager_id: ctx.managerId },
  );
  assert.ok([200, 201].includes(cancelLine.status), JSON.stringify(cancelLine.data));
  await payBill(ctx, cancelled.id);

  clockAt('23:00', '2026-06-10');
  const nextDay = await createdOrder(ctx, [coffee(1)]);
  clockAt('09:00', '2026-06-11');
  await payBill(ctx, nextDay.id);

  const stats = async (query: string, headers?: Record<string, string>) =>
    call('GET', `/api/offers/stats${query}`, undefined, headers);
  const day = await stats('?from=2026-06-10&to=2026-06-10');
  assert.equal(day.status, 200, JSON.stringify(day.data));
  const row = day.data.offers.find((entry: { offer_id: string }) => entry.offer_id === offerId);
  const hours = Array.from({ length: 24 }, () => 0);
  hours[10] = 100;
  hours[14] = 50;
  hours[15] = 50;
  assert.deepEqual(row, {
    offer_id: offerId,
    name: 'Stats coffee',
    applications: 3,
    units: 4,
    discount: 200,
    net_sales: 200,
    by_hour: hours,
  });
  const twoDays = await stats('?from=2026-06-10&to=2026-06-11');
  const both = twoDays.data.offers.find(
    (entry: { offer_id: string }) => entry.offer_id === offerId,
  );
  assert.equal(both.applications, 4, 'a bill counts on the day it was paid');
  assert.equal(both.discount, 250);
  assert.equal(both.by_hour[23], 50, 'hours follow when the line was priced');
  assert.equal((await stats('?from=2026-06-11&to=2026-06-10')).status, 400);
  assert.equal((await stats('?from=2026-06-10')).status, 400);
  assert.equal((await stats('?from=2025-01-01&to=2026-06-10')).status, 400, 'at most 366 days');
  assert.equal(
    (await stats('?from=2026-06-10&to=2026-06-10', ctx.cashierHeader)).status,
    403,
    'stats take reports.view',
  );
  await pauseOffer(ctx, offerId);
}

async function main() {
  resetPinRateLimitForTests();
  const db = initTestDb();
  for (const [key, value] of [
    ['require_open_shift', 'false'],
    ['discount_mode', 'both'],
    ['discount_requires_approval', 'false'],
    ['split_checks_enabled', 'true'],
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
  seedProduct(db, 'prod-tea', 'cat-drinks', 'Tea', 50);
  seedProduct(db, 'prod-cake', 'cat-food', 'Cake', 80);
  const { baseUrl, server } = await startServer(
    createApp({
      '/api/orders': orderRoutes,
      '/api/offers': offerRoutes,
      '/api/settings': settingsRoutes,
      '/api/bills': billRoutes,
      '/api/refunds': refundRoutes,
      '/api/customers': customerRoutes,
    }),
  );
  const call: Call = (method, urlPath, body, headers) =>
    api(baseUrl, urlPath, { method, body, headers: headers ?? owner.authHeader });
  const allRoutesApp = createApp({});
  registerRoutes(allRoutesApp);
  const allRoutes = await startServer(allRoutesApp);
  const allRoutesCall: Call = (method, urlPath, body, headers) =>
    api(allRoutes.baseUrl, urlPath, { method, body, headers: headers ?? owner.authHeader });

  try {
    setClockForTests(kolkata('11:00'));
    const ctx: Ctx = {
      call,
      allRoutesCall,
      baseUrl,
      db,
      managerId: manager.userId,
      ownerHeader: owner.authHeader,
      cashierHeader: staffHeader('cashier-extras', 'cashier'),
      serverHeader: staffHeader('server-extras', 'server'),
    };
    await couponCodes(ctx);
    await customerOffers(ctx);
    await dailyCaps(ctx);
    await cashbackBoost(ctx);
    await paymentMethodOffers(ctx);
    await clockGuard(ctx);
    await offerStats(ctx);
    console.log('\nAll offers extras API checks passed');
  } finally {
    setClockForTests(null);
    server.close();
    allRoutes.server.close();
    closeDatabase();
    fs.rmSync(testDir, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
