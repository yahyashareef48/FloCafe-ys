import assert from 'node:assert/strict';

import {
  OfferValidationError,
  evaluateOffers,
  normalizeOfferDefinition,
  offerIdsTimedForLine,
  offerLineGrossMinor,
} from '../shared/offers';
import type {
  EvaluateResult,
  OfferContext,
  OfferDefinition,
  OfferLineInput,
  OfferResolution,
} from '../shared/offers';

/** Behaviour of the pure offers engine. Every expected amount is worked out by hand in the
 *  comment beside it (largest-remainder shares are floor(total*w/W) plus one unit for the
 *  largest remainders, ties to the earlier line key). `tests/helpers/test-setup.ts` opens the
 *  SQLite database on import, so this pure suite uses `node:assert/strict` directly. */

const tests: [string, () => void][] = [];
function test(name: string, fn: () => void) {
  tests.push([name, fn]);
}

const ALL_DAYS = [0, 1, 2, 3, 4, 5, 6];
const FRIDAY = '2026-12-18';

function offer(raw: Record<string, unknown>, decimals = 2): OfferDefinition {
  return normalizeOfferDefinition({ revision: 1, name: String(raw.id), ...raw }, decimals);
}

function time(hhmm: string) {
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
}

function line(key: string, overrides: Partial<OfferLineInput> = {}): OfferLineInput {
  return {
    key,
    productId: key,
    variantId: null,
    categoryPath: [],
    tags: [],
    qty: 1,
    wholeUnits: true,
    unitGrossMinor: 1000,
    addonsGrossMinorPerUnit: 0,
    priceOverridden: false,
    minNetMinor: 0,
    at: { localDate: FRIDAY, minuteOfDay: time('16:30') },
    ...overrides,
  };
}

function context(overrides: Partial<OfferContext> = {}): OfferContext {
  return {
    orderType: 'dine_in',
    onlinePlatform: null,
    customer: null,
    manualOfferIds: [],
    couponOfferIds: [],
    suppressedOfferIds: [],
    ...overrides,
  };
}

function run(
  definitions: OfferDefinition[],
  lines: OfferLineInput[],
  ctx: OfferContext = context(),
  resolution: OfferResolution = 'best_for_customer',
  currencyDecimals = 2,
): EvaluateResult {
  return evaluateOffers({ definitions, lines, context: ctx, resolution, currencyDecimals });
}

function discounts(result: EvaluateResult): Record<string, number> {
  return Object.fromEntries(result.lines.map((entry) => [entry.key, entry.offerDiscountMinor]));
}

function reason(result: EvaluateResult, offerId: string) {
  return result.notApplied.find((entry) => entry.offerId === offerId)?.reason;
}

function allocation(result: EvaluateResult, key: string, offerId: string) {
  return result.lines
    .find((entry) => entry.key === key)
    ?.allocations.find((entry) => entry.offerId === offerId);
}

const happyHour = (overrides: Record<string, unknown> = {}) =>
  offer({
    id: 'happy',
    kind: 'item_discount',
    targets: { productIds: ['coffee', 'latte'] },
    schedule: { windows: [{ days: ALL_DAYS, start: '16:00', end: '18:00' }] },
    params: { mode: 'percent', value: 20 },
    ...overrides,
  });

const bogo = (overrides: Record<string, unknown> = {}) =>
  offer({
    id: 'bogo',
    kind: 'buy_x_get_y',
    params: {
      buy: { targets: { categoryIds: ['burgers'] }, qty: 1 },
      get: { targets: { categoryIds: ['burgers'] }, qty: 1, reward: { mode: 'free' } },
    },
    ...overrides,
  });

const burger = (key: string, overrides: Partial<OfferLineInput> = {}) =>
  line(key, { categoryPath: ['burgers', 'mains'], ...overrides });

// ── Item discounts ──────────────────────────────────────────────────────────

test('happy hour: lines priced inside the window get 20%, later lines do not', () => {
  const result = run(
    [happyHour()],
    [
      line('c1', { productId: 'coffee', qty: 2, unitGrossMinor: 450 }), // 900 * 20% = 180
      line('c2', { productId: 'coffee', at: { localDate: FRIDAY, minuteOfDay: time('18:01') } }),
      line('tea', { productId: 'tea' }),
    ],
  );
  assert.deepEqual(discounts(result), { c1: 180, c2: 0, tea: 0 });
  assert.deepEqual(result.lines[0].allocations, [
    { offerId: 'happy', revision: 1, amountMinor: 180 },
  ]);
  assert.deepEqual(result.applied, [
    {
      offerId: 'happy',
      revision: 1,
      name: 'happy',
      kind: 'item_discount',
      totalMinor: 180,
      lineKeys: ['c1'],
      applications: 2,
    },
  ]);
});

test('amount and fixed price, with and without add-ons', () => {
  const amountOff = offer({
    id: 'amount',
    kind: 'item_discount',
    targets: { productIds: ['wrap'] },
    params: { mode: 'amount', value: 200 },
  });
  // 3 units, 200 off each = 600 (add-ons untouched)
  let result = run([amountOff], [line('wrap', { qty: 3, addonsGrossMinorPerUnit: 300 })]);
  assert.deepEqual(discounts(result), { wrap: 600 });

  const fixed = (applyToAddons: boolean) =>
    offer({
      id: 'shawarma9',
      kind: 'item_discount',
      targets: { productIds: ['shawarma'] },
      params: { mode: 'fixed_price', value: 900, applyToAddons },
    });
  const shawarma = line('shawarma', { qty: 2, unitGrossMinor: 1200, addonsGrossMinorPerUnit: 150 });
  // item only: 2400 - 2*900 = 600; with add-ons: 2700 - 1800 = 900
  assert.deepEqual(discounts(run([fixed(false)], [shawarma])), { shawarma: 600 });
  assert.deepEqual(discounts(run([fixed(true)], [shawarma])), { shawarma: 900 });

  result = run([fixed(false)], [line('shawarma', { unitGrossMinor: 800 })]);
  assert.deepEqual(discounts(result), { shawarma: 0 });
  assert.equal(reason(result, 'shawarma9'), 'no_saving');
});

test('categories cover sub-categories; exclusions and tags', () => {
  const drinks = offer({
    id: 'drinks',
    kind: 'item_discount',
    targets: { categoryIds: ['drinks'], tags: ['Seasonal'], excludeProductIds: ['water'] },
    params: { mode: 'percent', value: 10 },
  });
  const result = run(
    [drinks],
    [
      line('cola', { categoryPath: ['soft', 'drinks'], unitGrossMinor: 500 }), // 50
      line('water', { categoryPath: ['drinks'], unitGrossMinor: 300 }),
      line('pie', { categoryPath: ['desserts'], tags: ['seasonal'], unitGrossMinor: 700 }), // 70
      line('steak', { categoryPath: ['mains'] }),
    ],
  );
  assert.deepEqual(discounts(result), { cola: 50, water: 0, pie: 70, steak: 0 });
});

