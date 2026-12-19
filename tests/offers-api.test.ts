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
  getDatabase,
  seedOwnerUser,
  seedManagerUser,
  seedCategory,
  seedProduct,
  seedTable,
  seedCustomer,
} = require('./helpers/test-setup');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const express = require('express');
const { setClockForTests, now } = require('../main/services/clock');
const { orderRoutes, resetPinRateLimitForTests } = require('../main/routes/orders');
const { offerRoutes } = require('../main/routes/offers');
const { settingsRoutes } = require('../main/routes/settings');
const { billRoutes } = require('../main/routes/bills');
const { refundRoutes } = require('../main/routes/refunds');
const { getJWTSecret } = require('../main/routes/auth');
const { wipeSalesData } = require('../main/services/sales-wipe');
const { installAndActivateTestTaxPack } = require('./helpers/test-setup');
const { heldOrderRoutes } = require('../main/routes/held-orders');
const { calculateTaxPreview } = require('../main/services/tax');

type Call = (
  method: string,
  urlPath: string,
  body?: unknown,
  headers?: Record<string, string>,
) => Promise<{ status: number; data: any }>;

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
const tea = (quantity = 1) => ({ product_id: 'prod-tea', quantity });
const burger = (quantity = 1) => ({ product_id: 'prod-burger', quantity });
const cake = (quantity = 1) => ({ product_id: 'prod-cake', quantity });

interface Ctx {
  call: Call;
  db: any;
  ownerId: string;
  managerId: string;
  ownerHeader: Record<string, string>;
  cashierHeader: Record<string, string>;
  secondCashierHeader: Record<string, string>;
  offerId: string;
  baseUrl: string;
}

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
  assert.equal(on.data.remove_requires_pin, true);
  assert.equal(on.data.allow_manual_discount, true);
  assert.equal(
    db.prepare('SELECT COUNT(*) AS n FROM offer_revisions WHERE offer_id = ?').get(offer.id).n,
    2,
  );
  return offer.id as string;
}

function itemRow(db: any, id: number) {
  return db.prepare('SELECT * FROM order_items WHERE id = ?').get(id);
}
function orderRow(db: any, id: number) {
  return db.prepare('SELECT * FROM orders WHERE id = ?').get(id);
}
function activeLines(db: any, orderId: number) {
  return db
    .prepare(
      "SELECT * FROM order_items WHERE order_id = ? AND status NOT IN ('cancelled', 'voided', 'void_adjustment', 'refunded') ORDER BY id",
    )
    .all(orderId);
}
function offerAudit(db: any, orderId: number) {
  return db
    .prepare(
      "SELECT action, order_item_id, details_json FROM order_audit_log WHERE order_id = ? AND action LIKE 'offer_%' ORDER BY id",
    )
    .all(orderId);
}

async function createOrder(
  ctx: Ctx,
  items: unknown[],
  extra: Record<string, unknown> = {},
  headers?: Record<string, string>,
) {
  return ctx.call('POST', '/api/orders', { type: 'takeaway', items, ...extra }, headers);
}

async function createdOrder(ctx: Ctx, items: unknown[], extra: Record<string, unknown> = {}) {
  const response = await createOrder(ctx, items, extra);
  assert.equal(response.status, 201, JSON.stringify(response.data));
  return response.data.order;
}

let editKey = 0;
async function editItemQuantity(ctx: Ctx, orderId: number, itemId: number, quantity: number) {
  const version = Number(
    ctx.db
      .prepare(
        'SELECT COALESCE(MAX(id), 0) AS v FROM order_audit_log WHERE order_id = ? AND order_item_id = ?',
      )
      .get(orderId, itemId).v,
  );
  editKey += 1;
  return ctx.call(
    'PATCH',
    `/api/orders/${orderId}/items/${itemId}/edit`,
    { quantity, expected_edit_version: version },
    { ...ctx.ownerHeader, 'Idempotency-Key': `offers-item-edit-${editKey}` },
  );
}

async function createOffer(ctx: Ctx, definition: Record<string, unknown>) {
  const response = await ctx.call('POST', '/api/offers', { definition });
  assert.equal(response.status, 201, JSON.stringify(response.data));
  return response.data.offer.id as string;
}

async function pauseOffer(ctx: Ctx, id: string) {
  assert.equal((await ctx.call('POST', `/api/offers/${id}/pause`)).status, 200);
}

async function payBill(ctx: Ctx, orderId: number, amount: number | null) {
  const bill = await ctx.call('POST', '/api/bills/generate', { order_id: orderId });
  assert.ok([200, 201].includes(bill.status), JSON.stringify(bill.data));
  const paid = await ctx.call('POST', `/api/bills/${bill.data.bill.id}/payment`, {
    method: 'cash',
    amount,
  });
  assert.equal(paid.status, 200, JSON.stringify(paid.data));
  return bill.data.bill.id as number;
}

