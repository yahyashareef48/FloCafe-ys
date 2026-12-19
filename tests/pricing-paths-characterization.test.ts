/**
 * Pins the money every pricing path persists today (orders, items, bills, refunds, tax preview)
 * so collapsing the recompute blocks into one repricer can prove it moved nothing.
 */
const Module = require('module');
const originalLoad = Module._load;
const fs = require('fs');
const os = require('os');
const path = require('path');
const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flo-pricing-paths-'));
Module._load = function (request: string, parent: unknown, isMain: boolean) {
  if (request === 'electron')
    return { app: { isPackaged: true, getPath: () => testDir, getVersion: () => 'test' } };
  return originalLoad.apply(this, arguments as any);
};

process.env.JWT_SECRET = 'test-secret-pricing-paths';

const bcrypt = require('bcryptjs');
const {
  initTestDb,
  createApp,
  startServer,
  api,
  assertEqualOrThrow,
  closeDatabase,
  seedOwnerUser,
  seedManagerUser,
  seedCategory,
  seedProduct,
  seedCustomer,
  installAndActivateTestTaxPack,
  now,
} = require('./helpers/test-setup');
const { orderRoutes, resetPinRateLimitForTests } = require('../main/routes/orders');
const { billRoutes } = require('../main/routes/bills');
const { refundRoutes } = require('../main/routes/refunds');
const { settingsRoutes } = require('../main/routes/settings');
const { registerRoutes } = require('../main/routes/index');
const dualRatePack = require('./fixtures/synthetic-dual-rate-pack.json');

const PACK = { ...dualRatePack, id: 'pricing-paths-pack', country: 'IN', currency: 'INR' };

const CHARGES = [
  {
    id: 'service_charge',
    name: 'Service Charge',
    type: 'percentage',
    value: 10,
    calculation_basis: 'net',
    order_types: ['dine_in'],
    is_optional: true,
    is_default_active: true,
    is_active: true,
  },
  {
    id: 'packaging_charge',
    name: 'Packaging',
    type: 'fixed',
    value: 20,
    calculation_basis: 'gross',
    order_types: ['dine_in', 'takeaway'],
    is_optional: false,
    is_default_active: true,
    is_active: true,
  },
];

interface OrderExpectation {
  subtotal: number;
  discount?: number;
  tax: number;
  service: number;
  packaging: number;
  total: number;
  charges: string;
}

interface ItemExpectation {
  subtotal: number;
  discount?: number;
  tax: number;
  total: number;
  status?: string;
  quantity?: number;
}

interface BillExpectation {
  subtotal: number;
  discount?: number;
  tax: number;
  service: number;
  packaging: number;
  total: number;
  balance: number;
  roundOff?: number;
  charges?: string;
}