test('weighed lines take item and order discounts only', () => {
  const cheese = line('cheese', { qty: 0.5, wholeUnits: false, unitGrossMinor: 2000 }); // 1000
  assert.equal(offerLineGrossMinor(cheese), 1000);
  const tenPercent = offer({
    id: 'ten',
    kind: 'item_discount',
    params: { mode: 'percent', value: 10 },
  });
  assert.deepEqual(discounts(run([tenPercent], [cheese])), { cheese: 100 });

  // 300 off per kg on 1.25 kg = 375
  const perKg = offer({ id: 'kg', kind: 'item_discount', params: { mode: 'amount', value: 300 } });
  const ham = line('ham', { qty: 1.25, wholeUnits: false, unitGrossMinor: 2000 });
  assert.deepEqual(discounts(run([perKg], [ham])), { ham: 375 });

  const anyBogo = offer({
    id: 'anybogo',
    kind: 'buy_x_get_y',
    params: { buy: { qty: 1 }, get: { qty: 1, reward: { mode: 'free' } } },
  });
  const weighed = line('nuts', { qty: 2, wholeUnits: false });
  const result = run([anyBogo], [weighed]);
  assert.deepEqual(discounts(result), { nuts: 0 });
  assert.equal(reason(result, 'anybogo'), 'threshold_not_met');

  const order = offer({
    id: 'order',
    kind: 'order_discount',
    params: { mode: 'percent', tiers: [{ minSubtotalMinor: 0, value: 10 }] },
  });
  assert.deepEqual(discounts(run([order], [weighed])), { nuts: 200 });
});

// ── Buy X get Y ─────────────────────────────────────────────────────────────

test('BOGO spreads the free unit across both burgers', () => {
  // equal burgers: 1000 saved, 500 on each line
  let result = run([bogo()], [burger('b1'), burger('b2')]);
  assert.deepEqual(discounts(result), { b1: 500, b2: 500 });
  // one line of two: the whole 1000 on that line, one unit free
  result = run([bogo()], [burger('b1', { qty: 2 })]);
  assert.deepEqual(discounts(result), { b1: 1000 });
  assert.equal(allocation(result, 'b1', 'bogo')?.freeQty, 1);
  // 1000 and 800: the 800 is free; 800*1000/1800 = 444 r800, 800*800/1800 = 355 r1000 -> 356
  result = run([bogo()], [burger('b1'), burger('b2', { unitGrossMinor: 800 })]);
  assert.deepEqual(discounts(result), { b1: 444, b2: 356 });
  assert.equal(allocation(result, 'b2', 'bogo')?.freeQty, 1);
  assert.equal(allocation(result, 'b1', 'bogo')?.freeQty, undefined);
});

test('buy 2 get 1 rewards the cheapest unit and qualifies with the dearest', () => {
  const buyTwo = bogo({
    id: 'b2g1',
    params: {
      buy: { targets: { categoryIds: ['burgers'] }, qty: 2 },
      get: { targets: { categoryIds: ['burgers'] }, qty: 1, reward: { mode: 'free' } },
    },
  });
  // 1200, 1000, 800, 600: free 600; qualifiers 1200 and 1000; 800 untouched.
  // 600*1200/2800 = 257 r400, 600*1000/2800 = 214 r800, 600*600/2800 = 128 r1600 -> 129
  const result = run(
    [buyTwo],
    [
      burger('a', { unitGrossMinor: 1200 }),
      burger('b', { unitGrossMinor: 1000 }),
      burger('c', { unitGrossMinor: 800 }),
      burger('d', { unitGrossMinor: 600 }),
    ],
  );
  assert.deepEqual(discounts(result), { a: 257, b: 214, c: 0, d: 129 });
  assert.deepEqual(result.suggestions, [], 'a fifth unit would not unlock another group');

  const nudge = run([buyTwo], [burger('a', { qty: 5 })]);
  assert.deepEqual(nudge.suggestions, [{ offerId: 'b2g1', kind: 'add_qty', needQty: 1 }]);
});

test('buy a main, get a drink free (disjoint sets)', () => {
  const mealDeal = offer({
    id: 'meal',
    kind: 'buy_x_get_y',
    params: {
      buy: { targets: { categoryIds: ['mains'] }, qty: 1 },
      get: { targets: { categoryIds: ['drinks'] }, qty: 1, reward: { mode: 'free' } },
    },
  });
  // one drink unit free (500): 500*2000/2500 = 400 on the main, 100 on the drink
  const result = run(
    [mealDeal],
    [
      line('main', { categoryPath: ['mains'], unitGrossMinor: 2000 }),
      line('drink', { categoryPath: ['drinks'], unitGrossMinor: 500, qty: 2 }),
    ],
  );
  assert.deepEqual(discounts(result), { main: 400, drink: 100 });
  assert.equal(allocation(result, 'drink', 'meal')?.freeQty, 1);
  assert.deepEqual(result.suggestions, [{ offerId: 'meal', kind: 'add_qty', needQty: 1 }]);
});

test('second pizza half price, and application caps', () => {
  const halfPrice = bogo({
    id: 'half',
    params: {
      buy: { targets: { categoryIds: ['burgers'] }, qty: 1 },
      get: {
        targets: { categoryIds: ['burgers'] },
        qty: 1,
        reward: { mode: 'percent', value: 50 },
      },
    },
  });
  assert.deepEqual(discounts(run([halfPrice], [burger('b', { qty: 2 })])), { b: 500 });

  const capped = bogo({ params: { ...bogo().params, maxApplications: 2 } });
  assert.deepEqual(discounts(run([capped], [burger('b', { qty: 6 })])), { b: 2000 });
  const daily = run([bogo()], [burger('b', { qty: 6 })], context({ usageRemaining: { bogo: 1 } }));
  assert.deepEqual(discounts(daily), { b: 1000 });
  const exhausted = run(
    [bogo()],
    [burger('b', { qty: 6 })],
    context({ usageRemaining: { bogo: 0 } }),
  );
  assert.equal(reason(exhausted, 'bogo'), 'usage_exhausted');
});

