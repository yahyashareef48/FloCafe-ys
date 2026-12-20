/**
 * Payment-method offers at checkout: which tenders the cashier is offered, the payment request once
 * a prepaid bill is priced for the chosen tender, and the translated refusals of the tender step.
 *
 * Usage: ts-node --transpile-only -P tests/tsconfig.json tests/offer-tender.test.ts
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.join(__dirname, '..');
const moduleApi = require('module') as {
  _resolveFilename: (...args: any[]) => string;
};
const originalResolveFilename = moduleApi._resolveFilename;
moduleApi._resolveFilename = function (request: string, ...rest: any[]) {
  const resolved = request.startsWith('@/')
    ? path.resolve(ROOT, 'frontend/src', request.slice(2))
    : request;
  return originalResolveFilename.call(this, resolved, ...rest);
};

const {
  TENDER_CHANGE_ERRORS,
  offeredTenders,
  tenderChangeError,
  tenderKey,
  tenderOffers,
  tenderPaymentLines,
} =
  require('../frontend/src/lib/offer-tender') as typeof import('../frontend/src/lib/offer-tender');

const tenders = [
  { key: 'cash', label: 'Cash' },
  { key: 'card', label: 'Card' },
  { key: 'upi wallet', label: 'UPI Wallet' },
];

assert.equal(tenderKey('  UPI Wallet '), 'upi wallet', 'a custom method keys by its name');

const offers = [
  { id: 'all', name: 'Happy hour' },
  { id: 'card', name: 'Card lunch', paymentMethods: ['card'] },
  { id: 'upi', name: 'UPI Friday', paymentMethods: ['upi wallet', 'voucher'] },
];
assert.deepEqual(
  tenderOffers(offers).map((offer) => offer.id),
  ['card', 'upi'],
  'only offers priced for a tender ask for one',
);
assert.deepEqual(
  offeredTenders(offers, tenders).map((tender) => tender.key),
  ['card', 'upi wallet'],
  'the cashier is offered the tenders the offers ask for that this checkout takes',
);
assert.deepEqual(offeredTenders([], tenders), [], 'no tender offer, no choice to make');
assert.deepEqual(
  offeredTenders([], tenders, 'card').map((tender) => tender.key),
  ['card'],
  'a tender already chosen for the bill stays offered so it can be cleared',
);

const card = { key: 'card', label: 'Card', method: 'card' };
assert.deepEqual(
  tenderPaymentLines([{ method: 'card', amount: 200, transaction_id: 'T-1' }], card, 180, 100),
  [{ method: 'card', amount: 180, transaction_id: 'T-1' }],
  'a card line pays exactly the repriced amount and keeps its slip number',
);
assert.deepEqual(
  tenderPaymentLines(
    [{ method: 'cash', amount: 500 }],
    { ...card, key: 'cash', method: 'cash' },
    180,
    100,
  ),
  [{ method: 'cash', amount: 500 }],
  'cash keeps what was handed over, for change',
);
assert.deepEqual(
  tenderPaymentLines(
    [{ method: 'cash', amount: 100 }],
    { ...card, key: 'cash', method: 'cash' },
    180,
    100,
  ),
  [{ method: 'cash', amount: 180 }],
  'cash never pays less than the amount due',
);
assert.deepEqual(
  tenderPaymentLines([], card, 0, 100),
  [{ method: 'card', amount: 0 }],
  'a bill the offer brings to zero still settles in the tender',
);
assert.deepEqual(
  tenderPaymentLines(
    [{ method: 'custom', payment_method_id: 7, amount: 99.99 }],
    { key: 'upi wallet', label: 'UPI Wallet', method: 'custom', payment_method_id: 7 },
    89.99,
    100,
  ),
  [{ method: 'custom', payment_method_id: 7, amount: 89.99 }],
  'a custom tender pays by its configured method',
);
assert.deepEqual(
  tenderPaymentLines([{ method: 'card', amount: 0.3 }], card, 0.1 + 0.2, 100),
  [{ method: 'card', amount: 0.3 }],
  'amounts are compared in minor units',
);

for (const code of [
  'offers_disabled',
  'split_check',
  'below_collected_funds',
  'order_locked',
  'bill_already_paid',
  'bill_refunded',
  'payment_method_unavailable',
]) {
  assert.equal(tenderChangeError(code), code, `${code} has a translated message`);
}
assert.equal(tenderChangeError('toString'), null, 'inherited names are not refusal codes');
assert.equal(tenderChangeError(undefined), null);

const en = JSON.parse(
  fs.readFileSync(path.join(ROOT, 'frontend/src/lib/i18n/messages/en.json'), 'utf8'),
) as Record<string, Record<string, string>>;
for (const [ns, key] of Object.values(TENDER_CHANGE_ERRORS)) {
  assert.equal(typeof en[ns]?.[key], 'string', `${ns}.${key} exists`);
}

console.log('offer tender: all assertions passed');