async function happyHourInstants(ctx: Ctx) {
  console.log('\n2. Each line is priced at its own instant (scenarios 1, 3 and 5)');
  const { db, offerId } = ctx;
  clockAt('16:30');
  const quote = await ctx.call('POST', '/api/offers/quote', {
    type: 'takeaway',
    items: [coffee(2)],
  });
  assert.equal(quote.status, 200);
  assert.equal(quote.data.lines[0].gross, 200);
  assert.equal(quote.data.lines[0].offer_discount, 40);
  assert.equal(quote.data.total, 160);
  assert.equal(quote.data.order_total_before_manual_minor, 16000);
  assert.deepEqual(
    quote.data.applied.map((entry: { offer_id: string }) => entry.offer_id),
    [offerId],
  );
  const taxPreview = await ctx.call('POST', '/api/tax/preview', { items: [coffee(2)] });
  assert.equal(taxPreview.status, 200, JSON.stringify(taxPreview.data));
  assert.equal(taxPreview.data.summary.total, quote.data.total, 'tax preview and quote agree');
  assert.equal(taxPreview.data.summary.offer_discount_amount, 40);
  assert.equal(taxPreview.data.summary.discount_amount, 0, 'discount_amount stays manual-only');
  const suppressed = { manual_offer_ids: [], suppressed_offer_ids: [offerId], coupon_codes: [] };
  const suppressedQuote = await ctx.call('POST', '/api/offers/quote', {
    type: 'takeaway',
    items: [coffee(2)],
    offer_selections: suppressed,
  });
  const suppressedPreview = await ctx.call('POST', '/api/tax/preview', {
    items: [coffee(2)],
    offer_selections: suppressed,
  });
  assert.equal(suppressedQuote.data.total, 200);
  assert.equal(suppressedPreview.data.summary.total, 200, 'the preview honours cart selections');

  const created = await createOrder(ctx, [coffee(2)], {
    expected_total_minor: quote.data.order_total_before_manual_minor,
  });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  const order = created.data.order;
  assert.equal(order.total, quote.data.total, 'the order total matches the quote');
  assert.equal(order.offer_discount_amount, 40);
  assert.deepEqual(order.offers, [
    { offer_id: offerId, name: 'Coffee hour', kind: 'item_discount', amount: 40 },
  ]);
  const [line] = order.items;
  assert.equal(line.subtotal, 160);
  assert.equal(line.offer_discount_amount, 40);
  assert.equal(line.manual_discount_amount, 0);
  assert.equal(line.discount_amount, 40, 'discount_amount = offer + manual');
  assert.deepEqual(line.offers, [
    { offer_id: offerId, name: 'Coffee hour', amount: 40, free_qty: 0 },
  ]);
  assert.deepEqual(created.data.offers_changed_lines, []);
  assert.deepEqual(
    offerAudit(db, order.id).map((row: { action: string; order_item_id: unknown }) => [
      row.action,
      row.order_item_id,
    ]),
    [['offer_applied', null]],
    'one order-level audit row when the offer first applies',
  );
  assert.equal(
    JSON.parse(orderRow(db, order.id).offers_snapshot_json).offers[offerId].revision,
    2,
    'the order locks in the revision it received',
  );

  clockAt('18:01');
  const added = await ctx.call('POST', `/api/orders/${order.id}/items`, { items: [coffee(1)] });
  assert.equal(added.status, 200, JSON.stringify(added.data));
  assert.equal(added.data.order.total, 260, 'a coffee sent at 18:01 is full price');
  assert.equal(itemRow(db, line.id).offer_discount_amount, 40, 'the 16:30 line keeps its offer');
  assert.equal(offerAudit(db, order.id).length, 1, 'no audit row while the applied set holds');

  clockAt('17:59');
  const early = await createdOrder(ctx, [coffee(1)]);
  assert.equal(early.total, 80);
  clockAt('18:30');
  const billId = await payBill(ctx, early.id, null);
  const bill = db.prepare('SELECT * FROM bills WHERE id = ?').get(billId);
  assert.equal(bill.total, 80, 'sent at 17:59, paid at 18:30: keeps the happy-hour price');
  assert.equal(bill.paid_amount, 80);
  assert.equal(bill.offer_discount_amount, 20);

  clockAt('18:02');
  const late = await createOrder(ctx, [coffee(1), tea(1)], {
    offer_selections: {
      manual_offer_ids: [],
      suppressed_offer_ids: [],
      coupon_codes: [],
      shown_offer_ids_by_line: [[offerId], []],
    },
  });
  assert.equal(late.status, 201);
  assert.equal(late.data.order.total, 150, 'a cart estimated at 17:58 and sent at 18:02 pays full');
  assert.deepEqual(late.data.offers_changed_lines, [
    { index: 0, name: 'Coffee', expected_offer: 'Coffee hour', applied_offer: null },
  ]);

  console.log('   quantity changes');
  clockAt('17:59');
  const raisedOrder = await createdOrder(ctx, [coffee(1)]);
  clockAt('18:05');
  const raised = await editItemQuantity(ctx, raisedOrder.id, raisedOrder.items[0].id, 3);
  assert.equal(raised.status, 200, JSON.stringify(raised.data));
  assert.deepEqual(
    activeLines(db, raisedOrder.id).map((row: any) => [row.quantity, row.offer_discount_amount]),
    [
      [1, 20],
      [2, 0],
    ],
    'raising 1 -> 3 at 18:05 splits the extra units onto a full-price line',
  );
  assert.equal(orderRow(db, raisedOrder.id).total, 280);

  clockAt('17:59');
  const loweredOrder = await createdOrder(ctx, [coffee(3)]);
  assert.equal(loweredOrder.total, 240);
  clockAt('18:05');
  const lowered = await editItemQuantity(ctx, loweredOrder.id, loweredOrder.items[0].id, 2);
  assert.equal(lowered.status, 200, JSON.stringify(lowered.data));
  const [remaining] = activeLines(db, loweredOrder.id);
  assert.equal(remaining.quantity, 2);
  assert.equal(remaining.offer_discount_amount, 40, 'lowering 3 -> 2 keeps the offer');
  assert.equal(remaining.discount_amount, 40, 'no double discount after the edit');
  assert.equal(orderRow(db, loweredOrder.id).total, 160);

  clockAt('16:40');
  const manualOrder = await createdOrder(ctx, [coffee(2)]);
  const manualLine = manualOrder.items[0].id;
  const manual = await ctx.call(
    'PATCH',
    `/api/orders/${manualOrder.id}/items/${manualLine}/discount`,
    {
      discount_type: 'amount',
      discount_value: 10,
    },
  );
  assert.equal(manual.status, 200, JSON.stringify(manual.data));
  let manualRow = itemRow(db, manualLine);
  assert.deepEqual(
    [manualRow.offer_discount_amount, manualRow.manual_discount_amount, manualRow.discount_amount],
    [40, 10, 50],
  );
  clockAt('16:50');
  const manualRaised = await editItemQuantity(ctx, manualOrder.id, manualLine, 3);
  assert.equal(manualRaised.status, 200, JSON.stringify(manualRaised.data));
  [manualRow] = activeLines(db, manualOrder.id);
  assert.deepEqual(
    [
      manualRow.quantity,
      manualRow.offer_discount_amount,
      manualRow.manual_discount_amount,
      manualRow.discount_amount,
      manualRow.subtotal,
    ],
    [3, 60, 10, 70, 230],
    'the manual discount survives the edit unchanged and the offer is not counted twice',
  );

  clockAt('17:59');
  const edited = await createdOrder(ctx, [coffee(1)]);
  clockAt('18:05');
  const editItems = [{ id: edited.items[0].id, quantity: 2 }];
  const preview = await ctx.call('POST', `/api/orders/${edited.id}/edit`, {
    preview: true,
    items: editItems,
  });
  assert.equal(preview.status, 200, JSON.stringify(preview.data));
  assert.equal(preview.data.order_total, 180);
  assert.equal(preview.data.offer_discount_amount, 20);
  assert.deepEqual(
    preview.data.offers.map((entry: { offer_id: string; amount: number }) => [
      entry.offer_id,
      entry.amount,
    ]),
    [[offerId, 20]],
  );
  const saved = await ctx.call('POST', `/api/orders/${edited.id}/edit`, {
    items: editItems,
    expected_version: preview.data.version,
    approver_id: ctx.ownerId,
    override_pin: '5678',
    expected_total_minor: 18000,
  });
  assert.equal(saved.status, 200, JSON.stringify(saved.data));
  assert.deepEqual(
    activeLines(db, edited.id).map((row: any) => [row.quantity, row.offer_discount_amount]),
    [
      [1, 20],
      [1, 0],
    ],
    'the order edit splits a raise at 18:05 onto a full-price line',
  );

  clockAt('17:50');
  const guarded = await createdOrder(ctx, [coffee(1)]);
  clockAt('17:59');
  const guardedItems = [{ id: guarded.items[0].id, quantity: 2 }];
  const earlyPreview = await ctx.call('POST', `/api/orders/${guarded.id}/edit`, {
    preview: true,
    items: guardedItems,
  });
  assert.equal(earlyPreview.data.order_total, 160);
  clockAt('18:01');
  const stale = await ctx.call('POST', `/api/orders/${guarded.id}/edit`, {
    items: guardedItems,
    expected_version: earlyPreview.data.version,
    approver_id: ctx.ownerId,
    override_pin: '5678',
    expected_total_minor: 16000,
  });
  assert.equal(stale.status, 409, 'an edit previewed at 17:59 and saved at 18:01 is refused');
  assert.equal(stale.data.code, 'offers_changed');
  assert.equal(stale.data.order_total, 180);
  assert.equal(activeLines(db, guarded.id)[0].quantity, 1, 'the refused edit changed nothing');
}

async function prepaidBoundary(ctx: Ctx) {
  console.log('\n3. Prepaid boundary and idempotent retry (scenario 4)');
  const { db } = ctx;
  clockAt('17:59:50');
  const quote = await ctx.call('POST', '/api/offers/quote', {
    type: 'takeaway',
    items: [coffee(1)],
  });
  assert.equal(quote.data.order_total_before_manual_minor, 8000);
  clockAt('18:00:10');
  const ordersBefore = db.prepare('SELECT COUNT(*) AS n FROM orders').get().n;
  const keyed = (key: string) => ({ ...ctx.ownerHeader, 'Idempotency-Key': key });
  const refused = await createOrder(
    ctx,
    [coffee(1)],
    { expected_total_minor: 8000 },
    keyed('prepaid-boundary'),
  );
  assert.equal(refused.status, 409);
  assert.equal(refused.data.code, 'offers_changed');
  assert.equal(refused.data.quote.order_total_before_manual_minor, 10000);
  assert.equal(refused.data.quote.total, 100);
  assert.equal(
    db.prepare('SELECT COUNT(*) AS n FROM orders').get().n,
    ordersBefore,
    'nothing created',
  );

  const selections = { manual_offer_ids: [], suppressed_offer_ids: [], coupon_codes: [] };
  const accepted = await createOrder(
    ctx,
    [coffee(1)],
    {
      expected_total_minor: 10000,
      offer_selections: { ...selections, shown_offer_ids_by_line: [[]] },
    },
    keyed('prepaid-boundary'),
  );
  assert.equal(accepted.status, 201, JSON.stringify(accepted.data));
  const replay = await createOrder(
    ctx,
    [coffee(1)],
    {
      expected_total_minor: 8000,
      offer_selections: {
        ...selections,
        shown_offer_ids_by_line: [[ctx.offerId]],
        approver_id: ctx.managerId,
        override_pin: '1234',
      },
    },
    keyed('prepaid-boundary'),
  );
  assert.equal(replay.status, 200, 'a retry with rebuilt guard fields replays the order');
  assert.equal(replay.data.order.id, accepted.data.order.id);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM orders').get().n, ordersBefore + 1);
  const different = await createOrder(
    ctx,
    [coffee(1)],
    { offer_selections: { ...selections, suppressed_offer_ids: [ctx.offerId] } },
    keyed('prepaid-boundary'),
  );
  assert.equal(different.status, 409, 'a different offer choice is a different request');

  const added = await ctx.call(
    'POST',
    `/api/orders/${accepted.data.order.id}/items`,
    { items: [coffee(1)], offer_selections: { ...selections, shown_offer_ids_by_line: [[]] } },
    keyed('prepaid-boundary-add'),
  );
  assert.equal(added.status, 200, JSON.stringify(added.data));
  const addedReplay = await ctx.call(
    'POST',
    `/api/orders/${accepted.data.order.id}/items`,
    {
      items: [coffee(1)],
      offer_selections: { ...selections, shown_offer_ids_by_line: [[ctx.offerId]] },
    },
    keyed('prepaid-boundary-add'),
  );
  assert.equal(addedReplay.status, 200, JSON.stringify(addedReplay.data));
  assert.equal(activeLines(db, accepted.data.order.id).length, 2, 'the add-items retry replays');
}