test('applications are counted in the unit each kind caps by', () => {
  const applications = (result: EvaluateResult) =>
    Object.fromEntries(result.applied.map((entry) => [entry.offerId, entry.applications]));
  assert.deepEqual(applications(run([bogo()], [burger('b', { qty: 5 })])), { bogo: 2 }, 'groups');
  assert.deepEqual(
    applications(run([happyHour()], [line('c', { productId: 'coffee', qty: 3 })])),
    { happy: 3 },
    'units',
  );
  const capped = run(
    [happyHour()],
    [line('c', { productId: 'coffee', qty: 3 })],
    context({ usageRemaining: { happy: 2 } }),
  );
  assert.deepEqual(applications(capped), { happy: 2 }, 'a daily cap limits units');
  assert.deepEqual(discounts(capped), { c: 400 }, '2 of 3 coffees at 20% of 1000');
  const frozen = run(
    [happyHour()],
    [
      line('c', {
        productId: 'coffee',
        frozenAllocations: [{ offerId: 'happy', revision: 1, amountMinor: 200 }],
      }),
    ],
  );
  assert.deepEqual(applications(frozen), { happy: 0 }, 'frozen lines claim nothing new');
});

test('maxApplicationsPerDay is a positive whole number', () => {
  assert.equal(
    happyHour({ limits: { maxApplicationsPerDay: 30 } }).limits.maxApplicationsPerDay,
    30,
  );
  assert.throws(
    () => happyHour({ limits: { maxApplicationsPerDay: 0 } }),
    (error: unknown) =>
      error instanceof OfferValidationError && error.field === 'limits.maxApplicationsPerDay',
  );
});

// ── Multi-buy ───────────────────────────────────────────────────────────────

test('multi-buy "3 for 10.00" prices whole groups', () => {
  const threeForTen = offer({
    id: '3for10',
    kind: 'multi_buy',
    params: {
      targets: { productIds: ['donut', 'donut-a', 'donut-b'] },
      tiers: [{ qty: 3, mode: 'bundle_price', value: 1000 }],
    },
  });
  // 7 x 400: two groups of 1200 for 1000 = 400 saved
  let result = run([threeForTen], [line('donut', { qty: 7, unitGrossMinor: 400 })]);
  assert.deepEqual(discounts(result), { donut: 400 });
  assert.deepEqual(result.suggestions, []);
  // 5 units: one group (200), and one more unit would make a second group
  result = run([threeForTen], [line('donut', { qty: 5, unitGrossMinor: 400 })]);
  assert.deepEqual(discounts(result), { donut: 200 });
  assert.deepEqual(result.suggestions, [{ offerId: '3for10', kind: 'add_qty', needQty: 1 }]);
  // 500,500,300 grouped (dearest first) = 1300 -> 300 saved; 300*1000/1300 = 230 r1000 -> 231, 69
  result = run(
    [threeForTen],
    [
      line('donut-a', { qty: 2, unitGrossMinor: 500 }),
      line('donut-b', { qty: 2, unitGrossMinor: 300 }),
    ],
  );
  assert.deepEqual(discounts(result), { 'donut-a': 231, 'donut-b': 69 });
  const dearer = offer({
    id: 'nope',
    kind: 'multi_buy',
    params: { targets: {}, tiers: [{ qty: 3, mode: 'bundle_price', value: 1500 }] },
  });
  result = run([dearer], [line('donut', { qty: 3, unitGrossMinor: 400 })]);
  assert.equal(reason(result, 'nope'), 'no_saving');
});

test('multi-buy percent tiers by total eligible quantity', () => {
  const tiers = offer({
    id: 'tiers',
    kind: 'multi_buy',
    params: {
      targets: {},
      tiers: [
        { qty: 6, mode: 'percent', value: 10 },
        { qty: 3, mode: 'percent', value: 5 },
      ],
    },
  });
  assert.deepEqual(discounts(run([tiers], [line('x', { qty: 4 })])), { x: 200 }); // 5% of 4000
  assert.deepEqual(discounts(run([tiers], [line('x', { qty: 6 })])), { x: 600 }); // 10% of 6000
  const five = run([tiers], [line('x', { qty: 3 }), line('y', { qty: 2 })]); // 5% of 5000
  assert.deepEqual(discounts(five), { x: 150, y: 100 });
  assert.deepEqual(five.suggestions, [{ offerId: 'tiers', kind: 'add_qty', needQty: 1 }]);
  const two = run([tiers], [line('x', { qty: 2 })]);
  assert.equal(reason(two, 'tiers'), 'threshold_not_met');
  assert.deepEqual(two.suggestions, [{ offerId: 'tiers', kind: 'add_qty', needQty: 1 }]);
});

// ── Order-level offers ──────────────────────────────────────────────────────

test('spend tiers, caps and eligible-only subtotals', () => {
  const percentTiers = offer({
    id: 'spend',
    kind: 'order_discount',
    params: {
      mode: 'percent',
      tiers: [
        { minSubtotalMinor: 15000, value: 15 },
        { minSubtotalMinor: 10000, value: 10 },
      ],
    },
  });
  let result = run(
    [percentTiers],
    [line('a', { unitGrossMinor: 6000 }), line('b', { unitGrossMinor: 6000 })],
  );
  assert.deepEqual(discounts(result), { a: 600, b: 600 }); // 10% of 12000
  assert.deepEqual(result.suggestions, [
    { offerId: 'spend', kind: 'add_spend', needAmountMinor: 3000 },
  ]);

  const amountTiers = offer({
    id: 'off',
    kind: 'order_discount',
    params: {
      mode: 'amount',
      tiers: [
        { minSubtotalMinor: 5000, value: 500 },
        { minSubtotalMinor: 10000, value: 1500 },
      ],
    },
  });
  // 500 over 3000:4000 -> 214 r2000, 285 r5000 -> 286
  result = run(
    [amountTiers],
    [line('a', { unitGrossMinor: 3000 }), line('b', { unitGrossMinor: 4000 })],
  );
  assert.deepEqual(discounts(result), { a: 214, b: 286 });

  const capped = offer({
    id: 'half',
    kind: 'order_discount',
    params: {
      mode: 'percent',
      tiers: [{ minSubtotalMinor: 0, value: 50 }],
      maxDiscountMinor: 1000,
    },
  });
  result = run(
    [capped],
    [line('a', { unitGrossMinor: 3000 }), line('b', { unitGrossMinor: 1000 })],
  );
  assert.deepEqual(discounts(result), { a: 750, b: 250 });

  const drinksOnly = offer({
    id: 'drinks',
    kind: 'order_discount',
    params: {
      mode: 'percent',
      tiers: [{ minSubtotalMinor: 1500, value: 10 }],
      eligibleTargets: { categoryIds: ['drinks'] },
    },
  });
  result = run(
    [drinksOnly],
    [
      line('drink', { categoryPath: ['drinks'], unitGrossMinor: 2000 }),
      line('food', { unitGrossMinor: 8000 }),
    ],
  );
  assert.deepEqual(discounts(result), { drink: 200, food: 0 });
});

