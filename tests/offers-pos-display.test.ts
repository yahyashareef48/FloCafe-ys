/**
 * Unit Test: the POS offer helpers behind the review fixes. Quote requests carry the reserved
 * table, the cart's offer unit price counts add-ons, "You saved" counts manual item discounts,
 * the owner's offer settings decide the discount and removal controls, rejected codes are read
 * from order responses, and add-items retry state keeps the offer selections it sent.
 *
 * Run: ts-node --transpile-only -P tests/tsconfig.json tests/offers-pos-display.test.ts
 */

import assert from 'node:assert/strict';
import path from 'node:path';

const ROOT = path.join(__dirname, '..');
const Module = require('module');
const frontendRequire = Module.createRequire(path.join(ROOT, 'frontend/package.json'));
const moduleApi = require('module') as {
  _resolveFilename: (...args: any[]) => string;
};
const originalResolveFilename = moduleApi._resolveFilename;
const zustandPath = frontendRequire.resolve('zustand');
moduleApi._resolveFilename = function (
  request: string,
  parent: any,
  isMain: boolean,
  options?: any,
) {
  const resolvedRequest =
    request === 'zustand'
      ? zustandPath
      : request === '@countries'
        ? path.resolve(ROOT, 'main/countries.ts')
        : request.startsWith('@shared/')
          ? path.resolve(ROOT, 'shared', request.slice('@shared/'.length))
          : request.startsWith('@/')
            ? path.resolve(ROOT, 'frontend/src', request.slice(2))
            : request;
  return originalResolveFilename.call(this, resolvedRequest, parent, isMain, options);
};

const {
  buildQuoteRequest,
  cartLineOfferUnitPrices,
  manualItemDiscounts,
} = require('../frontend/src/lib/cart-offers');
const {
  EMPTY_OFFER_SELECTIONS,
  isManualDiscountBlocked,
  manualDiscountAllowed,
  offerRemovalMode,
  offerSelectionsPayload,
  rejectedCoupons,
} = require('../frontend/src/lib/offer-selections');
const {
  buildAppendItemsFingerprint,
  getOrCreateAppendAttempt,
  readAppendAttempt,
} = require('../frontend/src/lib/append-attempt');

class MemoryStorage {
  values = new Map<string, string>();
  getItem(key: string) {
    return this.values.has(key) ? (this.values.get(key) as string) : null;
  }
  setItem(key: string, value: string) {
    this.values.set(key, value);
  }
  removeItem(key: string) {
    this.values.delete(key);
  }
}

const coffee: any = { id: 'coffee', name: 'Coffee', price: 60, sale_unit: 'each' };
const quoteInput = (tableId?: string | null) => ({
  items: [{ product: coffee, quantity: 1, addons: [] }],
  orderType: 'dine_in',
  onlinePlatform: '',
  customerId: null,
  tableId,
  waivedChargeIds: [],
  optedInChargeIds: [],
  selections: EMPTY_OFFER_SELECTIONS,
});

// Decision 8: a reserved table's guest is priced by the quote, so the table travels with it.
assert.equal(
  buildQuoteRequest(quoteInput('tbl-7')).table_id,
  'tbl-7',
  'the quote names the dine-in table',
);
assert.equal('table_id' in buildQuoteRequest(quoteInput(null)), false, 'no table, no table_id key');

// Decision 9: the per-unit offer price includes add-ons on both sides.
assert.deepEqual(
  cartLineOfferUnitPrices(60, 1, { gross: 80, discount: 16 }),
  { before: 80, after: 64 },
  '20% off a 60 coffee with a 20 add-on shows 80 -> 64, not 60 -> 44',
);
assert.deepEqual(
  cartLineOfferUnitPrices(60, 1, { gross: 80, discount: 12 }),
  { before: 80, after: 68 },
  'an offer that skips add-ons leaves their 20 in the unit price',
);
assert.deepEqual(
  cartLineOfferUnitPrices(60, 2, { gross: 160, discount: 32 }),
  { before: 80, after: 64 },
  'per unit on a quantity-2 line',
);
assert.deepEqual(
  cartLineOfferUnitPrices(60, 1, { gross: 60, discount: 12 }),
  { before: 60, after: 48 },
  'without add-ons the figures are unchanged',
);
assert.equal(cartLineOfferUnitPrices(60, 1, { gross: 60, discount: 0 }), null, 'no saving');