async function partiallyPaid(ctx: Ctx) {
  console.log('\n4. A partially paid order keeps charged lines (scenario 6)');
  const { db } = ctx;
  clockAt('16:30');
  const order = await createdOrder(ctx, [coffee(2)]);
  const billId = await payBill(ctx, order.id, 50);
  assert.equal(
    db.prepare('SELECT payment_status FROM bills WHERE id = ?').get(billId).payment_status,
    'partial',
  );
  clockAt('17:00');
  const added = await ctx.call('POST', `/api/orders/${order.id}/items`, { items: [coffee(1)] });
  assert.equal(added.status, 200, JSON.stringify(added.data));
  assert.deepEqual(
    activeLines(db, order.id).map((row: any) => row.offer_discount_amount),
    [40, 20],
    'the charged line keeps its amount and the new line gets the item offer',
  );
  const bill = db.prepare('SELECT * FROM bills WHERE id = ?').get(billId);
  assert.equal(bill.total, 240);
  assert.equal(bill.offer_discount_amount, 60);
}

async function lockIn(ctx: Ctx) {
  console.log('\n5. Editing or pausing an offer changes new orders only (scenario 7)');
  const { db, offerId } = ctx;
  clockAt('16:30');
  const open = await createdOrder(ctx, [coffee(1)]);
  assert.equal(open.total, 80);
  const revision = (await ctx.call('GET', `/api/offers/${offerId}`)).data.offer.revision;
  const edited = await ctx.call('PUT', `/api/offers/${offerId}`, {
    definition: happyHourCoffee({ name: 'Coffee hour', params: { mode: 'percent', value: 50 } }),
    expected_revision: revision,
  });
  assert.equal(edited.status, 200);
  clockAt('16:45');
  const added = await ctx.call('POST', `/api/orders/${open.id}/items`, { items: [coffee(1)] });
  assert.equal(added.data.order.total, 160, 'the open order keeps the revision it locked in');
  const fresh = await createdOrder(ctx, [coffee(1)]);
  assert.equal(fresh.total, 50, 'a new order gets the edited offer');
  assert.equal(
    JSON.parse(orderRow(db, open.id).offers_snapshot_json).offers[offerId].revision,
    revision,
  );
  await pauseOffer(ctx, offerId);
  const afterPause = await createdOrder(ctx, [coffee(1)]);
  assert.equal(afterPause.total, 100, 'a paused offer reaches no new order');
  const addedAfterPause = await ctx.call('POST', `/api/orders/${open.id}/items`, {
    items: [coffee(1)],
  });
  assert.equal(addedAfterPause.data.order.total, 240, 'the open order still has its offer');
  assert.equal((await ctx.call('POST', `/api/offers/${offerId}/resume`)).status, 200);
  const restored = await ctx.call('PUT', `/api/offers/${offerId}`, {
    definition: happyHourCoffee({ name: 'Coffee hour' }),
    expected_revision: revision + 1,
  });
  assert.equal(restored.status, 200);
}

async function manualAndOverrides(ctx: Ctx) {
  console.log('\n6. Manual discounts, overrides and online orders (scenarios 10 and 11)');
  const { db } = ctx;
  clockAt('16:30');
  const order = await createdOrder(ctx, [coffee(2), tea(1)]);
  assert.equal(order.subtotal, 210);
  const discounted = await ctx.call('PATCH', `/api/orders/${order.id}/discount`, {
    discount_type: 'percentage',
    discount_value: 10,
  });
  assert.equal(discounted.status, 200, JSON.stringify(discounted.data));
  const row = orderRow(db, order.id);
  assert.equal(row.discount_amount, 21, '10% of the post-offer subtotal');
  assert.equal(row.total, 189);
  const overCap = await ctx.call('PATCH', `/api/orders/${order.id}/discount`, {
    discount_type: 'percentage',
    discount_value: 30,
  });
  assert.equal(overCap.status, 400, 'the manual discount cap still applies');

  const overridden = await createdOrder(ctx, [
    { ...coffee(1), price_override: { price: 90, reason: 'Regular' } },
  ]);
  const overriddenLine = overridden.items[0].id;
  assert.equal(
    itemRow(db, overriddenLine).offer_discount_amount,
    0,
    'an owner price gets no offer',
  );
  assert.equal(overridden.total, 90);
  const manual = await ctx.call(
    'PATCH',
    `/api/orders/${overridden.id}/items/${overriddenLine}/discount`,
    { discount_type: 'amount', discount_value: 10 },
  );
  assert.equal(manual.status, 200, JSON.stringify(manual.data));
  const overriddenRow = itemRow(db, overriddenLine);
  assert.deepEqual(
    [
      overriddenRow.offer_discount_amount,
      overriddenRow.manual_discount_amount,
      overriddenRow.subtotal,
    ],
    [0, 10, 80],
    'the manual discount is kept on the overridden line',
  );

  const online = await createdOrder(ctx, [coffee(1)], {
    type: 'online',
    online_platform: 'Swiggy',
  });
  assert.equal(online.total, 100, 'online-platform orders get no offer by default');
  const optIn = await createOffer(ctx, {
    kind: 'item_discount',
    name: 'Online tea',
    targets: { productIds: ['prod-tea'] },
    channels: { includeOnlinePlatformOrders: true },
    params: { mode: 'percent', value: 10 },
  });
  const onlineTea = await createdOrder(ctx, [tea(1)], {
    type: 'online',
    online_platform: 'Swiggy',
  });
  assert.equal(onlineTea.total, 45, 'an offer that opts in reaches online orders');
  await pauseOffer(ctx, optIn);

  await ctx.call('PUT', '/api/settings/offers', {
    offers_enabled: true,
    offers_resolution: 'best_for_customer',
    offers_allow_manual_discount: false,
    offers_remove_requires_pin: true,
  });
  const blockedOrder = await createdOrder(ctx, [coffee(1)]);
  const blocked = await ctx.call(
    'PATCH',
    `/api/orders/${blockedOrder.id}/items/${blockedOrder.items[0].id}/discount`,
    { discount_type: 'amount', discount_value: 5 },
  );
  assert.equal(blocked.status, 409, 'manual discounts can be switched off on offer lines');
  assert.equal(blocked.data.code, 'manual_discount_blocked');
  const orderBlocked = await ctx.call('PATCH', `/api/orders/${blockedOrder.id}/discount`, {
    discount_type: 'amount',
    discount_value: 5,
  });
  assert.equal(orderBlocked.status, 409);
  assert.equal(orderBlocked.data.code, 'manual_discount_blocked');
  const blockedBill = await ctx.call('POST', '/api/bills/generate', { order_id: blockedOrder.id });
  const billBlocked = await ctx.call('POST', `/api/bills/${blockedBill.data.bill.id}/discount`, {
    type: 'amount',
    value: 5,
  });
  assert.equal(billBlocked.status, 409);
  assert.equal(billBlocked.data.code, 'manual_discount_blocked');
  const teaOnly = await createdOrder(ctx, [tea(1)]);
  const teaDiscount = await ctx.call('PATCH', `/api/orders/${teaOnly.id}/discount`, {
    discount_type: 'amount',
    discount_value: 5,
  });
  assert.equal(teaDiscount.status, 200, 'an order without an offer still takes a manual discount');
  await ctx.call('PUT', '/api/settings/offers', {
    offers_enabled: true,
    offers_resolution: 'best_for_customer',
    offers_allow_manual_discount: true,
    offers_remove_requires_pin: true,
  });
}