test('order discounts work on the post-offer subtotal and respect exclusivity', () => {
  const item = offer({
    id: 'item',
    kind: 'item_discount',
    targets: { productIds: ['drink'] },
    params: { mode: 'percent', value: 50 },
  });
  const order = (combinable: boolean) =>
    offer({
      id: 'order',
      kind: 'order_discount',
      combinable,
      params: { mode: 'percent', tiers: [{ minSubtotalMinor: 0, value: 10 }] },
    });
  const lines = [line('drink', { unitGrossMinor: 2000 }), line('food', { unitGrossMinor: 8000 })];
  // exclusive order offer skips the drink the item offer already took: 10% of 8000
  let result = run([item, order(false)], lines);
  assert.deepEqual(discounts(result), { drink: 1000, food: 800 });
  // both combinable: 10% of (1000 + 8000) = 900 -> 100 on the drink, 800 on the food
  const itemCombinable = { ...item, combinable: true };
  result = run([itemCombinable, order(true)], lines);
  assert.deepEqual(discounts(result), { drink: 1100, food: 800 });
});

test('free item over a spend', () => {
  const dessert = offer({
    id: 'dessert',
    kind: 'free_item',
    params: { minSubtotalMinor: 8000, reward: { targets: { categoryIds: ['desserts'] }, qty: 1 } },
  });
  const cake = (qty: number) =>
    line('cake', { categoryPath: ['desserts'], unitGrossMinor: 700, qty });
  // threshold 9000 + 1400 - 700 = 9700; 700 spread 9000:1400 -> 605 r8000 -> 606, 94
  let result = run([dessert], [line('main', { unitGrossMinor: 9000 }), cake(2)]);
  assert.deepEqual(discounts(result), { main: 606, cake: 94 });
  assert.equal(allocation(result, 'cake', 'dessert')?.freeQty, 1);
  // 7000 + 700 - 700 = 7000: 1000 short
  result = run([dessert], [line('main', { unitGrossMinor: 7000 }), cake(1)]);
  assert.equal(reason(result, 'dessert'), 'threshold_not_met');
  assert.deepEqual(result.suggestions, [
    { offerId: 'dessert', kind: 'add_spend', needAmountMinor: 1000 },
  ]);
  // threshold met, nothing to give away: suggest adding the dessert
  result = run([dessert], [line('main', { unitGrossMinor: 9000 })]);
  assert.equal(reason(result, 'dessert'), 'threshold_not_met');
  assert.deepEqual(result.suggestions, [{ offerId: 'dessert', kind: 'add_qty', needQty: 1 }]);
});

test('charge waivers use the post-offer subtotal and never touch lines', () => {
  const freeDelivery = offer({
    id: 'freedel',
    kind: 'charge_waiver',
    channels: { orderTypes: ['delivery'] },
    params: { chargeIds: ['Delivery_Fee'], minSubtotalMinor: 5000 },
  });
  const delivery = context({ orderType: 'delivery' });
  let result = run(
    [freeDelivery],
    [line('a', { unitGrossMinor: 3000 }), line('b', { unitGrossMinor: 3000 })],
    delivery,
  );
  assert.deepEqual(result.offerWaivedChargeIds, [{ chargeId: 'delivery_fee', offerId: 'freedel' }]);
  assert.deepEqual(discounts(result), { a: 0, b: 0 });
  assert.equal(result.applied[0].totalMinor, 0);
  assert.deepEqual(result.applied[0].lineKeys, []);

  result = run([freeDelivery], [line('a', { unitGrossMinor: 6000 })]);
  assert.equal(reason(result, 'freedel'), 'order_type');

  result = run([freeDelivery], [line('a', { unitGrossMinor: 4000 })], delivery);
  assert.deepEqual(result.offerWaivedChargeIds, []);
  assert.deepEqual(result.suggestions, [
    { offerId: 'freedel', kind: 'add_spend', needAmountMinor: 1000 },
  ]);

  const twentyOff = offer({
    id: 'twenty',
    kind: 'item_discount',
    params: { mode: 'percent', value: 20 },
  });
  result = run([twentyOff, freeDelivery], [line('a', { unitGrossMinor: 6000 })], delivery);
  assert.deepEqual(result.offerWaivedChargeIds, [], '6000 - 20% = 4800 is under 5000');
});

// ── Combos and cashback ─────────────────────────────────────────────────────

test('combo: burger + fries + drink for 20.00', () => {
  const meal = offer({
    id: 'meal',
    kind: 'combo',
    params: {
      slots: [
        { targets: { categoryIds: ['burgers'] }, qty: 1 },
        { targets: { categoryIds: ['sides'] }, qty: 1 },
        { targets: { categoryIds: ['drinks'] }, qty: 1 },
      ],
      priceMinor: 2000,
    },
  });
  const fries = line('fries', { categoryPath: ['sides'], unitGrossMinor: 600 });
  const drink = line('drink', { categoryPath: ['drinks'], unitGrossMinor: 400 });
  // 2500 - 2000 = 500 spread 1500:600:400 = 300, 120, 80
  let result = run([meal], [burger('burger', { unitGrossMinor: 1500 }), fries, drink]);
  assert.deepEqual(discounts(result), { burger: 300, fries: 120, drink: 80 });

  result = run([meal], [burger('burger', { unitGrossMinor: 1500 }), fries]);
  assert.equal(reason(result, 'meal'), 'threshold_not_met');
  assert.deepEqual(result.suggestions, [{ offerId: 'meal', kind: 'make_combo', needQty: 1 }]);

  result = run(
    [meal],
    [
      burger('burger', { unitGrossMinor: 1000 }),
      { ...fries, unitGrossMinor: 500 },
      { ...drink, unitGrossMinor: 300 },
    ],
  );
  assert.equal(reason(result, 'meal'), 'no_saving', '1800 of items is cheaper than the 2000 combo');
});

