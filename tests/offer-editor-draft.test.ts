/**
 * The offer editor's draft round trip: every customer condition, payment method and limit the
 * editor saves loads back into the editor and saves again unchanged, a blank field saves as absent,
 * and a stored tender the catalog no longer lists stays visible in the editor.
 *
 * Usage: ts-node --transpile-only -P tests/tsconfig.json tests/offer-editor-draft.test.ts
 */

import assert from 'node:assert/strict';
import path from 'node:path';

const ROOT = path.join(__dirname, '..');
const moduleApi = require('module') as {
  _resolveFilename: (...args: any[]) => string;
};
const originalResolveFilename = moduleApi._resolveFilename;
moduleApi._resolveFilename = function (request: string, ...rest: any[]) {
  const resolved =
    request === '@countries'
      ? path.resolve(ROOT, 'main/countries.ts')
      : request.startsWith('@/')
        ? path.resolve(ROOT, 'frontend/src', request.slice(2))
        : request;
  return originalResolveFilename.call(this, resolved, ...rest);
};

const { normalizeOfferDefinition } =
  require('../shared/offers') as typeof import('../shared/offers');
const { draftFromDefinition, paymentMethodChoices, validateDraft } =
  require('../frontend/src/components/offers/offer-draft') as typeof import('../frontend/src/components/offers/offer-draft');

const DECIMALS = 2;

function stored(overrides: Record<string, unknown>) {
  return normalizeOfferDefinition(
    {
      id: 'card-lunch',
      revision: 3,
      name: 'Card lunch',
      kind: 'item_discount',
      activation: 'auto',
      priority: 0,
      combinable: false,
      schedule: { windows: [] },
      channels: { includeOnlinePlatformOrders: false },
      limits: {},
      params: { mode: 'percent', value: 10, applyToAddons: false },
      ...overrides,
    },
    DECIMALS,
  );
}

function resaved(definition: ReturnType<typeof stored>) {
  const validation = validateDraft(draftFromDefinition(definition), DECIMALS);
  assert.ok(validation.ok, `the editor rejected its own value: ${JSON.stringify(validation)}`);
  return validation.definition;
}

const cases: [string, Record<string, unknown>][] = [
  [
    'every customer condition, tender and limit at once',
    {
      customer: {
        customerIds: ['12', '40'],
        tags: ['vip', 'regular'],
        firstOrder: true,
        everyNthVisit: 5,
        birthdayWithinDays: 7,
      },
      paymentMethods: ['card', 'upi wallet'],
      limits: {
        maxDiscountMinor: 5000,
        maxApplicationsPerOrder: 2,
        maxApplicationsPerDay: 30,
        minEligibleSubtotalMinor: 10000,
      },
    },
  ],
  ['a birthday offer on the day itself', { customer: { birthdayWithinDays: 0 } }],
  ['the widest birthday window', { customer: { birthdayWithinDays: 31 } }],
  ['the smallest visit interval', { customer: { everyNthVisit: 2 } }],
  ['the largest visit interval', { customer: { everyNthVisit: 1000 } }],
  ['a daily cap of one', { limits: { maxApplicationsPerDay: 1 } }],
  ['a wallet-only offer', { paymentMethods: ['wallet'] }],
];

for (const [name, overrides] of cases) {
  const definition = stored(overrides);
  assert.deepEqual(resaved(definition), definition, `${name} round-trips unchanged`);
}

const capped = draftFromDefinition(stored({ limits: { maxApplicationsPerDay: 30 } }));
assert.equal(capped.limits.maxApplicationsPerDay, 30, 'the daily cap loads into the editor');
capped.limits = { ...capped.limits, maxApplicationsPerDay: undefined };
const uncapped = validateDraft(capped, DECIMALS);
assert.ok(uncapped.ok);
assert.equal(
  'maxApplicationsPerDay' in uncapped.definition.limits,
  false,
  'a blank daily cap saves as no cap',
);

const zeroCap = draftFromDefinition(stored({}));
zeroCap.limits = { maxApplicationsPerDay: 0 };
assert.deepEqual(
  validateDraft(zeroCap, DECIMALS),
  { ok: false, field: 'limits.maxApplicationsPerDay' },
  'a zero daily cap is marked on its field',
);

const catalog = [
  { key: 'cash', label: 'Cash' },
  { key: 'card', label: 'Card' },
];
assert.deepEqual(
  paymentMethodChoices(catalog, ['card', 'old voucher']),
  [...catalog, { key: 'old voucher', label: 'old voucher' }],
  'a stored tender the catalog no longer lists stays visible',
);
assert.deepEqual(
  paymentMethodChoices(catalog, ['cash']),
  catalog,
  'listed tenders are not repeated',
);
assert.deepEqual(
  paymentMethodChoices(catalog, ['old voucher', 'card', 'old voucher']),
  [...catalog, { key: 'old voucher', label: 'old voucher' }],
  'an unlisted tender appears once',
);

console.log('offer editor draft: all assertions passed');