async function splitsAndRefunds(ctx: Ctx) {
  console.log('\n7. Split checks and refunds follow the items (scenario 9)');
  const { db } = ctx;
  clockAt('16:30');
  seedTable(db, 'tbl-split', 9);
  const order = await createdOrder(ctx, [coffee(2), tea(1)], {
    type: 'dine_in',
    table_id: 'tbl-split',
  });
  const [coffeeLine, teaLine] = order.items.map((item: { id: number }) => item.id);
  const bill = await ctx.call('POST', '/api/bills/generate', { order_id: order.id });
  assert.equal(bill.status, 201);
  assert.equal(bill.data.bill.offer_discount_amount, 40);
  const split = await ctx.call('POST', `/api/bills/${bill.data.bill.id}/split-check`, {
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
  assert.deepEqual(
    split.data.bills.map((check: { id: number }) =>
      db.prepare('SELECT offer_discount_amount, total FROM bills WHERE id = ?').get(check.id),
    ),
    [
      { offer_discount_amount: 20, total: 80 },
      { offer_discount_amount: 20, total: 130 },
    ],
    'each check carries the saving of the units it holds',
  );

  const refundOrder = await createdOrder(ctx, [coffee(1)]);
  const refundBill = await payBill(ctx, refundOrder.id, null);
  const refundLine = refundOrder.items[0].id;
  db.prepare("UPDATE order_items SET status = 'ready' WHERE id = ?").run(refundLine);
  // The refund window reads the wall clock, not the pinned one.
  db.prepare('UPDATE orders SET created_at = ? WHERE id = ?').run(
    new Date().toISOString().replace('T', ' ').replace(/\..*$/, ''),
    refundOrder.id,
  );
  const refund = await ctx.call('POST', '/api/refunds', {
    bill_id: refundBill,
    order_item_id: refundLine,
    method: 'cash',
    override_pin: '1234',
    manager_id: ctx.managerId,
  });
  assert.equal(refund.status, 201, JSON.stringify(refund.data));
  assert.equal(
    refund.data.refund.amount_cents,
    8000,
    'refunding a discounted item returns its net',
  );
  const adjustment = db
    .prepare("SELECT * FROM order_items WHERE order_id = ? AND status = 'void_adjustment'")
    .get(refundOrder.id);
  assert.equal(adjustment.offer_discount_amount, -20, 'the adjustment row mirrors the offer');
}

async function basketAndStaffOffers(ctx: Ctx) {
  console.log('\n8. Basket offers, waivers and staff presets (Phase 2)');
  const { db } = ctx;
  clockAt('19:00');

  const bogo = await createOffer(ctx, {
    kind: 'buy_x_get_y',
    name: 'Burger BOGO',
    params: {
      buy: { targets: { productIds: ['prod-burger'] }, qty: 1 },
      get: { targets: { productIds: ['prod-burger'] }, qty: 1, reward: { mode: 'free' } },
    },
  });
  const bogoOrder = await createdOrder(ctx, [burger(1), burger(1)]);
  assert.deepEqual(
    bogoOrder.items.map((item: { offer_discount_amount: number }) => item.offer_discount_amount),
    [100, 100],
    'K2 spreads the free burger over both lines',
  );
  assert.equal(bogoOrder.total, 200);
  await pauseOffer(ctx, bogo);

  const multiBuy = await createOffer(ctx, {
    kind: 'multi_buy',
    name: 'Three teas',
    params: {
      targets: { productIds: ['prod-tea'] },
      tiers: [{ qty: 3, mode: 'bundle_price', value: 12000 }],
    },
  });
  const teaOrder = await createdOrder(ctx, [tea(3)]);
  assert.equal(teaOrder.total, 120, 'K3 prices three teas at 120');
  await pauseOffer(ctx, multiBuy);

  const spend = await createOffer(ctx, {
    kind: 'order_discount',
    name: 'Spend 500',
    params: { mode: 'percent', tiers: [{ minSubtotalMinor: 50000, value: 10 }] },
  });
  const spendOrder = await createdOrder(ctx, [burger(3)]);
  assert.equal(spendOrder.offer_discount_amount, 60, 'K4 takes 10% over 500');
  assert.equal(spendOrder.total, 540);
  assert.equal(spendOrder.discount_amount, 0, 'the order-level manual slot stays empty');
  await pauseOffer(ctx, spend);

  const dessert = await createOffer(ctx, {
    kind: 'free_item',
    name: 'Free cake',
    params: { minSubtotalMinor: 40000, reward: { targets: { productIds: ['prod-cake'] }, qty: 1 } },
  });
  const dessertOrder = await createdOrder(ctx, [burger(2), cake(1)]);
  assert.equal(dessertOrder.offer_discount_amount, 80, 'K5 gives the cake away');
  assert.equal(dessertOrder.total, 400);
  const cakeLine = dessertOrder.items.find(
    (item: { product_id: string }) => item.product_id === 'prod-cake',
  );
  assert.equal(cakeLine.offers[0].free_qty, 1);
  await pauseOffer(ctx, dessert);

  db.prepare(
    `INSERT INTO settings (key, value, updated_at) VALUES ('custom_charges', ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
  ).run(
    JSON.stringify([
      {
        id: 'packaging_charge',
        name: 'Packaging',
        type: 'fixed',
        value: 20,
        calculation_basis: 'gross',
        order_types: ['takeaway'],
        is_optional: false,
        is_default_active: true,
        is_active: true,
      },
    ]),
    now(),
  );
  const waiver = await createOffer(ctx, {
    kind: 'charge_waiver',
    name: 'No packaging fee',
    params: { chargeIds: ['packaging_charge'] },
  });
  const waived = await createdOrder(ctx, [burger(1)]);
  assert.equal(waived.total, 200, 'K6 waives a mandatory charge');
  const packaging = JSON.parse(orderRow(db, waived.id).charges_breakdown).find(
    (charge: { id: string }) => charge.id === 'packaging_charge',
  );
  assert.equal(packaging.waived_by_offer, waiver);
  assert.notEqual(packaging.waived, true, 'an offer waiver is never a cashier waiver');
  await pauseOffer(ctx, waiver);
  const charged = await createdOrder(ctx, [burger(1)]);
  assert.equal(charged.total, 220);
  db.prepare("DELETE FROM settings WHERE key = 'custom_charges'").run();

  const freeDelivery = await createOffer(ctx, {
    kind: 'charge_waiver',
    name: 'Free delivery',
    channels: { orderTypes: ['delivery'] },
    params: { chargeIds: ['delivery'] },
  });
  const delivered = await createdOrder(ctx, [burger(1)], {
    type: 'delivery',
    delivery_charge: 30,
    delivery_address: '1 Main Street',
  });
  assert.equal(delivered.delivery_charge, 0, 'free delivery zeroes the delivery charge');
  assert.equal(delivered.total, 200);
  assert.equal(
    JSON.parse(orderRow(db, delivered.id).offers_snapshot_json).waived_delivery_charge,
    30,
  );
  await pauseOffer(ctx, freeDelivery);

  console.log('   staff presets and removal');
  const preset = await createOffer(ctx, {
    kind: 'order_discount',
    name: 'Staff 5%',
    activation: 'manual',
    params: { mode: 'percent', tiers: [{ minSubtotalMinor: 1, value: 5 }] },
  });
  const approval = await createOffer(ctx, {
    kind: 'item_discount',
    name: 'Manager half price',
    activation: 'manual',
    requires_approval: true,
    targets: { productIds: ['prod-burger'] },
    params: { mode: 'percent', value: 50 },
  });
  const plain = await createdOrder(ctx, [burger(1)]);
  assert.equal(plain.total, 200, 'a staff preset applies only when chosen');
  const applied = await ctx.call('POST', `/api/orders/${plain.id}/offers`, { offer_id: preset });
  assert.equal(applied.status, 200, JSON.stringify(applied.data));
  assert.equal(applied.data.order.total, 190);
  assert.deepEqual(applied.data.order.offer_selections.manual_offer_ids, [preset]);
  assert.deepEqual(
    offerAudit(db, plain.id).map((row: { action: string }) => row.action),
    ['offer_manual_applied'],
  );
  const unselected = await ctx.call('DELETE', `/api/orders/${plain.id}/offers/${preset}`);
  assert.equal(unselected.status, 200, JSON.stringify(unselected.data));
  assert.equal(unselected.data.order.total, 200);
  assert.deepEqual(unselected.data.order.offer_selections.manual_offer_ids, []);

  const noPin = await ctx.call('POST', `/api/orders/${plain.id}/offers`, { offer_id: approval });
  assert.equal(noPin.status, 403);
  assert.equal(noPin.data.requiresApproval, true);
  assert.equal(noPin.data.code, 'approval_required');
  assert.equal(noPin.data.reason_code, 'offer.rejected');
  assert.equal(noPin.data.display_code, 'approval_required');
  const wrongPin = await ctx.call('POST', `/api/orders/${plain.id}/offers`, {
    offer_id: approval,
    override_pin: '9999',
    approver_id: ctx.managerId,
  });
  assert.equal(wrongPin.status, 403);
  assert.equal(wrongPin.data.error, 'Invalid manager PIN');
  assert.equal(wrongPin.data.code, 'approval_invalid');
  const unknownOffer = await ctx.call('POST', `/api/orders/${plain.id}/offers`, {
    offer_id: 'no-such-offer',
  });
  assert.equal(unknownOffer.status, 404);
  assert.equal(unknownOffer.data.code, 'offer_unavailable');
  const withPin = await ctx.call('POST', `/api/orders/${plain.id}/offers`, {
    offer_id: approval,
    override_pin: '1234',
    approver_id: ctx.managerId,
  });
  assert.equal(withPin.status, 200, JSON.stringify(withPin.data));
  assert.equal(withPin.data.order.total, 100);
  const approvedAudit = offerAudit(db, plain.id).pop();
  assert.equal(JSON.parse(approvedAudit.details_json).approved_by, ctx.managerId);

  const atCreate = await createdOrder(ctx, [burger(1)], {
    offer_selections: { manual_offer_ids: [preset], suppressed_offer_ids: [], coupon_codes: [] },
  });
  assert.equal(atCreate.total, 190, 'a preset chosen in the cart applies at create');
  const cashierPreset = await createOrder(
    ctx,
    [burger(1)],
    { offer_selections: { manual_offer_ids: [approval] } },
    ctx.cashierHeader,
  );
  assert.equal(cashierPreset.status, 403, 'a preset that needs approval needs a PIN at create');
  assert.equal(cashierPreset.data.code, 'approval_required');
  await pauseOffer(ctx, preset);
  await pauseOffer(ctx, approval);

  const auto = await createOffer(ctx, {
    kind: 'item_discount',
    name: 'Burger week',
    targets: { productIds: ['prod-burger'] },
    params: { mode: 'percent', value: 10 },
  });
  const cashierOrder = await createOrder(ctx, [burger(1)], {}, ctx.cashierHeader);
  assert.equal(cashierOrder.status, 201, JSON.stringify(cashierOrder.data));
  const cashierOrderId = cashierOrder.data.order.id;
  assert.equal(cashierOrder.data.order.total, 180);
  const notManual = await ctx.call('POST', `/api/orders/${cashierOrderId}/offers`, {
    offer_id: auto,
  });
  assert.equal(notManual.status, 404);
  assert.equal(notManual.data.code, 'offer_not_manual');
  const removeNoPin = await ctx.call(
    'DELETE',
    `/api/orders/${cashierOrderId}/offers/${auto}`,
    undefined,
    ctx.cashierHeader,
  );
  assert.equal(removeNoPin.status, 403);
  assert.equal(removeNoPin.data.requiresApproval, true);
  assert.equal(removeNoPin.data.code, 'approval_required');
  const removed = await ctx.call(
    'DELETE',
    `/api/orders/${cashierOrderId}/offers/${auto}`,
    { override_pin: '1234', approver_id: ctx.managerId },
    ctx.cashierHeader,
  );
  assert.equal(removed.status, 200, JSON.stringify(removed.data));
  assert.equal(removed.data.order.total, 200);
  assert.deepEqual(removed.data.order.offer_selections.suppressed_offer_ids, [auto]);
  const removal = offerAudit(db, cashierOrderId).pop();
  assert.equal(removal.action, 'offer_removed');
  assert.equal(removal.order_item_id, null);
  const addedAfterRemoval = await ctx.call('POST', `/api/orders/${cashierOrderId}/items`, {
    items: [burger(1)],
  });
  assert.equal(addedAfterRemoval.data.order.total, 400, 'a removed offer stays off the order');

  await ctx.call('PUT', '/api/settings/offers', {
    offers_enabled: true,
    offers_resolution: 'best_for_customer',
    offers_allow_manual_discount: true,
    offers_remove_requires_pin: false,
  });
  const managersOnly = await createOrder(ctx, [burger(1)], {}, ctx.cashierHeader);
  const refusedRemoval = await ctx.call(
    'DELETE',
    `/api/orders/${managersOnly.data.order.id}/offers/${auto}`,
    { override_pin: '1234', approver_id: ctx.managerId },
    ctx.cashierHeader,
  );
  assert.equal(refusedRemoval.status, 403, 'without the PIN route only managers remove offers');
  assert.equal(refusedRemoval.data.code, 'not_permitted');
  const paidOrder = await createdOrder(ctx, [burger(1)]);
  await payBill(ctx, paidOrder.id, 90);
  const locked = await ctx.call('DELETE', `/api/orders/${paidOrder.id}/offers/${auto}`);
  assert.equal(locked.status, 409);
  assert.equal(locked.data.code, 'order_locked');
  await pauseOffer(ctx, auto);
}

async function overnightWindow(ctx: Ctx) {
  console.log('\n9. An overnight window across both business-day starts (scenario 2)');
  const { db } = ctx;
  const late = await createOffer(ctx, {
    kind: 'item_discount',
    name: 'Friday late tea',
    targets: { productIds: ['prod-tea'] },
    schedule: { windows: [{ days: [5], start: '22:00', end: '02:00' }] },
    params: { mode: 'percent', value: 50 },
  });
  for (const dayStart of ['00:00', '04:00']) {
    db.prepare(
      `INSERT INTO settings (key, value, updated_at) VALUES ('business_day_start_time', ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    ).run(dayStart, now());
    clockAt('01:00', '2026-06-06');
    assert.equal(
      (await createdOrder(ctx, [tea(1)])).total,
      25,
      `Saturday 01:00 is covered (${dayStart})`,
    );
    clockAt('22:30', '2026-06-06');
    assert.equal(
      (await createdOrder(ctx, [tea(1)])).total,
      50,
      `Saturday 22:30 is not (${dayStart})`,
    );
    clockAt('01:00', '2026-06-05');
    assert.equal(
      (await createdOrder(ctx, [tea(1)])).total,
      50,
      `Friday 01:00 is not (${dayStart})`,
    );
  }
  await pauseOffer(ctx, late);
}

async function heldSelections(ctx: Ctx) {
  console.log('\n10. Held carts keep their offer selections');
  seedTable(ctx.db, 'tbl-offers', 7);
  const offerSelections = { manualOfferIds: ['staff-5'], suppressedOfferIds: [], couponCodes: [] };
  const held = await ctx.call('POST', '/api/held-orders', {
    tableId: 'tbl-offers',
    items: [
      {
        id: 'line-1',
        product: { id: 'prod-coffee', name: 'Coffee', price: 100 },
        quantity: 1,
        addons: [],
      },
    ],
    offerSelections,
  });
  assert.equal(held.status, 200, JSON.stringify(held.data));
  const listed = await ctx.call('GET', '/api/held-orders');
  const stored = listed.data.orders.find(
    (order: { tableId: string }) => order.tableId === 'tbl-offers',
  );
  assert.deepEqual(stored.offerSelections, offerSelections);
  const invalid = await ctx.call('POST', '/api/held-orders', {
    tableId: 'tbl-offers',
    items: [
      {
        id: 'line-1',
        product: { id: 'prod-coffee', name: 'Coffee', price: 100 },
        quantity: 1,
        addons: [],
      },
    ],
    offerSelections: { manualOfferIds: 'staff-5' },
  });
  assert.equal(invalid.status, 400);
}

async function taxes(ctx: Ctx) {
  console.log('\n11. Tax follows each line net (scenario 8)');
  const { db } = ctx;
  const rule = (id: string, extra: Record<string, unknown>) => ({
    id,
    label: id,
    categoryIds: ['standard', 'reduced', 'levy'],
    ...extra,
  });
  installAndActivateTestTaxPack(db, {
    schemaVersion: 1,
    id: 'offers-tax-pack',
    publisher: 'FreeOpenSourcePOS',
    version: '1.0.0',
    country: 'IN',
    jurisdiction: '*',
    currency: 'INR',
    effectiveFrom: '2026-01-01',
    publishedAt: '2026-01-01',
    minFloVersion: '2.4.0',
    taxPoint: 'finalized_at',
    inclusivePricingDefault: false,
    registrationNumberLabel: 'Tax ID',
    categories: [
      { id: 'standard', label: 'Standard', ruleIds: ['rate-5'] },
      { id: 'reduced', label: 'Reduced', ruleIds: ['rate-12'] },
      { id: 'levy', label: 'Levy', ruleIds: ['levy-5'] },
      { id: 'unclassified', label: 'Unclassified', ruleIds: [] },
    ],
    defaultCategories: { product: 'unclassified' },
    unclassifiedCategoryId: 'unclassified',
    rules: [
      rule('rate-5', { type: 'percent', rate: '5', categoryIds: ['standard'] }),
      rule('rate-12', { type: 'percent', rate: '12', categoryIds: ['reduced'] }),
      rule('levy-5', { type: 'fixed', amount: '5', appliesPer: 'line', categoryIds: ['levy'] }),
    ],
    taxRounding: {
      scope: 'document',
      method: 'half_up',
      decimalPlaces: 2,
      remainderAllocation: 'largest_remainder',
    },
    payableRounding: { increment: '0.01', method: 'half_up' },
  });
  const products: [string, number, string, string][] = [
    ['prod-tax-excl', 100, 'standard', 'exclusive'],
    ['prod-tax-incl', 105, 'standard', 'inclusive'],
    ['prod-tax-reduced', 100, 'reduced', 'exclusive'],
    ['prod-tax-exempt', 100, 'standard', 'exempt'],
  ];
  for (const [id, price, category, behavior] of products) {
    seedProduct(db, id, 'cat-tax', id, price, {
      tax_category_id: category,
      tax_behavior: behavior,
    });
  }
  seedProduct(db, 'prod-tax-levy', 'cat-tax', 'prod-tax-levy', 10, {
    tax_category_id: 'levy',
    tax_behavior: 'inclusive',
  });
  const half = await createOffer(ctx, {
    kind: 'item_discount',
    name: 'Half price taxed',
    targets: { productIds: products.map(([id]) => id) },
    params: { mode: 'percent', value: 50 },
  });
  const free = await createOffer(ctx, {
    kind: 'item_discount',
    name: 'Free levy item',
    targets: { productIds: ['prod-tax-levy'] },
    params: { mode: 'percent', value: 100 },
  });
  clockAt('19:30');
  const cart = [
    ...products.map(([id]) => ({ product_id: id, quantity: 1 })),
    { product_id: 'prod-tax-levy', quantity: 1 },
  ];
  const quote = await ctx.call('POST', '/api/offers/quote', { type: 'takeaway', items: cart });
  assert.equal(quote.status, 200, JSON.stringify(quote.data));
  const order = await createdOrder(ctx, cart);
  const byProduct = Object.fromEntries(
    order.items.map((item: any) => [item.product_id, [item.subtotal, item.tax_amount, item.total]]),
  );
  assert.deepEqual(byProduct, {
    'prod-tax-excl': [50, 2.5, 52.5],
    'prod-tax-incl': [52.5, 2.5, 52.5],
    'prod-tax-reduced': [50, 6, 56],
    'prod-tax-exempt': [50, 0, 50],
    'prod-tax-levy': [5, 5, 5],
  });
  assert.equal(order.total, 216, 'a free item under a fixed levy costs exactly the levy');
  assert.equal(quote.data.total, order.total, 'the quote and the order agree on tax');
  await pauseOffer(ctx, half);
  await pauseOffer(ctx, free);
}

async function setOffers(ctx: Ctx, changes: Record<string, unknown>) {
  const current = (await ctx.call('GET', '/api/settings/offers')).data;
  const saved = await ctx.call('PUT', '/api/settings/offers', { ...current, ...changes });
  assert.equal(saved.status, 200, JSON.stringify(saved.data));
}

async function previewMatchesCollected(ctx: Ctx) {
  console.log('\n13. The tax preview carries the total the prepaid guard checks');
  clockAt('17:59:40');
  const body = {
    order_type: 'takeaway',
    waived_charge_ids: [],
    opted_in_charge_ids: [],
    items: [{ ...coffee(1), discount_amount: 0 }],
    offer_selections: { manual_offer_ids: [], suppressed_offer_ids: [], coupon_codes: [] },
  };
  const preview = await ctx.call('POST', '/api/tax/preview', body);
  assert.equal(preview.status, 200, JSON.stringify(preview.data));
  assert.equal(preview.data.summary.total, 80);
  assert.equal(
    preview.data.summary.order_total_before_manual_minor,
    8000,
    'the preview the modal collects from names its own guard total',
  );
  const discounted = await ctx.call('POST', '/api/tax/preview', {
    ...body,
    discount_type: 'percentage',
    discount_value: 10,
  });
  assert.equal(discounted.data.summary.total, 72);
  assert.equal(
    discounted.data.summary.order_total_before_manual_minor,
    8000,
    'a manual discount entered in the modal stays out of the guard total',
  );
  clockAt('18:00:20');
  const late = await createOrder(
    ctx,
    [coffee(1)],
    { expected_total_minor: preview.data.summary.order_total_before_manual_minor },
    { ...ctx.ownerHeader, 'Idempotency-Key': 'preview-guard-late' },
  );
  assert.equal(late.status, 409, 'a modal left open across 18:00 cannot collect 80 for 100');
  assert.equal(late.data.code, 'offers_changed');
  await setOffers(ctx, { offers_enabled: false });
  const off = await ctx.call('POST', '/api/tax/preview', body);
  assert.equal(
    off.data.summary.order_total_before_manual_minor,
    undefined,
    'offers off: unchanged',
  );
  await setOffers(ctx, { offers_enabled: true });
}

async function retriesReplayFirst(ctx: Ctx) {
  console.log('\n14. A retry replays before its offer choices are checked again');
  const { db } = ctx;
  clockAt('16:20');
  const keyed = (key: string, headers = ctx.ownerHeader) => ({
    ...headers,
    'Idempotency-Key': key,
  });
  const empty = { manual_offer_ids: [], suppressed_offer_ids: [], coupon_codes: [] };

  const order = await createdOrder(ctx, [tea(1)]);
  const add = await ctx.call(
    'POST',
    `/api/orders/${order.id}/items`,
    {
      items: [coffee(1)],
      offer_selections: { ...empty, shown_offer_ids_by_line: [[ctx.offerId]] },
    },
    keyed('replay-append'),
  );
  assert.equal(add.status, 200, JSON.stringify(add.data));
  const recovered = await ctx.call(
    'POST',
    `/api/orders/${order.id}/items`,
    { items: [coffee(1)] },
    keyed('replay-append'),
  );
  assert.equal(recovered.status, 200, 'a reload recovery without selections replays the add');
  assert.equal(activeLines(db, order.id).length, 2, 'the items were added once');

  await setOffers(ctx, { offers_remove_requires_pin: true });
  const withPin = {
    ...empty,
    suppressed_offer_ids: [ctx.offerId],
    approver_id: ctx.managerId,
    override_pin: '1234',
  };
  const first = await createOrder(
    ctx,
    [coffee(1)],
    { offer_selections: withPin },
    keyed('replay-pin', ctx.cashierHeader),
  );
  assert.equal(first.status, 201, JSON.stringify(first.data));
  const { approver_id: _a, override_pin: _p, ...withoutPin } = withPin;
  const retried = await createOrder(
    ctx,
    [coffee(1)],
    { offer_selections: withoutPin },
    keyed('replay-pin', ctx.cashierHeader),
  );
  assert.equal(retried.status, 200, 'a retry without the PIN replays the order');
  assert.equal(retried.data.order?.id, first.data.order.id);

  const toggled = await createOrder(
    ctx,
    [coffee(1)],
    { offer_selections: empty },
    keyed('replay-toggle'),
  );
  assert.equal(toggled.status, 201);
  await setOffers(ctx, { offers_enabled: false });
  const toggledRetry = await createOrder(ctx, [coffee(1)], {}, keyed('replay-toggle'));
  await setOffers(ctx, { offers_enabled: true });
  assert.equal(toggledRetry.status, 200, 'offers switched off between attempt and retry');
  assert.equal(toggledRetry.data.order?.id, toggled.data.order.id);

  const preset = await createOffer(ctx, {
    kind: 'order_discount',
    name: 'Staff ten',
    activation: 'manual',
    params: { mode: 'percent', tiers: [{ minSubtotalMinor: 1, value: 10 }] },
  });
  const presetBody = { offer_selections: { ...empty, manual_offer_ids: [preset] } };
  const withPreset = await createOrder(ctx, [tea(2)], presetBody, keyed('replay-preset'));
  assert.equal(withPreset.status, 201, JSON.stringify(withPreset.data));
  await pauseOffer(ctx, preset);
  const presetRetry = await createOrder(ctx, [tea(2)], presetBody, keyed('replay-preset'));
  assert.equal(presetRetry.status, 200, 'a preset paused before the retry still replays');
  assert.equal(presetRetry.data.order?.id, withPreset.data.order.id);
}

function allowFullItemDiscounts(db: any) {
  db.prepare(
    `INSERT INTO settings (key, value, updated_at) VALUES ('discount_max_percentage', '100', ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
  ).run(now());
}

async function manualOnPostOfferLine(ctx: Ctx) {
  console.log('\n15. A manual item discount applies to the line after its offer');
  const { db } = ctx;
  allowFullItemDiscounts(db);
  clockAt('16:40');
  const order = await createdOrder(ctx, [coffee(1)]);
  const line = order.items[0];
  const discounted = await ctx.call('PATCH', `/api/orders/${order.id}/items/${line.id}/discount`, {
    discount_type: 'percentage',
    discount_value: 50,
  });
  assert.equal(discounted.status, 200, JSON.stringify(discounted.data));
  const row = itemRow(db, line.id);
  assert.deepEqual(
    [row.offer_discount_amount, row.manual_discount_amount, row.subtotal],
    [20, 40, 40],
    '50% of the 80 left after a 20% offer is 40, not 50',
  );

  const paidPart = await createdOrder(ctx, [coffee(1), tea(1)]);
  const bill = await ctx.call('POST', '/api/bills/generate', { order_id: paidPart.id });
  const pay = await ctx.call('POST', `/api/bills/${bill.data.bill.id}/payment`, {
    method: 'cash',
    amount: 10,
  });
  assert.equal(pay.status, 200, JSON.stringify(pay.data));
  const frozenLine = paidPart.items.find((item: any) => item.product_id === 'prod-coffee');
  const full = await ctx.call(
    'PATCH',
    `/api/orders/${paidPart.id}/items/${frozenLine.id}/discount`,
    { discount_type: 'percentage', discount_value: 100 },
  );
  assert.equal(full.status, 200, JSON.stringify(full.data));
  const frozenRow = itemRow(db, frozenLine.id);
  assert.ok(
    frozenRow.discount_amount <= 100,
    `offer plus manual (${frozenRow.discount_amount}) never exceeds the line`,
  );
  assert.equal(
    orderRow(db, paidPart.id).offer_discount_amount,
    frozenRow.offer_discount_amount,
    'the order reports the offer the line keeps',
  );
  assert.equal(
    db.prepare('SELECT offer_discount_amount FROM bills WHERE id = ?').get(bill.data.bill.id)
      .offer_discount_amount,
    frozenRow.offer_discount_amount,
  );
}

async function frozenLevyCap(ctx: Ctx) {
  console.log('\n16. A frozen line keeps offer plus manual above its levy');
  const { db } = ctx;
  allowFullItemDiscounts(db);
  clockAt('19:40');
  const half = await createOffer(ctx, {
    kind: 'item_discount',
    name: 'Half levy item',
    targets: { productIds: ['prod-tax-levy'] },
    params: { mode: 'percent', value: 50 },
  });
  const order = await createdOrder(ctx, [{ product_id: 'prod-tax-levy', quantity: 1 }, tea(1)]);
  const levyLine = order.items.find((item: any) => item.product_id === 'prod-tax-levy');
  assert.equal(itemRow(db, levyLine.id).offer_discount_amount, 5);
  const bill = await ctx.call('POST', '/api/bills/generate', { order_id: order.id });
  const pay = await ctx.call('POST', `/api/bills/${bill.data.bill.id}/payment`, {
    method: 'cash',
    amount: 1,
  });
  assert.equal(pay.status, 200, JSON.stringify(pay.data));
  const full = await ctx.call('PATCH', `/api/orders/${order.id}/items/${levyLine.id}/discount`, {
    discount_type: 'percentage',
    discount_value: 100,
  });
  assert.equal(full.status, 200, JSON.stringify(full.data));
  const row = itemRow(db, levyLine.id);
  assert.deepEqual(
    [row.offer_discount_amount, row.manual_discount_amount, row.subtotal],
    [0, 5, 5],
    'the held offer is capped so the line still carries its 5 levy',
  );
  assert.equal(orderRow(db, order.id).offer_discount_amount, 0, 'the order follows the cap');
  assert.equal(
    db.prepare('SELECT offer_discount_amount FROM bills WHERE id = ?').get(bill.data.bill.id)
      .offer_discount_amount,
    0,
    'the bill follows the cap',
  );
  assert.equal(
    db
      .prepare('SELECT COUNT(*) AS n FROM order_item_offers WHERE order_item_id = ?')
      .get(levyLine.id).n,
    0,
    'the capped allocation row goes with it',
  );
  await pauseOffer(ctx, half);
}

async function offersSwitchedOff(ctx: Ctx) {
  console.log('\n17. With offers switched off, nothing new gets an offer');
  const { db } = ctx;
  clockAt('16:50');
  const order = await createdOrder(ctx, [coffee(1)]);
  assert.equal(order.offer_discount_amount, 20);
  await setOffers(ctx, { offers_enabled: false });
  const added = await ctx.call('POST', `/api/orders/${order.id}/items`, { items: [coffee(1)] });
  await setOffers(ctx, { offers_enabled: true });
  assert.equal(added.status, 200, JSON.stringify(added.data));
  assert.deepEqual(
    activeLines(db, order.id).map((row: any) => row.offer_discount_amount),
    [20, 0],
    'the held line keeps its offer and the added one gets none',
  );
  assert.equal(orderRow(db, order.id).offer_discount_amount, 20);
  assert.equal(added.data.order.total, 180);
}

async function reservedTableCustomer(ctx: Ctx) {
  console.log('\n18. The quote prices a reserved table for its guest, as the order does');
  const { db } = ctx;
  clockAt('12:00');
  seedCustomer(db, 'cust-reserved', 'Reserved guest');
  seedTable(db, 'table-reserved', 41);
  db.prepare(
    "UPDATE tables SET status = 'reserved', reservation_customer_id = 'cust-reserved' WHERE id = 'table-reserved'",
  ).run();
  const regular = await createOffer(ctx, {
    kind: 'item_discount',
    name: 'Regulars tea',
    targets: { productIds: ['prod-tea'] },
    customer: { customerIds: ['cust-reserved'] },
    params: { mode: 'percent', value: 50 },
  });
  const cart = { type: 'dine_in', table_id: 'table-reserved', items: [tea(2)] };
  const quote = await ctx.call('POST', '/api/offers/quote', cart);
  assert.equal(quote.status, 200, JSON.stringify(quote.data));
  const created = await ctx.call('POST', '/api/orders', {
    ...cart,
    expected_total_minor: quote.data.order_total_before_manual_minor,
  });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  assert.equal(created.data.order.customer_id, 'cust-reserved');
  assert.equal(quote.data.total, created.data.order.total, 'the quote names the order total');
  assert.equal(quote.data.total, 50);
  await pauseOffer(ctx, regular);
}

async function offerListStates(ctx: Ctx) {
  console.log('\n19. The offers list says live only while an offer applies');
  const weekdays = await createOffer(
    ctx,
    happyHourCoffee({
      name: 'Weekday happy hour',
      schedule: { windows: [{ days: [1, 2, 3, 4, 5], start: '16:00', end: '18:00' }] },
    }),
  );
  const stateAt = async (time: string, date: string) => {
    clockAt(time, date);
    const row = (await ctx.call('GET', '/api/offers')).data.offers.find(
      (offer: { id: string }) => offer.id === weekdays,
    );
    return [row.state, row.live_now];
  };
  assert.deepEqual(await stateAt('16:30', '2026-06-05'), ['live', true], 'Friday 16:30');
  assert.deepEqual(await stateAt('19:00', '2026-06-05'), ['scheduled', false], 'Friday 19:00');
  assert.deepEqual(await stateAt('16:30', '2026-06-07'), ['scheduled', false], 'Sunday 16:30');
  await pauseOffer(ctx, weekdays);
}

async function lateApplicationsCount(ctx: Ctx) {
  console.log('\n20. Applications a paid-order edit adds count against the day');
  const { db } = ctx;
  clockAt('13:00');
  const capped = await createOffer(ctx, {
    kind: 'item_discount',
    name: 'Capped cake',
    targets: { productIds: ['prod-cake'] },
    limits: { maxApplicationsPerDay: 10 },
    params: { mode: 'percent', value: 50 },
  });
  const usage = () =>
    db
      .prepare(
        "SELECT applications, units FROM offer_daily_usage WHERE offer_id = ? AND business_date = '2026-06-05'",
      )
      .get(capped) as { applications: number; units: number } | undefined;
  const order = await createdOrder(ctx, [cake(1)]);
  const bill = await ctx.call('POST', '/api/bills/generate', { order_id: order.id });
  const paid = await ctx.call('POST', `/api/bills/${bill.data.bill.id}/payment`, {
    method: 'card',
    amount: null,
  });
  assert.equal(paid.status, 200, JSON.stringify(paid.data));
  assert.deepEqual(usage(), { applications: 1, units: 1 });
  const preview = await ctx.call('POST', `/api/orders/${order.id}/edit`, {
    preview: true,
    items: [{ id: order.items[0].id, quantity: 1 }, cake(1)],
  });
  assert.equal(preview.status, 200, JSON.stringify(preview.data));
  const saved = await ctx.call('POST', `/api/orders/${order.id}/edit`, {
    items: [{ id: order.items[0].id, quantity: 1 }, cake(1)],
    payments: [{ method: 'card', amount: preview.data.order_total }],
    expected_version: preview.data.version,
    approver_id: ctx.ownerId,
    override_pin: '5678',
  });
  assert.equal(saved.status, 200, JSON.stringify(saved.data));
  assert.equal(saved.data.offer_discount_amount, 80, 'the added cake gets the locked offer');
  assert.deepEqual(usage(), { applications: 2, units: 2 }, 'the edit counts its application');

  db.prepare("UPDATE order_items SET status = 'ready' WHERE order_id = ?").run(order.id);
  db.prepare('UPDATE orders SET created_at = ? WHERE id = ?').run(
    new Date().toISOString().replace('T', ' ').replace(/\..*$/, ''),
    order.id,
  );
  for (const line of activeLines(db, order.id)) {
    const refund = await ctx.call('POST', '/api/refunds', {
      bill_id: bill.data.bill.id,
      order_item_id: line.id,
      method: 'card',
      override_pin: '1234',
      manager_id: ctx.managerId,
    });
    assert.equal(refund.status, 201, JSON.stringify(refund.data));
  }
  assert.deepEqual(usage(), { applications: 0, units: 0 }, 'a full refund gives both back');
  await pauseOffer(ctx, capped);
}

async function readLimitPerUser(ctx: Ctx) {
  console.log('\n21. The offers read limit is per signed-in user, not per address');
  const statusFor = async (headers: Record<string, string>) =>
    (await fetch(`${ctx.baseUrl}/api/offers/active`, { headers })).status;
  let status = 200;
  for (let attempt = 0; attempt < 300 && status !== 429; attempt += 1) {
    status = await statusFor(ctx.cashierHeader);
  }
  assert.equal(status, 429, 'one user can still be limited');
  assert.equal(
    await statusFor(ctx.secondCashierHeader),
    200,
    'another till on the same address is not',
  );
}

async function salesWipe(ctx: Ctx) {
  console.log('\n12. The sales wipe keeps offers and drops their order rows (scenario 13)');
  const { db } = ctx;
  const offers = db.prepare('SELECT COUNT(*) AS n FROM offers').get().n;
  const revisions = db.prepare('SELECT COUNT(*) AS n FROM offer_revisions').get().n;
  assert.ok(db.prepare('SELECT COUNT(*) AS n FROM order_item_offers').get().n > 0);
  wipeSalesData();
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM offers').get().n, offers);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM offer_revisions').get().n, revisions);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM order_item_offers').get().n, 0);
}

async function main() {
  resetPinRateLimitForTests();
  const db = initTestDb();
  db.prepare(
    "INSERT INTO settings (key, value, updated_at) VALUES ('require_open_shift', 'false', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
  ).run(now());
  for (const [key, value] of [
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
  db.prepare('UPDATE users SET pin_hash = ? WHERE id = ?').run(
    bcrypt.hashSync('5678', 4),
    owner.userId,
  );
  const manager = seedManagerUser(db);
  db.prepare(
    `INSERT INTO users (id, name, email, password, role, is_active, created_at, updated_at)
     VALUES ('cashier-offers', 'Cashier', 'cashier@test.local', 'x', 'cashier', 1, ?, ?)`,
  ).run(now(), now());
  const cashierToken = jwt.sign(
    { userId: 'cashier-offers', email: 'cashier@test.local', role: 'cashier' },
    getJWTSecret(),
    { expiresIn: '1h' },
  );
  db.prepare(
    `INSERT INTO users (id, name, email, password, role, is_active, created_at, updated_at)
     VALUES ('cashier-two', 'Cashier two', 'cashier2@test.local', 'x', 'cashier', 1, ?, ?)`,
  ).run(now(), now());
  const secondCashierToken = jwt.sign(
    { userId: 'cashier-two', email: 'cashier2@test.local', role: 'cashier' },
    getJWTSecret(),
    { expiresIn: '1h' },
  );
  seedCategory(db, 'cat-drinks', 'Drinks');
  seedCategory(db, 'cat-food', 'Food');
  seedCategory(db, 'cat-tax', 'Taxed');
  seedProduct(db, 'prod-coffee', 'cat-drinks', 'Coffee', 100);
  seedProduct(db, 'prod-tea', 'cat-drinks', 'Tea', 50);
  seedProduct(db, 'prod-burger', 'cat-food', 'Burger', 200);
  seedProduct(db, 'prod-cake', 'cat-food', 'Cake', 80);
  const taxRoutes = express.Router();
  taxRoutes.post('/preview', (req: unknown, res: unknown) => calculateTaxPreview(req, res));
  const { baseUrl, server } = await startServer(
    createApp({
      '/api/orders': orderRoutes,
      '/api/offers': offerRoutes,
      '/api/settings': settingsRoutes,
      '/api/bills': billRoutes,
      '/api/refunds': refundRoutes,
      '/api/held-orders': heldOrderRoutes,
      '/api/tax': taxRoutes,
    }),
  );
  const call: Call = (method, urlPath, body, headers) =>
    api(baseUrl, urlPath, { method, body, headers: headers ?? owner.authHeader });

  try {
    setClockForTests('2026-06-05T11:00:00Z');
    const offerId = await definitionRoutes(call, db);
    const ctx: Ctx = {
      call,
      db,
      ownerId: owner.userId,
      managerId: manager.userId,
      ownerHeader: owner.authHeader,
      cashierHeader: { Authorization: `Bearer ${cashierToken}` },
      secondCashierHeader: { Authorization: `Bearer ${secondCashierToken}` },
      offerId,
      baseUrl,
    };
    await happyHourInstants(ctx);
    await prepaidBoundary(ctx);
    await partiallyPaid(ctx);
    await lockIn(ctx);
    await manualAndOverrides(ctx);
    await splitsAndRefunds(ctx);
    await pauseOffer(ctx, offerId);
    await basketAndStaffOffers(ctx);
    await overnightWindow(ctx);
    await heldSelections(ctx);
    await taxes(ctx);
    assert.equal((await ctx.call('POST', `/api/offers/${offerId}/resume`)).status, 200);
    await previewMatchesCollected(ctx);
    await retriesReplayFirst(ctx);
    await manualOnPostOfferLine(ctx);
    await frozenLevyCap(ctx);
    await offersSwitchedOff(ctx);
    await pauseOffer(ctx, offerId);
    await reservedTableCustomer(ctx);
    await offerListStates(ctx);
    await lateApplicationsCount(ctx);
    await readLimitPerUser(ctx);
    await salesWipe(ctx);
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