test('cashback boost is output only and follows the schedule', () => {
  const boost = offer({
    id: 'boost',
    kind: 'cashback_boost',
    schedule: { windows: [{ days: ALL_DAYS, start: '15:00', end: '17:00' }] },
    params: { extraPercent: 5 },
  });
  const result = run(
    [boost],
    [line('a'), line('b', { at: { localDate: FRIDAY, minuteOfDay: time('18:00') } })],
  );
  assert.deepEqual(result.cashbackBoosts, [{ lineKey: 'a', offerId: 'boost', extraPercent: 5 }]);
  assert.deepEqual(discounts(result), { a: 0, b: 0 });
  assert.deepEqual(result.applied[0].lineKeys, ['a']);

  const boostOf = (id: string, extraPercent: number, combinable: boolean, priority = 0) =>
    offer({ id, kind: 'cashback_boost', combinable, priority, params: { extraPercent } });
  const boosts = [boostOf('a', 5, true), boostOf('b', 3, true), boostOf('c', 6, false, 10)];
  // combinable 5 + 3 = 8 beats the exclusive 6
  const best = run(boosts, [line('x')]);
  assert.deepEqual(
    best.cashbackBoosts.map((entry) => entry.offerId),
    ['a', 'b'],
  );
  assert.equal(reason(best, 'c'), 'superseded');
  const byPriority = run(boosts, [line('x')], context(), 'priority');
  assert.deepEqual(
    byPriority.cashbackBoosts.map((entry) => entry.offerId),
    ['c'],
  );
});

test('buy set wider than the get set: rewards stay in the get set', () => {
  const mainsForBurger = offer({
    id: 'mix',
    kind: 'buy_x_get_y',
    params: {
      buy: { targets: { categoryIds: ['mains'] }, qty: 1 },
      get: { targets: { categoryIds: ['burgers'] }, qty: 1, reward: { mode: 'free' } },
    },
  });
  const chicken = line('chicken', { categoryPath: ['chicken', 'mains'], unitGrossMinor: 1200 });
  // the burger is free, the chicken qualifies: 1000*1200/2200 = 545 r1000, 454 r1200 -> 455
  let result = run([mainsForBurger], [chicken, burger('burger')]);
  assert.deepEqual(discounts(result), { chicken: 545, burger: 455 });
  // cheapest burger free, dearest main (the chicken) qualifies, the 1000 burger is untouched:
  // 800 spread 1200:800 = 480, 320
  result = run(
    [mainsForBurger],
    [chicken, burger('b800', { unitGrossMinor: 800 }), burger('b1000')],
  );
  assert.deepEqual(discounts(result), { chicken: 480, b800: 320, b1000: 0 });
});

// ── Stacking and resolution ─────────────────────────────────────────────────

test('item offers stack only when every one is combinable', () => {
  const tenPercent = (combinable: boolean, priority = 0) =>
    offer({
      id: 'a',
      kind: 'item_discount',
      combinable,
      priority,
      params: { mode: 'percent', value: 10 },
    });
  const twoOff = (combinable: boolean, priority = 0) =>
    offer({
      id: 'b',
      kind: 'item_discount',
      combinable,
      priority,
      params: { mode: 'amount', value: 200 },
    });
  // stacked: 10% of 1000 = 100, then 200 off what is left = 300
  let result = run([tenPercent(true), twoOff(true)], [line('x')]);
  assert.deepEqual(discounts(result), { x: 300 });
  assert.deepEqual(
    result.lines[0].allocations.map((entry) => [entry.offerId, entry.amountMinor]),
    [
      ['a', 100],
      ['b', 200],
    ],
  );
  // 200 off is exclusive: best single wins
  result = run([tenPercent(true), twoOff(false)], [line('x')]);
  assert.deepEqual(discounts(result), { x: 200 });
  assert.equal(reason(result, 'a'), 'superseded');
  // priority mode: the higher-priority offer wins even when it saves less
  result = run([tenPercent(true, 5), twoOff(false, 1)], [line('x')], context(), 'priority');
  assert.deepEqual(discounts(result), { x: 100 });
});

test('best for customer compares item-first with basket-first; priority follows priority', () => {
  const tenPercent = offer({
    id: 'ten',
    kind: 'item_discount',
    priority: 10,
    targets: { categoryIds: ['burgers'] },
    params: { mode: 'percent', value: 10 },
  });
  const lines = [burger('b', { qty: 2 })];
  let result = run([tenPercent, bogo()], lines);
  assert.deepEqual(discounts(result), { b: 1000 }, 'BOGO (1000) beats 10% (200)');
  assert.equal(reason(result, 'ten'), 'superseded');
  result = run([tenPercent, bogo()], lines, context(), 'priority');
  assert.deepEqual(discounts(result), { b: 200 }, 'priority 10 item offer claims the units first');
  assert.equal(reason(result, 'bogo'), 'superseded');
  result = run([tenPercent, bogo({ priority: 20 })], lines, context(), 'priority');
  assert.deepEqual(discounts(result), { b: 1000 });

  // combinable on both sides: 10% first, then BOGO on the post-offer price (900 free unit)
  result = run([{ ...tenPercent, combinable: true }, bogo({ combinable: true })], lines);
  assert.deepEqual(discounts(result), { b: 1100 });
});

test('equal savings tie-break on priority, then id', () => {
  const a = offer({ id: 'a', kind: 'item_discount', params: { mode: 'amount', value: 100 } });
  const b = offer({ id: 'b', kind: 'item_discount', params: { mode: 'amount', value: 100 } });
  let result = run([b, a], [line('x')]);
  assert.equal(result.lines[0].allocations[0].offerId, 'a');
  result = run([a, { ...b, priority: 1 }], [line('x')]);
  assert.equal(result.lines[0].allocations[0].offerId, 'b');
});

// ── Lock-in, floors, overrides, channels ────────────────────────────────────

test('frozen lines keep their allocations; basket offers stop after the first payment', () => {
  const result = run(
    [happyHour(), bogo()],
    [
      line('paid', {
        productId: 'coffee',
        frozenAllocations: [{ offerId: 'happy', revision: 1, amountMinor: 150 }],
      }),
      line('late', { productId: 'coffee', at: { localDate: FRIDAY, minuteOfDay: time('18:30') } }),
      line('new', { productId: 'latte', at: { localDate: FRIDAY, minuteOfDay: time('17:00') } }),
      line('emptyFrozen', { productId: 'coffee', frozenAllocations: [] }),
      burger('b', { qty: 2 }),
    ],
  );
  assert.deepEqual(discounts(result), { paid: 150, late: 0, new: 200, emptyFrozen: 0, b: 0 });
  assert.equal(result.applied[0].totalMinor, 350);
  assert.deepEqual(result.applied[0].lineKeys, ['new', 'paid']);
  assert.equal(reason(result, 'bogo'), 'order_frozen');

  // a charge waiver still counts the lines that were already paid for
  const freeDelivery = offer({
    id: 'freedel',
    kind: 'charge_waiver',
    params: { chargeIds: ['delivery_fee'], minSubtotalMinor: 5000 },
  });
  const waived = run(
    [freeDelivery],
    [
      line('paid', { unitGrossMinor: 4000, frozenAllocations: [] }),
      line('new', { unitGrossMinor: 2000 }),
    ],
  );
  assert.deepEqual(waived.offerWaivedChargeIds, [{ chargeId: 'delivery_fee', offerId: 'freedel' }]);

  assert.throws(
    () =>
      run(
        [],
        [line('paid', { frozenAllocations: [{ offerId: 'gone', revision: 1, amountMinor: 1 }] })],
      ),
    (error: unknown) =>
      error instanceof OfferValidationError &&
      error.field === 'lines[0].frozenAllocations[0].offerId',
  );
});