// Decision 9: "You saved" counts manual item discounts on live lines.
assert.equal(
  manualItemDiscounts([
    { status: 'pending', manual_discount_amount: 10 },
    { status: 'served', manual_discount_amount: 5 },
    { status: 'cancelled', manual_discount_amount: 7 },
    { status: 'voided', manual_discount_amount: 3 },
    { status: 'pending', manual_discount_amount: null },
  ]),
  15,
  'cancelled and voided lines do not count',
);
assert.equal(manualItemDiscounts(undefined), 0);

// Decision 3: the owner's settings decide the controls.
const on = { enabled: true, allow_manual_discount: true, remove_requires_pin: true };
assert.equal(manualDiscountAllowed(on, 12), true, 'allowed on top of offers');
assert.equal(
  manualDiscountAllowed({ ...on, allow_manual_discount: false }, 12),
  false,
  'off where an offer saving exists',
);
assert.equal(
  manualDiscountAllowed({ ...on, allow_manual_discount: false }, 0),
  true,
  'still allowed where no offer applies',
);
assert.equal(
  manualDiscountAllowed({ ...on, enabled: false, allow_manual_discount: false }, 12),
  true,
  'offers off changes nothing',
);
assert.equal(manualDiscountAllowed(null, 12), true, 'no offers cache changes nothing');
assert.equal(offerRemovalMode(on, { remove: true, create: true }), 'direct');
assert.equal(offerRemovalMode(on, { remove: false, create: true }), 'pin');
assert.equal(
  offerRemovalMode({ ...on, remove_requires_pin: false }, { remove: false, create: true }),
  null,
  'with the PIN off, only users who may remove offers see a remove action',
);
assert.equal(
  offerRemovalMode({ ...on, remove_requires_pin: false }, { remove: true, create: true }),
  'direct',
);
assert.equal(offerRemovalMode(on, { remove: false, create: false }), null);
assert.equal(
  isManualDiscountBlocked({ response: { status: 409, data: { code: 'manual_discount_blocked' } } }),
  true,
);
assert.equal(
  isManualDiscountBlocked({ response: { status: 409, data: { code: 'offers_changed' } } }),
  false,
);

// Decision 12: rejected codes are read from create and add-items responses.
assert.deepEqual(
  rejectedCoupons({
    order: {},
    rejected_coupons: [{ code: 'SAVE10', reason: 'used_up' }, { code: '' }, { reason: 'x' }],
  }),
  [{ code: 'SAVE10', reason: 'used_up' }],
);
assert.deepEqual(rejectedCoupons({ order: {} }), []);

// Decision 2: add-items retry state keeps the selections, and recovery can resend them.
const selections = offerSelectionsPayload({
  ...EMPTY_OFFER_SELECTIONS,
  suppressedOfferIds: ['happy-hour'],
});
const items = [{ product_id: 'coffee', quantity: 1 }];
const withSelections = buildAppendItemsFingerprint('order-1', items, undefined, selections);
assert.notEqual(
  withSelections,
  buildAppendItemsFingerprint('order-1', items, undefined, undefined),
  'a different offer choice is a different append',
);
assert.equal(
  buildAppendItemsFingerprint('order-1', items, undefined, undefined),
  JSON.stringify({ order_id: 'order-1', items }),
  'with offers off the fingerprint keeps its old shape',
);
const storage = new MemoryStorage();
getOrCreateAppendAttempt(storage, {
  userId: 'cashier',
  orderId: 'order-1',
  fingerprint: withSelections,
  createKey: () => 'append-key-1',
  items,
  offerSelections: selections,
});
const recovered = readAppendAttempt(storage, { userId: 'cashier' });
assert.deepEqual(
  recovered?.offerSelections,
  selections,
  'reload recovery reads back the offer selections the request sent',
);

console.log('All POS offer display checks passed');