async function main() {
  console.log('Pricing paths characterization');
  console.log('='.repeat(60));

  resetPinRateLimitForTests();
  const db = initTestDb();
  const setSetting = (key: string, value: string) =>
    db
      .prepare(
        `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .run(key, value, now());
  setSetting('discount_mode', 'both');
  setSetting('discount_requires_approval', 'false');
  setSetting('discount_max_amount', '0');
  setSetting('split_checks_enabled', 'true');
  setSetting('require_open_shift', 'false');

  const packagingTaxOverride = (id: string, packVersionId: string) =>
    db
      .prepare(
        `INSERT INTO tax_overrides (id, pack_version_id, entity_type, entity_id, field_name, value_json, created_at, updated_at)
         VALUES (?, ?, 'packaging', NULL, 'tax_category_id', '"packaging"', ?, ?)`,
      )
      .run(id, packVersionId, now(), now());
  packagingTaxOverride('pricing-paths-packaging-tax', installAndActivateTestTaxPack(db, PACK));

  const { userId: ownerId, authHeader } = seedOwnerUser(db);
  db.prepare('UPDATE users SET pin_hash = ? WHERE id = ?').run(bcrypt.hashSync('5678', 4), ownerId);
  const { userId: managerId } = seedManagerUser(db);

  seedCategory(db, 'cat-pp', 'Pricing paths');
  seedProduct(db, 'prod-burger', 'cat-pp', 'Burger', 125, {
    tax_category_id: 'standard',
    tax_behavior: 'exclusive',
  });
  seedProduct(db, 'prod-pizza', 'cat-pp', 'Pizza', 250, {
    tax_category_id: 'standard',
    tax_behavior: 'exclusive',
  });
  seedProduct(db, 'prod-lassi', 'cat-pp', 'Lassi', 105, {
    tax_category_id: 'standard',
    tax_behavior: 'inclusive',
  });
  db.prepare(`INSERT INTO addon_groups (id, name) VALUES ('ag-extras', 'Extras')`).run();
  db.prepare(
    `INSERT INTO addons (id, addon_group_id, name, price, is_active) VALUES ('addon-cheese', 'ag-extras', 'Cheese', 15, 1)`,
  ).run();
  db.prepare(
    `INSERT INTO addons (id, addon_group_id, name, price, is_active) VALUES ('addon-bacon', 'ag-extras', 'Bacon', 25, 1)`,
  ).run();
  db.prepare(
    `INSERT INTO addon_group_product (product_id, addon_group_id) VALUES ('prod-burger', 'ag-extras')`,
  ).run();
  const insertVariant = db.prepare(
    `INSERT INTO product_variants (id, product_id, name, price, is_active, created_at, updated_at)
     VALUES (?, 'prod-pizza', ?, ?, 1, ?, ?)`,
  );
  insertVariant.run('var-pizza-small', 'Small', 200, now(), now());
  insertVariant.run('var-pizza-large', 'Large', 300, now(), now());
  seedCustomer(db, 'cust-pp', 'Pat Guest', '9000000001');

  const app = createApp({
    '/api/orders': orderRoutes,
    '/api/bills': billRoutes,
    '/api/refunds': refundRoutes,
    '/api/settings': settingsRoutes,
  });
  registerRoutes(app);
  const { baseUrl, server } = await startServer(app);

  const call = (method: string, urlPath: string, body?: unknown, headers = authHeader) =>
    api(baseUrl, urlPath, { method, body, headers });
  const row = (sql: string, ...args: unknown[]) => db.prepare(sql).get(...args) as any;
  const itemIds = (orderId: number) =>
    (
      db.prepare('SELECT id FROM order_items WHERE order_id = ? ORDER BY id').all(orderId) as {
        id: number;
      }[]
    ).map((item) => item.id);
  const newestItemId = (orderId: number) =>
    Number(row('SELECT MAX(id) AS id FROM order_items WHERE order_id = ?', orderId).id);
  const setItemStatus = (itemId: number, status: string) =>
    db.prepare('UPDATE order_items SET status = ? WHERE id = ?').run(status, itemId);

  const chargeSummary = (raw: string | null) =>
    (JSON.parse(raw || '[]') as { id: string; amount: number; waived: boolean }[])
      .map((charge) => `${charge.id}=${charge.amount}${charge.waived ? ' waived' : ''}`)
      .join(', ');
  const expectFields = (label: string, actual: Record<string, unknown>, expected: object) => {
    for (const [field, value] of Object.entries(expected)) {
      assertEqualOrThrow(actual[field], value, `${label}: ${field}`);
    }
  };
  const expectOrder = (label: string, orderId: number, e: OrderExpectation) => {
    const order = row('SELECT * FROM orders WHERE id = ?', orderId);
    expectFields(
      label,
      { ...order, charges: chargeSummary(order.charges_breakdown) },
      {
        subtotal: e.subtotal,
        discount_amount: e.discount ?? 0,
        tax_amount: e.tax,
        service_charge: e.service,
        packaging_charge: e.packaging,
        delivery_charge: 0,
        total: e.total,
        round_off: 0,
        charges: e.charges,
      },
    );
  };
  const expectItem = (label: string, itemId: number, e: ItemExpectation) => {
    const item = row('SELECT * FROM order_items WHERE id = ?', itemId);
    expectFields(label, item, {
      subtotal: e.subtotal,
      discount_amount: e.discount ?? 0,
      tax_amount: e.tax,
      total: e.total,
      status: e.status ?? 'pending',
      ...(e.quantity !== undefined ? { quantity: e.quantity } : {}),
    });
  };
  const expectBill = (label: string, billId: number, e: BillExpectation) => {
    const bill = row('SELECT * FROM bills WHERE id = ?', billId);
    expectFields(
      label,
      { ...bill, charges: chargeSummary(bill.charges_breakdown) },
      {
        subtotal: e.subtotal,
        discount_amount: e.discount ?? 0,
        tax_amount: e.tax,
        service_charge: e.service,
        packaging_charge: e.packaging,
        delivery_charge: 0,
        total: e.total,
        balance: e.balance,
        round_off: e.roundOff ?? 0,
        ...(e.charges !== undefined ? { charges: e.charges } : {}),
      },
    );
  };
  const editItemQuantity = (orderId: number, itemId: number, quantity: number, key: string) => {
    const version = Number(
      row(
        'SELECT COALESCE(MAX(id), 0) AS v FROM order_audit_log WHERE order_id = ? AND order_item_id = ?',
        orderId,
        itemId,
      ).v,
    );
    return call(
      'PATCH',
      `/api/orders/${orderId}/items/${itemId}/edit`,
      { quantity, expected_edit_version: version },
      { ...authHeader, 'Idempotency-Key': key },
    );
  };

  try {
    const chargesSaved = await call('PUT', '/api/settings/charges', { charges: CHARGES });
    assertEqualOrThrow(chargesSaved.status, 200, 'service and packaging charges configured');

    console.log('\n1. POST /api/orders: add-ons, variant, owner price override');
    const createdA = await call('POST', '/api/orders', {
      type: 'dine_in',
      items: [
        { product_id: 'prod-burger', quantity: 2, addons: [{ id: 'addon-cheese', quantity: 1 }] },
        { product_id: 'prod-pizza', variant_id: 'var-pizza-large', quantity: 1 },
        { product_id: 'prod-lassi', quantity: 2 },
        {
          product_id: 'prod-burger',
          quantity: 1,
          price_override: { price: 100, reason: 'Regular guest' },
        },
      ],
    });
    assertEqualOrThrow(createdA.status, 201, 'order A created');
    const orderA = createdA.data.order.id as number;
    const [a1, a2, a3, a4] = itemIds(orderA);
    expectItem('A create a1 burger x2 + cheese', a1, {
      subtotal: (12500 * 2 + 1500 * 2) / 100,
      tax: (700 + 700) / 100,
      total: (28000 + 1400) / 100,
    });
    expectItem('A create a2 large pizza', a2, {
      subtotal: 30000 / 100,
      tax: (750 + 750) / 100,
      total: (30000 + 1500) / 100,
    });
    expectItem('A create a3 inclusive lassi x2', a3, {
      subtotal: (10500 * 2) / 100,
      tax: (500 + 500) / 100,
      total: 21000 / 100,
    });
    expectItem('A create a4 overridden burger', a4, {
      subtotal: 10000 / 100,
      tax: (250 + 250) / 100,
      total: (10000 + 500) / 100,
    });
    const a4Row = row('SELECT * FROM order_items WHERE id = ?', a4);
    expectFields('A create a4 override columns', a4Row, {
      unit_price: 100,
      original_unit_price: 125,
      price_overridden: 1,
    });
    expectOrder('A create', orderA, {
      subtotal: (28000 + 30000 + 21000 + 10000) / 100,
      tax: (1400 + 1500 + 1000 + 500 + 100) / 100,
      service: 8900 / 100,
      packaging: 2000 / 100,
      total: (89000 + (1400 + 1500 + 500 + 100) + 2000 + 8900) / 100,
      charges: 'service_charge=89, packaging_charge=20',
    });

    console.log('\n9a. POST /api/bills/generate copies the order money');
    const billARes = await call('POST', '/api/bills/generate', { order_id: orderA });
    assertEqualOrThrow(billARes.status, 201, 'bill A generated');
    const billA = billARes.data.bill.id as number;
    expectBill('A bill generated', billA, {
      subtotal: 89000 / 100,
      tax: 4500 / 100,
      service: 8900 / 100,
      packaging: 2000 / 100,
      total: 103400 / 100,
      balance: 103400 / 100,
      charges: 'service_charge=89, packaging_charge=20',
    });

    console.log('\n2. POST /:id/items syncs the order and its unpaid bill');
    const addedA = await call('POST', `/api/orders/${orderA}/items`, {
      items: [
        { product_id: 'prod-burger', quantity: 1, addons: [{ id: 'addon-bacon', quantity: 1 }] },
      ],
    });
    assertEqualOrThrow(addedA.status, 200, 'burger + bacon added to order A');
    const a5 = newestItemId(orderA);
    expectItem('A add a5 burger + bacon', a5, {
      subtotal: (12500 + 2500) / 100,
      tax: (375 + 375) / 100,
      total: (15000 + 750) / 100,
    });
    expectItem('A add a1 unchanged', a1, { subtotal: 280, tax: 14, total: 294 });
    expectOrder('A add items', orderA, {
      subtotal: (89000 + 15000) / 100,
      tax: (1400 + 1500 + 1000 + 500 + 750 + 100) / 100,
      service: 10400 / 100,
      packaging: 20,
      total: (104000 + (1400 + 1500 + 500 + 750 + 100) + 2000 + 10400) / 100,
      charges: 'service_charge=104, packaging_charge=20',
    });
    expectBill('A bill after add items', billA, {
      subtotal: 104000 / 100,
      tax: 5250 / 100,
      service: 10400 / 100,
      packaging: 20,
      total: 120650 / 100,
      balance: 120650 / 100,
    });

    console.log('\n6a. Item discount, percentage, includes add-ons');
    const itemPct = await call('PATCH', `/api/orders/${orderA}/items/${a1}/discount`, {
      discount_type: 'percentage',
      discount_value: 10,
    });
    assertEqualOrThrow(itemPct.status, 200, '10% item discount on a1');
    expectItem('A item % discount a1', a1, {
      subtotal: (28000 - 2800) / 100,
      discount: ((12500 * 2 + 1500 * 2) * 10) / 100 / 100,
      tax: (630 + 630) / 100,
      total: (25200 + 1260) / 100,
    });
    expectOrder('A item % discount', orderA, {
      subtotal: (104000 - 2800) / 100,
      tax: (1260 + 1500 + 1000 + 500 + 750 + 100) / 100,
      service: 10120 / 100,
      packaging: 20,
      total: (101200 + (1260 + 1500 + 500 + 750 + 100) + 2000 + 10120) / 100,
      charges: 'service_charge=101.2, packaging_charge=20',
    });
    expectBill('A bill after item % discount', billA, {
      subtotal: 101200 / 100,
      tax: 5110 / 100,
      service: 10120 / 100,
      packaging: 20,
      total: 117430 / 100,
      balance: 117430 / 100,
    });

    console.log('\n6b. Item discount, amount');
    const itemAmt = await call('PATCH', `/api/orders/${orderA}/items/${a2}/discount`, {
      discount_type: 'amount',
      discount_value: 30,
    });
    assertEqualOrThrow(itemAmt.status, 200, '30.00 item discount on a2');
    expectItem('A item amount discount a2', a2, {
      subtotal: (30000 - 3000) / 100,
      discount: 3000 / 100,
      tax: (675 + 675) / 100,
      total: (27000 + 1350) / 100,
    });
    expectOrder('A item amount discount', orderA, {
      subtotal: (101200 - 3000) / 100,
      tax: (1260 + 1350 + 1000 + 500 + 750 + 100) / 100,
      service: 9820 / 100,
      packaging: 20,
      total: (98200 + (1260 + 1350 + 500 + 750 + 100) + 2000 + 9820) / 100,
      charges: 'service_charge=98.2, packaging_charge=20',
    });
    expectBill('A bill after item amount discount', billA, {
      subtotal: 98200 / 100,
      tax: 4960 / 100,
      service: 9820 / 100,
      packaging: 20,
      total: 113980 / 100,
      balance: 113980 / 100,
    });

    console.log('\n6c. Order discount, percentage: item tax scales, net-basis service follows');
    const orderPct = await call('PATCH', `/api/orders/${orderA}/discount`, {
      discount_type: 'percentage',
      discount_value: 20,
    });
    assertEqualOrThrow(orderPct.status, 200, '20% order discount on A');
    expectItem('A order % discount leaves a1 tax undiscounted', a1, {
      subtotal: 252,
      discount: 28,
      tax: 12.6,
      total: 264.6,
    });
    expectOrder('A order % discount', orderA, {
      subtotal: 98200 / 100,
      discount: (98200 * 20) / 100 / 100,
      tax: (504 + 504 + (540 + 540) + (400 + 400) + (200 + 200) + (300 + 300) + (50 + 50)) / 100,
      service: 7856 / 100,
      packaging: 20,
      total: (78560 + (3988 - 800) + 2000 + 7856) / 100,
      charges: 'service_charge=78.56, packaging_charge=20',
    });
    expectBill('A bill after order % discount', billA, {
      subtotal: 98200 / 100,
      discount: 19640 / 100,
      tax: 3988 / 100,
      service: 7856 / 100,
      packaging: 20,
      total: 91604 / 100,
      balance: 91604 / 100,
    });

    console.log('\n6d. Order discount, amount: ratio 0.9, document rounding remainders');
    const orderAmt = await call('PATCH', `/api/orders/${orderA}/discount`, {
      discount_type: 'amount',
      discount_value: 98.2,
    });
    assertEqualOrThrow(orderAmt.status, 200, '98.20 order discount on A');
    // a2 and a5 scale to x.xx5; the two spare paise go to rate-a on a2 then a5.
    expectOrder('A order amount discount', orderA, {
      subtotal: 98200 / 100,
      discount: 9820 / 100,
      tax: (567 + 567 + (608 + 607) + (450 + 450) + (225 + 225) + (338 + 337) + (50 + 50)) / 100,
      service: 8838 / 100,
      packaging: 20,
      total: (88380 + (4474 - 900) + 2000 + 8838) / 100,
      charges: 'service_charge=88.38, packaging_charge=20',
    });
    expectBill('A bill after order amount discount', billA, {
      subtotal: 98200 / 100,
      discount: 9820 / 100,
      tax: 4474 / 100,
      service: 8838 / 100,
      packaging: 20,
      total: 102792 / 100,
      balance: 102792 / 100,
    });

    console.log('\n6e. POST /api/bills/:id/applyDiscount replaces the order discount');
    const billPct = await call('POST', `/api/bills/${billA}/applyDiscount`, {
      type: 'percentage',
      value: 5,
    });
    assertEqualOrThrow(billPct.status, 200, '5% bill discount on A');
    // Ratio 0.95: a1 and a4 end in .5 paise, so rate-a a1, rate-a a4, rate-b a1 take the 3 paise.
    expectBill('A bill discount', billA, {
      subtotal: 98200 / 100,
      discount: (98200 * 5) / 100 / 100,
      tax: (599 + 599 + (641 + 641) + (475 + 475) + (238 + 237) + (356 + 356) + (50 + 50)) / 100,
      service: 9329 / 100,
      packaging: 20,
      total: (93290 + (4717 - 950) + 2000 + 9329) / 100,
      balance: 108386 / 100,
    });
    expectOrder('A order after bill discount', orderA, {
      subtotal: 98200 / 100,
      discount: 4910 / 100,
      tax: 4717 / 100,
      service: 9329 / 100,
      packaging: 20,
      total: 108386 / 100,
      charges: 'service_charge=93.29, packaging_charge=20',
    });

    console.log('\n5a. Cancel a pending item: order discount re-scales');
    const cancelA4 = await call('PATCH', `/api/orders/${orderA}/items/${a4}/cancel`, {
      reason: 'Guest changed mind',
    });
    assertEqualOrThrow(cancelA4.status, 200, 'a4 cancelled');
    expectItem('A cancel a4 keeps its money', a4, {
      subtotal: 100,
      tax: 5,
      total: 105,
      status: 'cancelled',
    });
    expectOrder('A cancel a4', orderA, {
      subtotal: (98200 - 10000) / 100,
      discount: (88200 * 5) / 100 / 100,
      tax: (599 + 599 + (641 + 641) + (475 + 475) + (356 + 356) + (50 + 50)) / 100,
      service: 8379 / 100,
      packaging: 20,
      total: (83790 + (4242 - 950) + 2000 + 8379) / 100,
      charges: 'service_charge=83.79, packaging_charge=20',
    });
    expectBill('A bill after cancel', billA, {
      subtotal: 88200 / 100,
      discount: 4410 / 100,
      tax: 4242 / 100,
      service: 8379 / 100,
      packaging: 20,
      total: 97461 / 100,
      balance: 97461 / 100,
    });

    console.log('\n5b. Void a started item: mirrored void_adjustment line');
    setItemStatus(a3, 'preparing');
    const voidA3 = await call('PATCH', `/api/orders/${orderA}/items/${a3}/cancel`, {
      override_pin: '1234',
      reason: 'Spilled',
    });
    assertEqualOrThrow(voidA3.status, 200, 'a3 voided with the manager PIN');
    expectItem('A void a3', a3, { subtotal: 210, tax: 10, total: 210, status: 'voided' });
    const voidRow = row(
      "SELECT * FROM order_items WHERE order_id = ? AND status = 'void_adjustment'",
      orderA,
    );
    expectItem('A void adjustment row', voidRow.id, {
      subtotal: -21000 / 100,
      tax: -1000 / 100,
      total: -21000 / 100,
      status: 'void_adjustment',
      quantity: 2,
    });
    expectOrder('A void a3', orderA, {
      subtotal: (88200 - 21000) / 100,
      discount: (67200 * 5) / 100 / 100,
      tax: (599 + 599 + (641 + 641) + (356 + 356) + (50 + 50)) / 100,
      service: 6384 / 100,
      packaging: 20,
      total: (63840 + 3292 + 2000 + 6384) / 100,
      charges: 'service_charge=63.84, packaging_charge=20',
    });
    expectBill('A bill after void', billA, {
      subtotal: 67200 / 100,
      discount: 3360 / 100,
      tax: 3292 / 100,
      service: 6384 / 100,
      packaging: 20,
      total: 75516 / 100,
      balance: 75516 / 100,
    });

    console.log('\n5c. Restore the cancelled item');
    const restoreA4 = await call('PATCH', `/api/orders/${orderA}/items/${a4}/restore`, {});
    assertEqualOrThrow(restoreA4.status, 200, 'a4 restored');
    expectItem('A restore a4', a4, { subtotal: 100, tax: 5, total: 105 });
    expectOrder('A restore a4', orderA, {
      subtotal: (67200 + 10000) / 100,
      discount: (77200 * 5) / 100 / 100,
      tax: (599 + 599 + (641 + 641) + (238 + 237) + (356 + 356) + (50 + 50)) / 100,
      service: 7334 / 100,
      packaging: 20,
      total: (73340 + 3767 + 2000 + 7334) / 100,
      charges: 'service_charge=73.34, packaging_charge=20',
    });
    expectBill('A bill after restore', billA, {
      subtotal: 77200 / 100,
      discount: 3860 / 100,
      tax: 3767 / 100,
      service: 7334 / 100,
      packaging: 20,
      total: 86441 / 100,
      balance: 86441 / 100,
    });

    console.log('\n7. Price override on a line carrying an item discount keeps the amount');
    const overrideA1 = await call('PATCH', `/api/orders/${orderA}/items/${a1}/price`, {
      price: 110,
      reason: 'Manager special',
    });
    assertEqualOrThrow(overrideA1.status, 200, 'a1 overridden to 110');
    expectItem('A override a1', a1, {
      subtotal: (11000 * 2 + 1500 * 2 - 2800) / 100,
      discount: 2800 / 100,
      tax: (555 + 555) / 100,
      total: (22200 + 1110) / 100,
    });
    expectFields('A override a1 columns', row('SELECT * FROM order_items WHERE id = ?', a1), {
      unit_price: 110,
      original_unit_price: 125,
      price_overridden: 1,
    });
    // Sum 36.245 rounds to 36.25: a4 (.5 paise) takes two, then rate-a a1 (first .25 line).
    expectOrder('A override a1', orderA, {
      subtotal: (22200 + 27000 + 10000 + 15000) / 100,
      discount: (74200 * 5) / 100 / 100,
      tax: (528 + 527 + (641 + 641) + (238 + 238) + (356 + 356) + (50 + 50)) / 100,
      service: 7049 / 100,
      packaging: 20,
      total: (70490 + 3625 + 2000 + 7049) / 100,
      charges: 'service_charge=70.49, packaging_charge=20',
    });
    expectBill('A bill after override', billA, {
      subtotal: 74200 / 100,
      discount: 3710 / 100,
      tax: 3625 / 100,
      service: 7049 / 100,
      packaging: 20,
      total: 83164 / 100,
      balance: 83164 / 100,
    });

    console.log('\n8a. PATCH /:id/customer recomputes without moving money');
    const customerA = await call('PATCH', `/api/orders/${orderA}/customer`, {
      customer_id: 'cust-pp',
    });
    assertEqualOrThrow(customerA.status, 200, 'customer attached to A');
    expectOrder('A customer change', orderA, {
      subtotal: 742,
      discount: 37.1,
      tax: 36.25,
      service: 70.49,
      packaging: 20,
      total: 831.64,
      charges: 'service_charge=70.49, packaging_charge=20',
    });
    expectBill('A bill after customer change', billA, {
      subtotal: 742,
      discount: 37.1,
      tax: 36.25,
      service: 70.49,
      packaging: 20,
      total: 831.64,
      balance: 831.64,
    });

    console.log('\n8b. Convert to takeaway with a takeaway charge configured');
    const convertA = await call('PATCH', `/api/orders/${orderA}/convert-to-takeaway`, {});
    assertEqualOrThrow(convertA.status, 200, 'A converted to takeaway');
    assertEqualOrThrow(
      row('SELECT type FROM orders WHERE id = ?', orderA).type,
      'takeaway',
      'A is takeaway',
    );
    expectOrder('A convert keeps the dine-in service charge column', orderA, {
      subtotal: 742,
      discount: 37.1,
      tax: 36.25,
      service: 70.49,
      packaging: 20,
      total: 831.64,
      charges: 'packaging_charge=20',
    });
    expectBill('A bill after convert', billA, {
      subtotal: 742,
      discount: 37.1,
      tax: 36.25,
      service: 70.49,
      packaging: 20,
      total: 831.64,
      balance: 831.64,
      charges: 'packaging_charge=20',
    });

    console.log('\n3. PATCH /:orderId/items/:itemId/edit quantity paths');
    const createdB = await call('POST', '/api/orders', {
      type: 'dine_in',
      items: [
        { product_id: 'prod-burger', quantity: 2 },
        { product_id: 'prod-pizza', variant_id: 'var-pizza-small', quantity: 3 },
        { product_id: 'prod-burger', quantity: 3, addons: [{ id: 'addon-cheese', quantity: 1 }] },
        { product_id: 'prod-lassi', quantity: 2 },
      ],
    });
    assertEqualOrThrow(createdB.status, 201, 'order B created');
    const orderB = createdB.data.order.id as number;
    const [b1, b2, b3, b4] = itemIds(orderB);
    expectOrder('B create', orderB, {
      subtotal: (25000 + 60000 + 42000 + 21000) / 100,
      tax: (1250 + 3000 + 2100 + 1000 + 100) / 100,
      service: 14800 / 100,
      packaging: 20,
      total: (148000 + (1250 + 3000 + 2100 + 100) + 2000 + 14800) / 100,
      charges: 'service_charge=148, packaging_charge=20',
    });
    const billBRes = await call('POST', '/api/bills/generate', { order_id: orderB });
    assertEqualOrThrow(billBRes.status, 201, 'bill B generated');
    const billB = billBRes.data.bill.id as number;
    setItemStatus(b3, 'preparing');
    setItemStatus(b4, 'preparing');

    const editB1 = await editItemQuantity(orderB, b1, 4, 'pp-edit-b1-up');
    assertEqualOrThrow(editB1.status, 200, 'pending b1 2 -> 4');
    const b1n = newestItemId(orderB);
    expectItem('B pending up: old b1 cancelled', b1, {
      subtotal: 250,
      tax: 12.5,
      total: 262.5,
      status: 'cancelled',
    });
    expectItem('B pending up: replacement line', b1n, {
      subtotal: (12500 * 4) / 100,
      tax: (1250 + 1250) / 100,
      total: (50000 + 2500) / 100,
      quantity: 4,
    });
    expectOrder('B pending up', orderB, {
      subtotal: (60000 + 42000 + 21000 + 50000) / 100,
      tax: (3000 + 2100 + 1000 + 2500 + 100) / 100,
      service: 17300 / 100,
      packaging: 20,
      total: (173000 + (3000 + 2100 + 2500 + 100) + 2000 + 17300) / 100,
      charges: 'service_charge=173, packaging_charge=20',
    });
    expectBill('B bill after pending up', billB, {
      subtotal: 173000 / 100,
      tax: 8700 / 100,
      service: 17300 / 100,
      packaging: 20,
      total: 200000 / 100,
      balance: 200000 / 100,
    });

    const discountB2 = await call('PATCH', `/api/orders/${orderB}/items/${b2}/discount`, {
      discount_type: 'percentage',
      discount_value: 10,
    });
    assertEqualOrThrow(discountB2.status, 200, '10% item discount on b2');
    expectOrder('B b2 discounted', orderB, {
      subtotal: (173000 - 6000) / 100,
      tax: (2700 + 2100 + 1000 + 2500 + 100) / 100,
      service: 16700 / 100,
      packaging: 20,
      total: (167000 + (2700 + 2100 + 2500 + 100) + 2000 + 16700) / 100,
      charges: 'service_charge=167, packaging_charge=20',
    });
    const editB2 = await editItemQuantity(orderB, b2, 2, 'pp-edit-b2-down');
    assertEqualOrThrow(editB2.status, 200, 'pending discounted b2 3 -> 2');
    const b2n = newestItemId(orderB);
    expectItem('B pending down: old b2 cancelled', b2, {
      subtotal: 540,
      discount: 60,
      tax: 27,
      total: 567,
      status: 'cancelled',
    });
    expectItem('B pending down: percentage re-applied to the new base', b2n, {
      subtotal: (20000 * 2 - 4000) / 100,
      discount: (20000 * 2 * 10) / 100 / 100,
      tax: (900 + 900) / 100,
      total: (36000 + 1800) / 100,
      quantity: 2,
    });
    assertEqualOrThrow(
      row('SELECT variant_id FROM order_items WHERE id = ?', b2n).variant_id,
      'var-pizza-small',
      'B pending down keeps the variant',
    );
    expectOrder('B pending down', orderB, {
      subtotal: (167000 - 54000 + 36000) / 100,
      tax: (1800 + 2100 + 1000 + 2500 + 100) / 100,
      service: 14900 / 100,
      packaging: 20,
      total: (149000 + (1800 + 2100 + 2500 + 100) + 2000 + 14900) / 100,
      charges: 'service_charge=149, packaging_charge=20',
    });

    const discountB3 = await call('PATCH', `/api/orders/${orderB}/items/${b3}/discount`, {
      discount_type: 'amount',
      discount_value: 20,
    });
    assertEqualOrThrow(discountB3.status, 200, '20.00 item discount on started b3');
    expectItem('B started b3 discounted', b3, {
      subtotal: (42000 - 2000) / 100,
      discount: 20,
      tax: (1000 + 1000) / 100,
      total: (40000 + 2000) / 100,
      status: 'preparing',
    });
    const editB3Down = await editItemQuantity(orderB, b3, 2, 'pp-edit-b3-down');
    assertEqualOrThrow(editB3Down.status, 200, 'started discounted b3 3 -> 2');
    expectItem('B started down: in place, amount kept', b3, {
      subtotal: ((12500 + 1500) * 2 - 2000) / 100,
      discount: 2000 / 100,
      tax: (650 + 650) / 100,
      total: (26000 + 1300) / 100,
      status: 'preparing',
      quantity: 2,
    });
    expectOrder('B started down', orderB, {
      subtotal: (149000 - 2000 - 40000 + 26000) / 100,
      tax: (1800 + 1300 + 1000 + 2500 + 100) / 100,
      service: 13300 / 100,
      packaging: 20,
      total: (133000 + (1800 + 1300 + 2500 + 100) + 2000 + 13300) / 100,
      charges: 'service_charge=133, packaging_charge=20',
    });

    const editB3Up = await editItemQuantity(orderB, b3, 4, 'pp-edit-b3-up');
    assertEqualOrThrow(editB3Up.status, 200, 'started discounted b3 2 -> 4');
    const b3x = newestItemId(orderB);
    expectItem('B started up: original line untouched', b3, {
      subtotal: 260,
      discount: 20,
      tax: 13,
      total: 273,
      status: 'preparing',
      quantity: 2,
    });
    expectItem('B started up: extra line carries no amount discount', b3x, {
      subtotal: ((12500 + 1500) * 2) / 100,
      tax: (700 + 700) / 100,
      total: (28000 + 1400) / 100,
      quantity: 2,
    });
    expectOrder('B started up with discount', orderB, {
      subtotal: (133000 + 28000) / 100,
      tax: (1800 + 1300 + 1000 + 2500 + 1400 + 100) / 100,
      service: 16100 / 100,
      packaging: 20,
      total: (161000 + (1800 + 1300 + 2500 + 1400 + 100) + 2000 + 16100) / 100,
      charges: 'service_charge=161, packaging_charge=20',
    });

    const editB4Up = await editItemQuantity(orderB, b4, 3, 'pp-edit-b4-up');
    assertEqualOrThrow(editB4Up.status, 200, 'started inclusive b4 2 -> 3');
    const b4x = newestItemId(orderB);
    expectItem('B started up without discount: original b4', b4, {
      subtotal: 210,
      tax: 10,
      total: 210,
      status: 'preparing',
      quantity: 2,
    });
    expectItem('B started up without discount: extra lassi', b4x, {
      subtotal: 10500 / 100,
      tax: (250 + 250) / 100,
      total: 10500 / 100,
      quantity: 1,
    });
    expectOrder('B started up without discount', orderB, {
      subtotal: (161000 + 10500) / 100,
      tax: (8100 + 500) / 100,
      service: 17150 / 100,
      packaging: 20,
      total: (171500 + 7100 + 2000 + 17150) / 100,
      charges: 'service_charge=171.5, packaging_charge=20',
    });

    const discountB1n = await call('PATCH', `/api/orders/${orderB}/items/${b1n}/discount`, {
      discount_type: 'amount',
      discount_value: 20,
    });
    assertEqualOrThrow(discountB1n.status, 200, '20.00 item discount on pending b1n');
    const editB1nUp = await editItemQuantity(orderB, b1n, 6, 'pp-edit-b1n-up');
    assertEqualOrThrow(editB1nUp.status, 200, 'pending discounted b1n 4 -> 6');
    const b1m = newestItemId(orderB);
    expectItem('B pending up with amount discount: old line', b1n, {
      subtotal: 480,
      discount: 20,
      tax: 24,
      total: 504,
      status: 'cancelled',
      quantity: 4,
    });
    expectItem('B pending up with amount discount: amount carried', b1m, {
      subtotal: (12500 * 6 - 2000) / 100,
      discount: 2000 / 100,
      tax: (1825 + 1825) / 100,
      total: (73000 + 3650) / 100,
      quantity: 6,
    });
    expectOrder('B pending up with amount discount', orderB, {
      subtotal: (171500 - 2000 - 48000 + 73000) / 100,
      tax: (1300 + 1000 + 1800 + 1400 + 500 + 3650 + 100) / 100,
      service: 19450 / 100,
      packaging: 20,
      total: (194500 + (1300 + 1800 + 1400 + 3650 + 100) + 2000 + 19450) / 100,
      charges: 'service_charge=194.5, packaging_charge=20',
    });
    expectBill('B bill after item edits', billB, {
      subtotal: 194500 / 100,
      tax: 9750 / 100,
      service: 19450 / 100,
      packaging: 20,
      total: 224200 / 100,
      balance: 224200 / 100,
    });

    console.log('\n4. POST /:id/edit (applyOrderEditInTxn), preview and save');
    const createdD = await call('POST', '/api/orders', {
      type: 'takeaway',
      items: [
        { product_id: 'prod-burger', quantity: 2 },
        { product_id: 'prod-pizza', variant_id: 'var-pizza-small', quantity: 1 },
        { product_id: 'prod-lassi', quantity: 1 },
      ],
    });
    assertEqualOrThrow(createdD.status, 201, 'order D created');
    const orderD = createdD.data.order.id as number;
    const [d1, d2, d3] = itemIds(orderD);
    expectOrder('D create', orderD, {
      subtotal: (25000 + 20000 + 10500) / 100,
      tax: (1250 + 1000 + 500 + 100) / 100,
      service: 0,
      packaging: 20,
      total: (55500 + (1250 + 1000 + 100) + 2000) / 100,
      charges: 'packaging_charge=20',
    });
    const discountD3 = await call('PATCH', `/api/orders/${orderD}/items/${d3}/discount`, {
      discount_type: 'percentage',
      discount_value: 10,
    });
    assertEqualOrThrow(discountD3.status, 200, '10% item discount on inclusive d3');
    expectItem('D inclusive d3 discounted', d3, {
      subtotal: (10500 - 1050) / 100,
      discount: 1050 / 100,
      tax: (225 + 225) / 100,
      total: 9450 / 100,
    });
    const billDRes = await call('POST', '/api/bills/generate', { order_id: orderD });
    assertEqualOrThrow(billDRes.status, 201, 'bill D generated');
    const billD = billDRes.data.bill.id as number;
    expectBill('D bill generated', billD, {
      subtotal: 54450 / 100,
      tax: (1250 + 1000 + 450 + 100) / 100,
      service: 0,
      packaging: 20,
      total: (54450 + 2350 + 2000) / 100,
      balance: 58800 / 100,
    });
    setItemStatus(d2, 'preparing');

    const firstEdit = [
      { id: d1, quantity: 4 },
      { id: d2, quantity: 2 },
      { id: d3, quantity: 2 },
    ];
    const previewD = await call('POST', `/api/orders/${orderD}/edit`, {
      preview: true,
      items: firstEdit,
    });
    assertEqualOrThrow(previewD.status, 200, 'order edit preview answers');
    const editedDTotal = (50000 + 20000 + 20000 + 18900 + (2500 + 1000 + 1000 + 100) + 2000) / 100;
    expectFields('D edit preview', previewD.data, {
      order_total: editedDTotal,
      bill_total: editedDTotal,
      paid_amount: 0,
      balance: editedDTotal,
      payment_status: 'unpaid',
    });
    expectOrder('D preview rolled back', orderD, {
      subtotal: 544.5,
      tax: 28,
      service: 0,
      packaging: 20,
      total: 588,
      charges: 'packaging_charge=20',
    });
    expectItem('D preview rolled back d1', d1, {
      subtotal: 250,
      tax: 12.5,
      total: 262.5,
      quantity: 2,
    });

    const savedD = await call('POST', `/api/orders/${orderD}/edit`, {
      items: firstEdit,
      expected_version: previewD.data.version,
      approver_id: ownerId,
      override_pin: '5678',
    });
    assertEqualOrThrow(savedD.status, 200, 'order edit saved');
    assertEqualOrThrow(savedD.data.order_total, editedDTotal, 'D edit result order_total');
    const d2x = newestItemId(orderD);
    expectItem('D edit pending d1 up in place', d1, {
      subtotal: (12500 * 4) / 100,
      tax: (1250 + 1250) / 100,
      total: 52500 / 100,
      quantity: 4,
    });
    expectItem('D edit started d2 untouched', d2, {
      subtotal: 200,
      tax: 10,
      total: 210,
      status: 'preparing',
      quantity: 1,
    });
    expectItem('D edit started d2 extra unit line', d2x, {
      subtotal: 20000 / 100,
      tax: (500 + 500) / 100,
      total: 21000 / 100,
      quantity: 1,
    });
    expectItem('D edit inclusive d3 up keeps its percentage', d3, {
      subtotal: (10500 * 2 - 2100) / 100,
      discount: (10500 * 2 * 10) / 100 / 100,
      tax: (450 + 450) / 100,
      total: 18900 / 100,
      quantity: 2,
    });
    expectOrder('D edit saved', orderD, {
      subtotal: (50000 + 20000 + 20000 + 18900) / 100,
      tax: (2500 + 1000 + 1000 + 900 + 100) / 100,
      service: 0,
      packaging: 20,
      total: editedDTotal,
      charges: 'packaging_charge=20',
    });
    expectBill('D bill after edit', billD, {
      subtotal: 108900 / 100,
      tax: 5500 / 100,
      service: 0,
      packaging: 20,
      total: editedDTotal,
      balance: editedDTotal,
    });

    const secondEdit = [
      { id: d1, quantity: 2 },
      { id: d2, quantity: 1 },
      { id: d3, quantity: 2 },
    ];
    const previewD2 = await call('POST', `/api/orders/${orderD}/edit`, {
      preview: true,
      items: secondEdit,
    });
    assertEqualOrThrow(previewD2.status, 200, 'second edit preview answers');
    const savedD2 = await call('POST', `/api/orders/${orderD}/edit`, {
      items: secondEdit,
      expected_version: previewD2.data.version,
      approver_id: ownerId,
      override_pin: '5678',
    });
    assertEqualOrThrow(savedD2.status, 200, 'second order edit saved');
    expectItem('D edit pending d1 down in place', d1, {
      subtotal: 25000 / 100,
      tax: (625 + 625) / 100,
      total: 26250 / 100,
      quantity: 2,
    });
    expectItem('D edit removed line is cancelled', d2x, {
      subtotal: 200,
      tax: 10,
      total: 210,
      status: 'cancelled',
    });
    expectOrder('D second edit', orderD, {
      subtotal: (25000 + 20000 + 18900) / 100,
      tax: (1250 + 1000 + 900 + 100) / 100,
      service: 0,
      packaging: 20,
      total: (63900 + (1250 + 1000 + 100) + 2000) / 100,
      charges: 'packaging_charge=20',
    });
    expectBill('D bill after second edit', billD, {
      subtotal: 63900 / 100,
      tax: 3250 / 100,
      service: 0,
      packaging: 20,
      total: 68250 / 100,
      balance: 68250 / 100,
    });

    console.log('\n9b. PATCH /api/bills/:id/charges waive and un-waive, then split check');
    const createdC = await call('POST', '/api/orders', {
      type: 'dine_in',
      items: [
        { product_id: 'prod-pizza', variant_id: 'var-pizza-small', quantity: 1 },
        { product_id: 'prod-lassi', quantity: 2 },
      ],
    });
    assertEqualOrThrow(createdC.status, 201, 'order C created');
    const orderC = createdC.data.order.id as number;
    const [c1, c2] = itemIds(orderC);
    const billCRes = await call('POST', '/api/bills/generate', { order_id: orderC });
    assertEqualOrThrow(billCRes.status, 201, 'bill C generated');
    const billC = billCRes.data.bill.id as number;
    expectBill('C bill generated', billC, {
      subtotal: (20000 + 21000) / 100,
      tax: (1000 + 1000 + 100) / 100,
      service: 4100 / 100,
      packaging: 20,
      total: (41000 + (1000 + 100) + 2000 + 4100) / 100,
      balance: 48200 / 100,
      charges: 'service_charge=41, packaging_charge=20',
    });

    const waived = await call('PATCH', `/api/bills/${billC}/charges`, {
      charge_id: 'service_charge',
      waived: true,
    });
    assertEqualOrThrow(waived.status, 200, 'service charge waived on bill C');
    expectOrder('C service waived', orderC, {
      subtotal: 410,
      tax: 21,
      service: 0,
      packaging: 20,
      total: (41000 + 1100 + 2000) / 100,
      charges: 'service_charge=0 waived, packaging_charge=20',
    });
    expectBill('C bill service waived', billC, {
      subtotal: 410,
      tax: 21,
      service: 0,
      packaging: 20,
      total: 44100 / 100,
      balance: 44100 / 100,
      charges: 'service_charge=0 waived, packaging_charge=20',
    });

    const unwaived = await call('PATCH', `/api/bills/${billC}/charges`, {
      charge_id: 'service_charge',
      waived: false,
    });
    assertEqualOrThrow(unwaived.status, 200, 'service charge restored on bill C');
    expectBill('C bill service restored', billC, {
      subtotal: 410,
      tax: 21,
      service: 41,
      packaging: 20,
      total: 482,
      balance: 482,
      charges: 'service_charge=41, packaging_charge=20',
    });

    const split = await call('POST', `/api/bills/${billC}/split-check`, {
      checks: [
        { label: 'Guest 1', items: [{ order_item_id: c1, quantity: 1 }] },
        { label: 'Guest 2', items: [{ order_item_id: c2, quantity: 2 }] },
      ],
    });
    assertEqualOrThrow(split.status, 201, 'bill C split into two checks');
    const [check1, check2] = split.data.bills.map((bill: { id: number }) => bill.id);
    assertEqualOrThrow(check1, billC, 'the first check reuses the source bill');
    // Equal weights (210 each): item tax follows its line, the packaging tax halves.
    expectBill('C check 1 (exclusive pizza)', check1, {
      subtotal: 41000 / 2 / 100,
      tax: (500 + 500 + 25 + 25) / 100,
      service: 4100 / 2 / 100,
      packaging: 2000 / 2 / 100,
      total: (20500 + 1050 + 1000 + 2050) / 100,
      balance: 24600 / 100,
      charges: 'service_charge=20.5, packaging_charge=10',
    });
    expectBill('C check 2 (inclusive lassi)', check2, {
      subtotal: 41000 / 2 / 100,
      tax: (500 + 500 + 25 + 25) / 100,
      service: 4100 / 2 / 100,
      packaging: 2000 / 2 / 100,
      total: (20500 + 50 + 1000 + 2050) / 100,
      balance: 23600 / 100,
      charges: 'service_charge=20.5, packaging_charge=10',
    });
    expectOrder('C order unchanged by split', orderC, {
      subtotal: 410,
      tax: 21,
      service: 41,
      packaging: 20,
      total: 482,
      charges: 'service_charge=41, packaging_charge=20',
    });

    console.log('\n10. Item refund and amount refunds on a paid, discounted bill');
    const createdE = await call('POST', '/api/orders', {
      type: 'takeaway',
      items: [
        { product_id: 'prod-burger', quantity: 2, addons: [{ id: 'addon-bacon', quantity: 1 }] },
        { product_id: 'prod-lassi', quantity: 1 },
      ],
    });
    assertEqualOrThrow(createdE.status, 201, 'order E created');
    const orderE = createdE.data.order.id as number;
    const [e1, e2] = itemIds(orderE);
    const discountE = await call('PATCH', `/api/orders/${orderE}/discount`, {
      discount_type: 'percentage',
      discount_value: 10,
    });
    assertEqualOrThrow(discountE.status, 200, '10% order discount on E');
    const paidE = {
      subtotal: (30000 + 10500) / 100,
      discount: (40500 * 10) / 100 / 100,
      tax: (675 + 675 + (225 + 225) + (50 + 50)) / 100,
      service: 0,
      packaging: 20,
      total: (36450 + (1350 + 100) + 2000) / 100,
      charges: 'packaging_charge=20',
    };
    expectOrder('E discounted', orderE, paidE);
    const billERes = await call('POST', '/api/bills/generate', { order_id: orderE });
    assertEqualOrThrow(billERes.status, 201, 'bill E generated');
    const billE = billERes.data.bill.id as number;
    const payE = await call('POST', `/api/bills/${billE}/payment`, {
      method: 'cash',
      amount: null,
    });
    assertEqualOrThrow(payE.status, 200, 'bill E paid in full');
    const paidBillE = { ...paidE, balance: 0 };
    expectBill('E bill paid', billE, paidBillE);
    assertEqualOrThrow(
      row('SELECT paid_amount FROM bills WHERE id = ?', billE).paid_amount,
      39900 / 100,
      'E paid amount',
    );
    setItemStatus(e1, 'served');

    const refundApproval = { method: 'cash', override_pin: '1234', approver_id: managerId };
    const itemRefund = await call('POST', '/api/refunds', {
      bill_id: billE,
      order_item_id: e1,
      reason: 'Cold food',
      ...refundApproval,
    });
    assertEqualOrThrow(itemRefund.status, 201, 'e1 refunded');
    assertEqualOrThrow(
      itemRefund.data.refund.amount_cents,
      (12500 + 2500) * 2 + 1500,
      'item refund pays back the line total, ignoring the order discount',
    );
    assertEqualOrThrow(
      itemRefund.data.bill.payment_status,
      'partially_refunded',
      'E partially refunded',
    );
    expectItem('E refunded line', e1, { subtotal: 300, tax: 15, total: 315, status: 'refunded' });
    expectItem('E untouched line', e2, { subtotal: 105, tax: 5, total: 105 });
    const refundRow = row(
      "SELECT * FROM order_items WHERE order_id = ? AND status = 'void_adjustment'",
      orderE,
    );
    expectItem('E refund adjustment row', refundRow.id, {
      subtotal: -30000 / 100,
      tax: -1500 / 100,
      total: -31500 / 100,
      status: 'void_adjustment',
      quantity: 2,
    });
    expectOrder('E order money unchanged by item refund', orderE, paidE);
    expectBill('E bill money unchanged by item refund', billE, paidBillE);

    const amountRefund = await call('POST', '/api/refunds', {
      bill_id: billE,
      amount: 50,
      ...refundApproval,
    });
    assertEqualOrThrow(amountRefund.status, 201, 'amount refund accepted');
    assertEqualOrThrow(amountRefund.data.refund.amount_cents, 5000, 'amount refund in minor units');
    assertEqualOrThrow(
      amountRefund.data.bill.payment_status,
      'partially_refunded',
      'E still partially refunded',
    );
    const finalRefund = await call('POST', '/api/refunds', {
      bill_id: billE,
      amount: (39900 - 31500 - 5000) / 100,
      ...refundApproval,
    });
    assertEqualOrThrow(finalRefund.status, 201, 'remaining balance refunded');
    assertEqualOrThrow(finalRefund.data.bill.payment_status, 'refunded', 'E fully refunded');
    expectOrder('E order money unchanged by amount refunds', orderE, paidE);
    expectBill('E bill money unchanged by amount refunds', billE, paidBillE);

    console.log('\n11. POST /api/tax/preview for the scenario 1 cart');
    const previewCart = await call('POST', '/api/tax/preview', {
      order_type: 'dine_in',
      items: [
        {
          product_id: 'prod-burger',
          quantity: 2,
          addons: [{ id: 'addon-cheese', quantity: 1, price: 15 }],
        },
        { product_id: 'prod-pizza', variant_id: 'var-pizza-large', quantity: 1 },
        { product_id: 'prod-lassi', quantity: 2 },
        {
          product_id: 'prod-burger',
          quantity: 1,
          price_override: { price: 100, reason: 'Regular guest' },
        },
      ],
    });
    assertEqualOrThrow(previewCart.status, 200, 'tax preview answers');
    const previewItems = previewCart.data.items;
    expectFields('preview line 1', previewItems[0], {
      subtotal: 280,
      tax_amount: 14,
      total: 294,
      tax_type: 'exclusive',
    });
    expectFields('preview line 2', previewItems[1], {
      subtotal: 300,
      tax_amount: 15,
      total: 315,
      tax_type: 'exclusive',
    });
    expectFields('preview line 3', previewItems[2], {
      subtotal: 210,
      tax_amount: 10,
      total: 210,
      tax_type: 'inclusive',
    });
    expectFields('preview line 4', previewItems[3], {
      unit_price: 100,
      subtotal: 100,
      tax_amount: 5,
      total: 105,
    });
    expectFields('preview summary matches order A at creation', previewCart.data.summary, {
      subtotal: 89000 / 100,
      discount_amount: 0,
      discounted_subtotal: 89000 / 100,
      tax_amount: 4500 / 100,
      service_charge: 8900 / 100,
      packaging_charge: 2000 / 100,
      delivery_charge: 0,
      round_off: 0,
      total: 103400 / 100,
    });

    const previewTampered = await call('POST', '/api/tax/preview', {
      order_type: 'dine_in',
      items: [
        {
          product_id: 'prod-burger',
          quantity: 2,
          addons: [{ id: 'addon-cheese', quantity: 1, price: 1 }],
        },
      ],
    });
    assertEqualOrThrow(previewTampered.status, 200, 'tampered add-on preview answers');
    expectFields(
      'tax preview prices add-ons from the catalog, not the client price',
      previewTampered.data.items[0],
      {
        subtotal: (12500 * 2 + 1500 * 2) / 100,
        tax_amount: (700 + 700) / 100,
        total: (28000 + 1400) / 100,
      },
    );
    expectFields('tax preview totals use the catalog add-on price', previewTampered.data.summary, {
      subtotal: 28000 / 100,
      tax_amount: (1400 + 100) / 100,
      service_charge: 2800 / 100,
      packaging_charge: 20,
      total: (28000 + 1500 + 2000 + 2800) / 100,
    });
    const previewPriceless = await call('POST', '/api/tax/preview', {
      order_type: 'dine_in',
      items: [
        { product_id: 'prod-burger', quantity: 2, addons: [{ id: 'addon-cheese', quantity: 1 }] },
      ],
    });
    assertEqualOrThrow(previewPriceless.status, 200, 'priceless add-on preview answers');
    expectFields(
      'tax preview prices an add-on sent without a price from the catalog',
      previewPriceless.data.items[0],
      {
        subtotal: (12500 * 2 + 1500 * 2) / 100,
        tax_amount: (700 + 700) / 100,
        total: (28000 + 1400) / 100,
      },
    );

    console.log('\n12. Bill payable rounding to a whole unit');
    const roundingPackVersion = installAndActivateTestTaxPack(db, {
      ...PACK,
      version: '1.0.1',
      payableRounding: { increment: '1', method: 'half_up' },
    });
    packagingTaxOverride('pricing-paths-packaging-tax-rounding', roundingPackVersion);
    const createdF = await call('POST', '/api/orders', {
      type: 'takeaway',
      items: [
        { product_id: 'prod-burger', quantity: 1, addons: [{ id: 'addon-bacon', quantity: 1 }] },
      ],
    });
    assertEqualOrThrow(createdF.status, 201, 'order F created');
    const orderF = createdF.data.order.id as number;
    const roundedF = {
      subtotal: 15000 / 100,
      tax: (375 + 375 + 50 + 50) / 100,
      service: 0,
      packaging: 20,
      total: (15000 + 850 + 2000) / 100,
      charges: 'packaging_charge=20',
    };
    expectOrder('F create keeps the exact total', orderF, roundedF);
    const billFRes = await call('POST', '/api/bills/generate', { order_id: orderF });
    assertEqualOrThrow(billFRes.status, 201, 'bill F generated');
    const billF = billFRes.data.bill.id as number;
    expectBill('F bill rounds 178.50 up', billF, {
      subtotal: 150,
      tax: 8.5,
      service: 0,
      packaging: 20,
      total: 17900 / 100,
      balance: 17900 / 100,
      roundOff: (17900 - 17850) / 100,
    });
    const addedF = await call('POST', `/api/orders/${orderF}/items`, {
      items: [{ product_id: 'prod-lassi', quantity: 1 }],
    });
    assertEqualOrThrow(addedF.status, 200, 'lassi added to F');
    const f2 = newestItemId(orderF);
    expectOrder('F add items', orderF, {
      subtotal: (15000 + 10500) / 100,
      tax: (750 + 500 + 100) / 100,
      service: 0,
      packaging: 20,
      total: (25500 + 850 + 2000) / 100,
      charges: 'packaging_charge=20',
    });
    expectBill('F bill rounds 283.50 up after add items', billF, {
      subtotal: 255,
      tax: 13.5,
      service: 0,
      packaging: 20,
      total: 28400 / 100,
      balance: 28400 / 100,
      roundOff: (28400 - 28350) / 100,
    });
    const cancelF2 = await call('PATCH', `/api/orders/${orderF}/items/${f2}/cancel`, {});
    assertEqualOrThrow(cancelF2.status, 200, 'lassi cancelled on F');
    expectOrder('F cancel', orderF, roundedF);
    expectBill('F bill rounds again after cancel', billF, {
      subtotal: 150,
      tax: 8.5,
      service: 0,
      packaging: 20,
      total: 179,
      balance: 179,
      roundOff: 0.5,
    });

    console.log('\nAll pricing paths pinned');
  } finally {
    server.close();
    closeDatabase();
    try {
      fs.rmSync(testDir, { recursive: true, force: true });
    } catch {}
  }
  process.exit(0);
}

main().catch((err: unknown) => {
  console.error('Test runner error:', err);
  process.exit(1);
});