test('no line goes below its levy floor', () => {
  // BOGO 500/500 would cut under the 600 floor: each line stops at 400
  let result = run(
    [bogo()],
    [burger('b1', { minNetMinor: 600 }), burger('b2', { minNetMinor: 600 })],
  );
  assert.deepEqual(discounts(result), { b1: 400, b2: 400 });
  // a free item under a fixed levy costs exactly the levy
  const free = offer({
    id: 'free',
    kind: 'item_discount',
    params: { mode: 'fixed_price', value: 0 },
  });
  result = run([free], [line('x', { minNetMinor: 150 })]);
  assert.deepEqual(discounts(result), { x: 850 });
  // the floor of one line pushes the rest of the order discount onto the other
  const order = offer({
    id: 'order',
    kind: 'order_discount',
    params: { mode: 'amount', tiers: [{ minSubtotalMinor: 0, value: 1000 }] },
  });
  result = run([order], [line('a', { minNetMinor: 900 }), line('b')]);
  assert.deepEqual(discounts(result), { a: 100, b: 900 });
});

test('price-overridden lines never get offers', () => {
  const ten = offer({ id: 'ten', kind: 'item_discount', params: { mode: 'percent', value: 10 } });
  let result = run([ten], [line('x', { priceOverridden: true }), line('y')]);
  assert.deepEqual(discounts(result), { x: 0, y: 100 });
  result = run([ten], [line('x', { priceOverridden: true })]);
  assert.equal(reason(result, 'ten'), 'no_eligible_lines');
});

test('online-platform orders are excluded unless the offer opts in', () => {
  const ten = (channels: Record<string, unknown>) =>
    offer({ id: 'ten', kind: 'item_discount', channels, params: { mode: 'percent', value: 10 } });
  const zomato = context({ orderType: 'online', onlinePlatform: 'Zomato' });
  assert.equal(reason(run([ten({})], [line('x')], zomato), 'ten'), 'online_platform');
  assert.deepEqual(
    discounts(run([ten({ includeOnlinePlatformOrders: true })], [line('x')], zomato)),
    { x: 100 },
  );
  const swiggyOnly = ten({ includeOnlinePlatformOrders: true, onlinePlatforms: ['Swiggy'] });
  assert.equal(reason(run([swiggyOnly], [line('x')], zomato), 'ten'), 'online_platform');
  const zomatoOnly = ten({ includeOnlinePlatformOrders: true, onlinePlatforms: ['ZOMATO'] });
  assert.deepEqual(discounts(run([zomatoOnly], [line('x')], zomato)), { x: 100 });
  const takeawayOnly = ten({ orderTypes: ['takeaway'] });
  assert.equal(reason(run([takeawayOnly], [line('x')]), 'ten'), 'order_type');
});

test('activation, suppression and payment method', () => {
  const preset = offer({
    id: 'staff',
    kind: 'item_discount',
    activation: 'manual',
    params: { mode: 'percent', value: 50 },
  });
  assert.equal(reason(run([preset], [line('x')]), 'staff'), 'not_selected');
  assert.deepEqual(discounts(run([preset], [line('x')], context({ manualOfferIds: ['staff'] }))), {
    x: 500,
  });
  const coupon = { ...preset, id: 'summer', activation: 'coupon' as const };
  assert.equal(
    reason(run([coupon], [line('x')], context({ manualOfferIds: ['summer'] })), 'summer'),
    'not_selected',
  );
  assert.deepEqual(discounts(run([coupon], [line('x')], context({ couponOfferIds: ['summer'] }))), {
    x: 500,
  });
  const auto = happyHour();
  assert.equal(
    reason(
      run([auto], [line('x', { productId: 'coffee' })], context({ suppressedOfferIds: ['happy'] })),
      'happy',
    ),
    'suppressed',
  );
  const card = offer({
    id: 'card',
    kind: 'item_discount',
    paymentMethods: ['Card'],
    params: { mode: 'percent', value: 10 },
  });
  assert.equal(reason(run([card], [line('x')]), 'card'), 'payment_method');
  assert.deepEqual(discounts(run([card], [line('x')], context({ paymentMethod: 'CARD' }))), {
    x: 100,
  });
});

test('customer conditions', () => {
  const customerOffer = (customer: Record<string, unknown>) =>
    offer({ id: 'c', kind: 'item_discount', customer, params: { mode: 'percent', value: 10 } });
  const who = (overrides: Partial<NonNullable<OfferContext['customer']>> = {}) =>
    context({ customer: { id: 'cust-1', tags: ['VIP'], paidVisitCount: 0, ...overrides } });
  const applies = (conditions: Record<string, unknown>, ctx: OfferContext, at = FRIDAY) =>
    discounts(
      run(
        [customerOffer(conditions)],
        [line('x', { at: { localDate: at, minuteOfDay: 600 } })],
        ctx,
      ),
    ).x === 100;

  assert.equal(applies({ firstOrder: true }, who()), true);
  assert.equal(applies({ firstOrder: true }, who({ paidVisitCount: 3 })), false);
  assert.equal(applies({ firstOrder: true }, context()), false, 'no customer attached');
  assert.equal(applies({ everyNthVisit: 5 }, who({ paidVisitCount: 4 })), true, 'this is visit 5');
  assert.equal(applies({ everyNthVisit: 5 }, who({ paidVisitCount: 5 })), false);
  assert.equal(applies({ tags: ['vip'] }, who()), true);
  assert.equal(applies({ customerIds: ['cust-2'] }, who()), false);
  assert.equal(applies({ birthdayWithinDays: 3 }, who({ birthday: '12-20' })), true, '2 days away');
  assert.equal(
    applies({ birthdayWithinDays: 3 }, who({ birthday: '12-25' })),
    false,
    '7 days away',
  );
  assert.equal(
    applies({ birthdayWithinDays: 3 }, who({ birthday: '01-01' }), '2026-12-30'),
    true,
    'across new year',
  );
  assert.equal(
    applies({ birthdayWithinDays: 0 }, who({ birthday: '02-29' }), '2027-02-28'),
    true,
    'leap day',
  );
  assert.equal(
    reason(
      run([customerOffer({ birthdayWithinDays: 1 })], [line('x')], who({ birthday: '06-01' })),
      'c',
    ),
    'customer',
  );
});

test('limits: unit caps go to the dearest lines, discount caps, minimum spend', () => {
  const half = (limits: Record<string, unknown>) =>
    offer({ id: 'half', kind: 'item_discount', limits, params: { mode: 'percent', value: 50 } });
  assert.deepEqual(
    discounts(run([half({ maxApplicationsPerOrder: 2 })], [line('x', { qty: 5 })])),
    { x: 1000 },
  );
  assert.deepEqual(
    discounts(
      run([half({ maxApplicationsPerOrder: 1 })], [line('a'), line('b', { unitGrossMinor: 3000 })]),
    ),
    { a: 0, b: 1500 },
  );
  assert.deepEqual(
    discounts(run([half({})], [line('x', { qty: 5 })], context({ usageRemaining: { half: 3 } }))),
    { x: 1500 },
  );
  // 500 + 500 capped at 700: 350 each
  assert.deepEqual(discounts(run([half({ maxDiscountMinor: 700 })], [line('a'), line('b')])), {
    a: 350,
    b: 350,
  });
  const minimum = run([half({ minEligibleSubtotalMinor: 5000 })], [line('a', { qty: 3 })]);
  assert.equal(reason(minimum, 'half'), 'min_eligible_subtotal');
  assert.deepEqual(minimum.suggestions, [
    { offerId: 'half', kind: 'add_spend', needAmountMinor: 2000 },
  ]);
});

// ── Currencies, scale, determinism ──────────────────────────────────────────

test('rounding in 0, 2 and 3 decimal currencies', () => {
  // JPY: 15% of 333 = 49.95 -> 50
  const jpyItem = offer(
    { id: 'j', kind: 'item_discount', params: { mode: 'percent', value: 15 } },
    0,
  );
  assert.deepEqual(
    discounts(
      run([jpyItem], [line('x', { unitGrossMinor: 333 })], context(), 'best_for_customer', 0),
    ),
    { x: 50 },
  );
  // JPY 10% of 1000 over 333, 333, 334: 33 r300, 33 r300, 33 r400 -> 34 on the last
  const jpyOrder = offer(
    {
      id: 'jo',
      kind: 'order_discount',
      params: { mode: 'percent', tiers: [{ minSubtotalMinor: 0, value: 10 }] },
    },
    0,
  );
  assert.deepEqual(
    discounts(
      run(
        [jpyOrder],
        [
          line('a', { unitGrossMinor: 333 }),
          line('b', { unitGrossMinor: 333 }),
          line('c', { unitGrossMinor: 334 }),
        ],
        context(),
        'best_for_customer',
        0,
      ),
    ),
    { a: 33, b: 33, c: 34 },
  );
  // 2 decimals: 12.5% of 9.99 = 1.24875 -> 1.25
  const twelveHalf = offer({
    id: 't',
    kind: 'item_discount',
    params: { mode: 'percent', value: 12.5 },
  });
  assert.deepEqual(discounts(run([twelveHalf], [line('x', { unitGrossMinor: 999 })])), { x: 125 });
  // KWD: 1.000 off over three 1.000 lines: 333 each, the spare fils to the first key
  const kwd = offer(
    {
      id: 'k',
      kind: 'order_discount',
      params: { mode: 'amount', tiers: [{ minSubtotalMinor: 0, value: 1000 }] },
    },
    3,
  );
  const kwdResult = run(
    [kwd],
    [line('c'), line('a'), line('b')],
    context(),
    'best_for_customer',
    3,
  );
  assert.deepEqual(discounts(kwdResult), { c: 333, a: 334, b: 333 });

  // money bounds follow the currency: 2e9 minor is over the JPY bound but fine in fils
  const big = { id: 'big', kind: 'item_discount', params: { mode: 'amount', value: 2000000000 } };
  assert.throws(() => offer(big, 0), OfferValidationError);
  assert.equal(offer(big, 3).params.mode, 'amount');
});

test('huge quantities cost the same as one unit', () => {
  const deals = [
    bogo(),
    offer({
      id: 'combo',
      kind: 'combo',
      params: {
        slots: [
          { targets: { categoryIds: ['burgers'] }, qty: 1 },
          { targets: { categoryIds: ['sides'] }, qty: 1 },
        ],
        priceMinor: 1200,
      },
    }),
    offer({
      id: 'multi',
      kind: 'multi_buy',
      params: {
        targets: { categoryIds: ['sides'] },
        tiers: [{ qty: 3, mode: 'bundle_price', value: 1000 }],
      },
    }),
  ];
  const order = (qty: number) => [
    burger('b', { qty }),
    burger('b2', { qty, unitGrossMinor: 900 }),
    line('s', { categoryPath: ['sides'], qty, unitGrossMinor: 500 }),
  ];
  run(deals, order(3));
  const time = (qty: number) => {
    const started = process.hrtime.bigint();
    const result = run(deals, order(qty));
    return { ms: Number(process.hrtime.bigint() - started) / 1e6, result };
  };
  const small = time(1);
  const huge = time(100000);
  assert.ok(small.ms < 50, `qty 1 took ${small.ms.toFixed(1)}ms`);
  assert.ok(huge.ms < 50, `qty 100000 took ${huge.ms.toFixed(1)}ms`);
  // BOGO pairs 1000 with 900 burgers: 100000 groups, 900 free each
  assert.equal(huge.result.applied.find((a) => a.offerId === 'bogo')?.totalMinor, 90000000);
  console.log(`    qty 1: ${small.ms.toFixed(2)}ms, qty 100000: ${huge.ms.toFixed(2)}ms`);
});

test('deterministic: same input, same output, whatever the input order', () => {
  const definitions = [
    happyHour({ combinable: true }),
    bogo({ combinable: true }),
    offer({
      id: 'spend',
      kind: 'order_discount',
      combinable: true,
      params: { mode: 'percent', tiers: [{ minSubtotalMinor: 1000, value: 7 }] },
    }),
  ];
  const lines = [
    line('c', { productId: 'coffee', qty: 3, unitGrossMinor: 333 }),
    burger('b1', { qty: 3, unitGrossMinor: 1111 }),
    burger('b2', { unitGrossMinor: 777, addonsGrossMinorPerUnit: 55 }),
    line('w', { qty: 0.375, wholeUnits: false, unitGrossMinor: 1999 }),
  ];
  const first = run(definitions, lines);
  const again = run(definitions, lines);
  assert.equal(JSON.stringify(again), JSON.stringify(first));
  const shuffled = run([...definitions].reverse(), [...lines].reverse());
  assert.deepEqual(discounts(shuffled), discounts(first));
  assert.deepEqual(shuffled.applied, first.applied);
  const total = first.lines.reduce((acc, entry) => acc + entry.offerDiscountMinor, 0);
  assert.equal(
    total,
    first.applied.reduce((acc, entry) => acc + entry.totalMinor, 0),
  );
});

// ── Definition parsing ──────────────────────────────────────────────────────

test('normalizeOfferDefinition fills defaults and rejects bad input by field', () => {
  const parsed = normalizeOfferDefinition(
    JSON.stringify({
      id: 'x',
      name: ' Lunch ',
      kind: 'item_discount',
      params: { mode: 'percent', value: '15' },
    }),
    2,
  );
  assert.deepEqual(parsed, {
    id: 'x',
    revision: 1,
    name: 'Lunch',
    activation: 'auto',
    priority: 0,
    combinable: false,
    schedule: { windows: [] },
    channels: { includeOnlinePlatformOrders: false },
    limits: {},
    kind: 'item_discount',
    params: { mode: 'percent', value: 15, applyToAddons: false },
  });
  const fieldOf = (raw: Record<string, unknown>) => {
    try {
      normalizeOfferDefinition({ id: 'x', name: 'x', revision: 1, ...raw }, 2);
    } catch (error) {
      assert.ok(error instanceof OfferValidationError, String(error));
      return error.field;
    }
    return null;
  };
  assert.equal(fieldOf({ kind: 'mystery', params: {} }), 'kind');
  assert.equal(
    fieldOf({ name: '', kind: 'item_discount', params: { mode: 'percent', value: 5 } }),
    'name',
  );
  assert.equal(
    fieldOf({ kind: 'item_discount', params: { mode: 'percent', value: 120 } }),
    'params.value',
  );
  assert.equal(
    fieldOf({ kind: 'item_discount', params: { mode: 'amount', value: 1.5 } }),
    'params.value',
  );
  assert.equal(
    fieldOf({
      kind: 'item_discount',
      schedule: { windows: [{ days: [1], start: '9', end: '10:00' }] },
      params: { mode: 'percent', value: 5 },
    }),
    'schedule.windows[0].start',
  );
  assert.equal(
    fieldOf({
      kind: 'multi_buy',
      params: {
        tiers: [
          { qty: 3, mode: 'bundle_price', value: 1000 },
          { qty: 6, mode: 'percent', value: 10 },
        ],
      },
    }),
    'params.tiers',
  );
  assert.equal(
    fieldOf({ kind: 'charge_waiver', params: { chargeIds: ['bad id'] } }),
    'params.chargeIds[0]',
  );
  assert.equal(
    fieldOf({
      kind: 'buy_x_get_y',
      params: { buy: { qty: 0 }, get: { qty: 1, reward: { mode: 'free' } } },
    }),
    'params.buy.qty',
  );
  assert.equal(
    fieldOf({
      kind: 'item_discount',
      channels: { orderTypes: ['drive_thru'] },
      params: { mode: 'percent', value: 5 },
    }),
    'channels.orderTypes[0]',
  );
  assert.equal(
    fieldOf({ kind: 'item_discount', params: { mode: 'percent', value: 5 }, id: 'has space' }),
    'id',
  );
  const tagged = normalizeOfferDefinition(
    {
      id: 't',
      name: 't',
      kind: 'multi_buy',
      params: {
        targets: { tags: ['Spicy'] },
        tiers: [
          { qty: 6, mode: 'percent', value: 10 },
          { qty: 3, mode: 'percent', value: 5 },
        ],
      },
    },
    2,
  );
  assert.ok(tagged.kind === 'multi_buy');
  assert.deepEqual(tagged.params.targets, { tags: ['spicy'] });
  assert.deepEqual(
    tagged.params.tiers.map((tier) => tier.qty),
    [3, 6],
  );
});

test('manual presets carry requires_approval; other activations drop it', () => {
  const preset = offer({
    id: 'staff',
    kind: 'order_discount',
    activation: 'manual',
    requires_approval: true,
    params: { mode: 'percent', tiers: [{ minSubtotalMinor: 0, value: 50 }] },
  });
  assert.equal(preset.requires_approval, true);
  const auto = offer({ ...happyHour(), requires_approval: true });
  assert.equal('requires_approval' in auto, false, 'only manual presets take a PIN');
  const unset = offer({
    id: 'staff2',
    kind: 'order_discount',
    activation: 'manual',
    params: { mode: 'percent', tiers: [{ minSubtotalMinor: 0, value: 50 }] },
  });
  assert.equal('requires_approval' in unset, false);
  assert.throws(
    () => offer({ ...preset, requires_approval: 'yes' }),
    (error: unknown) =>
      error instanceof OfferValidationError && error.field === 'requires_approval',
  );
});

test('offerIdsTimedForLine matches the line exactly as the evaluation does', () => {
  const definitions = [happyHour(), bogo()];
  const coffee = line('coffee');
  const at = (hhmm: string) => ({ localDate: FRIDAY, minuteOfDay: time(hhmm) });
  // BOGO scopes its sets in params, so its common scope covers every line all day.
  assert.deepEqual(offerIdsTimedForLine(definitions, coffee, at('16:30')), ['bogo', 'happy']);
  assert.deepEqual(offerIdsTimedForLine(definitions, coffee, at('18:00')), ['bogo']);
  const burger = line('burger', { categoryPath: ['burgers'] });
  assert.deepEqual(offerIdsTimedForLine(definitions, burger, at('16:30')), ['bogo']);
  for (const minute of ['15:59', '16:00', '17:59', '18:00']) {
    const inWindow = offerIdsTimedForLine(definitions, coffee, at(minute)).includes('happy');
    const evaluated = run(definitions, [line('coffee', { at: at(minute) })]);
    assert.equal(inWindow, discounts(evaluated).coffee > 0, `same answer at ${minute}`);
  }
});

let failures = 0;
for (const [name, fn] of tests) {
  try {
    fn();
    console.log(`  ✓ ${name}`);
  } catch (error) {
    failures++;
    console.error(`  ✗ ${name}`);
    console.error(error);
  }
}
console.log(`offers-engine: ${tests.length - failures}/${tests.length} passed`);
if (failures > 0) process.exit(1);
