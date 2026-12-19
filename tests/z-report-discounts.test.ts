/**
 * Z report discounts: `cash_closures.discounts_json` and its printed section.
 *
 * Covers:
 *  - Offers off: the closure stores no discounts and the printed Z is byte-identical.
 *  - Offers on: manual order, manual item and per-offer totals stored in minor units,
 *    with the daily export's line filter and split allocation; returned by the close
 *    and by GET /api/reports/z-report; printed only when non-zero.
 *
 * Usage: node tests/run-electron-node-test.cjs tests/z-report-discounts.test.ts
 */

const Module = require('module');
const originalLoad = Module._load;
const fs = require('fs');
const os = require('os');
const path = require('path');
const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flo-z-discounts-'));

Module._load = function (request: string, parent: unknown, isMain: boolean) {
  if (request === 'electron') {
    return { app: { isPackaged: true, getPath: () => testDir, getVersion: () => 'test' } };
  }
  return originalLoad.apply(this, arguments as any);
};

const {
  initTestDb,
  createApp,
  startServer,
  seedOwnerUser,
  assertOrThrow,
  assertEqualOrThrow,
  assertIncludesOrThrow,
  getResults,
  closeDatabase,
} = require('./helpers/test-setup');
const { cashClosureRoutes, computePeriodAggregates } = require('../main/routes/cash-closures');
const { reportRoutes } = require('../main/routes/reports');
const { buildZReportBody } = require('../main/printers/thermal');
const { buildZReportDocument } = require('../shared/print/z-report');
const { dayBoundsInTimezone } = require('../main/db');

function dbTimestamp(date: Date): string {
  return date.toISOString().replace('T', ' ').replace(/\..*$/, '');
}

function printedText(z: unknown): string {
  return buildZReportBody(z, 'en', { columns: 48 }).toString('latin1');
}

async function main() {
  console.log('Z report discounts (discounts_json + printed section)');
  console.log('='.repeat(64));

  const db = initTestDb();
  const { authHeader } = seedOwnerUser(db);
  const app = createApp({ '/api/cash-closures': cashClosureRoutes, '/api/reports': reportRoutes });
  const { baseUrl, server } = await startServer(app);

  const insertOrder = db.prepare(`
    INSERT INTO orders (order_number, user_id, type, status, subtotal, total, created_at, updated_at, completed_at)
    VALUES (?, 'owner-test-001', 'takeaway', 'completed', ?, ?, ?, ?, ?)
  `);
  const insertItem = db.prepare(`
    INSERT INTO order_items (order_id, product_id, product_name, quantity, unit_price, subtotal,
      discount_amount, offer_discount_amount, manual_discount_amount, tax_amount, total, status, created_at, updated_at)
    VALUES (?, 'prod-z', 'Latte', ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)
  `);
  const insertAllocation = db.prepare(`
    INSERT INTO order_item_offers (order_item_id, order_id, offer_id, offer_revision, offer_name, amount, free_qty)
    VALUES (?, ?, ?, 1, ?, ?, 0)
  `);
  const insertBill = db.prepare(`
    INSERT INTO bills (bill_number, order_id, subtotal, total, paid_amount, balance, payment_status,
      payment_details, paid_at, discount_amount, offer_discount_amount, split_group_id, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, 0, 'paid', ?, ?, ?, ?, ?, ?, ?)
  `);

  function seedDay(day: string, prefix: string) {
    const at = dbTimestamp(new Date(`${day}T08:00:00Z`));
    const order = (number: string, amount: number) =>
      Number(insertOrder.run(number, amount, amount, at, at, at).lastInsertRowid);
    const line = (
      orderId: number,
      qty: number,
      gross: number,
      offer: number,
      manual: number,
      status = 'ready',
    ) => {
      const net = gross - offer - manual;
      return Number(
        insertItem.run(
          orderId,
          qty,
          gross / qty,
          net,
          offer + manual,
          offer,
          manual,
          net,
          status,
          at,
          at,
        ).lastInsertRowid,
      );
    };
    const bill = (
      number: string,
      orderId: number,
      amount: number,
      manualOrder: number,
      offer: number,
      splitGroup: string | null,
    ) =>
      Number(
        insertBill.run(
          number,
          orderId,
          amount,
          amount,
          amount,
          JSON.stringify([{ method: 'card', amount, timestamp: at }]),
          at,
          manualOrder,
          offer,
          splitGroup,
          at,
          at,
        ).lastInsertRowid,
      );

    // Whole bill: manual order discount 2; a line with Happy hour 4 and a manual 1;
    // a line sharing Happy hour 1 and Combo 2; an excluded adjustment row.
    const orderA = order(`${prefix}-A`, 26);
    const first = line(orderA, 2, 20, 4, 1);
    insertAllocation.run(first, orderA, 'offer-happy', 'Happy hour', 4);
    const second = line(orderA, 1, 15, 3, 0);
    insertAllocation.run(second, orderA, 'offer-happy', 'Happy hour', 1);
    insertAllocation.run(second, orderA, 'offer-combo', 'Combo', 2);
    const adjustment = line(orderA, -1, -10, 7, 5, 'void_adjustment');
    insertAllocation.run(adjustment, orderA, 'offer-happy', 'Happy hour', 7);
    bill(`${prefix}-BA`, orderA, 26, 2, 7, null);

    // Split checks: Happy hour 6 and a manual 2 on a line of 2, one unit per check.
    const orderB = order(`${prefix}-B`, 12);
    const split = line(orderB, 2, 20, 6, 2);
    insertAllocation.run(split, orderB, 'offer-happy', 'Happy hour', 6);
    for (const number of [`${prefix}-BB1`, `${prefix}-BB2`]) {
      const billId = bill(number, orderB, 6, 0, 3, `${prefix}-split`);
      db.prepare('INSERT INTO bill_items (bill_id, order_item_id, quantity) VALUES (?, ?, 1)').run(
        billId,
        split,
      );
    }
  }

  async function closeDay(day: string) {
    const res = await fetch(`${baseUrl}/api/cash-closures`, {
      method: 'POST',
      headers: { ...authHeader, 'Content-Type': 'application/json' },
      body: JSON.stringify({ business_date: day, opening_float_cents: 0, counted_cash_cents: 0 }),
    });
    assertEqualOrThrow(res.status, 201, `close ${day} → 201`);
    return (await res.json()).zReport;
  }

  async function storedZ(day: string) {
    const res = await fetch(`${baseUrl}/api/reports/z-report?date=${day}`, {
      headers: authHeader,
    });
    assertEqualOrThrow(res.status, 200, `GET z-report ${day} → 200`);
    return (await res.json()).zReport;
  }

  try {
    console.log('\n─── Offers off: nothing stored, Z unchanged ───');
    {
      const day = '2026-09-20';
      seedDay(day, 'OFF');
      const closed = await closeDay(day);
      assertOrThrow(!('discounts' in closed), 'close response has no discounts field');
      const row = db
        .prepare(
          "SELECT discounts_json FROM cash_closures WHERE business_date = ? AND scope = 'day'",
        )
        .get(day);
      assertEqualOrThrow(row.discounts_json, null, 'discounts_json stays NULL');
      const stored = await storedZ(day);
      assertOrThrow(!('discounts' in stored), 'GET z-report has no discounts field');
      assertOrThrow(
        buildZReportBody(closed, 'en', { columns: 48 }).equals(
          buildZReportBody({ ...closed, discounts: null }, 'en', { columns: 48 }),
        ),
        'a stored null snapshot prints the same Z as no snapshot',
      );
      assertOrThrow(!printedText(closed).includes('Discounts'), 'no discount section printed');
    }

    console.log('\n─── Offers on: totals stored and printed ───');
    db.prepare("UPDATE settings SET value = 'true' WHERE key = 'offers_enabled'").run();
    try {
      const day = '2026-09-21';
      seedDay(day, 'ON');
      const closed = await closeDay(day);
      const expected = {
        manual_order_cents: 200,
        manual_item_cents: 300,
        offers: [
          { offer_id: 'offer-happy', name: 'Happy hour', applications: 2, discount_cents: 1100 },
          { offer_id: 'offer-combo', name: 'Combo', applications: 1, discount_cents: 200 },
        ],
      };
      assertEqualOrThrow(
        JSON.stringify(closed.discounts),
        JSON.stringify(expected),
        'close response: manual order 2, manual item 1 + split 1 + 1, Happy hour 11, Combo 2',
      );
      const row = db
        .prepare(
          "SELECT discounts_json FROM cash_closures WHERE business_date = ? AND scope = 'day'",
        )
        .get(day);
      assertEqualOrThrow(row.discounts_json, JSON.stringify(expected), 'discounts_json stored');
      const stored = await storedZ(day);
      assertEqualOrThrow(
        JSON.stringify(stored.discounts),
        JSON.stringify(expected),
        'GET z-report returns the stored discounts',
      );

      const text = printedText(closed);
      assertIncludesOrThrow(text, 'Discounts', 'discount section heading printed');
      for (const [label, amount] of [
        ['Manual order discounts', '2.00'],
        ['Manual item discounts', '3.00'],
        ['Happy hour', '11.00'],
        ['Combo', '2.00'],
        ['Total discounts', '18.00'],
      ]) {
        const printedLine = text.split('\n').find((candidate) => candidate.includes(label)) ?? '';
        assertIncludesOrThrow(printedLine, amount, `${label} prints ${amount}`);
      }
      const refundsAt = text.indexOf('Refunds');
      const discountsAt = text.indexOf('Discounts');
      const taxAt = text.indexOf('Tax breakdown');
      assertOrThrow(
        refundsAt >= 0 && refundsAt < discountsAt && discountsAt < taxAt,
        'discounts print between refunds and tax',
      );

      // A session window reads the same aggregates.
      const [start, end] = dayBoundsInTimezone(day, 'Asia/Kolkata', '00:00');
      const window = computePeriodAggregates(db, start, end, [], 0);
      assertEqualOrThrow(
        JSON.stringify(window.discounts),
        JSON.stringify(expected),
        'computePeriodAggregates returns the same totals for an explicit window',
      );
    } finally {
      db.prepare("UPDATE settings SET value = 'false' WHERE key = 'offers_enabled'").run();
    }

    console.log('\n─── Zero discounts print nothing ───');
    {
      const document = buildZReportDocument(
        {
          zNumber: 1,
          businessDate: '2026-09-22',
          periodStart: '',
          periodEnd: '',
          openingFloatCents: 0,
          payInCents: 0,
          payOutCents: 0,
          safeDropCents: 0,
          paymentMethods: [],
          refundCount: 0,
          refundedCents: 0,
          taxComponents: [],
          staffSales: [],
          discounts: {
            manualOrderCents: 0,
            manualItemCents: 0,
            offers: [{ name: 'Happy hour', discountCents: 0 }],
          },
          expectedCashCents: 0,
          countedCashCents: 0,
          varianceCents: 0,
          closedByName: '',
          businessName: '',
          businessAddress: '',
          taxRegistrationNumber: '',
          isReprint: false,
        },
        {
          languages: ['en'],
          baseDirection: 'ltr',
          resolveLabel: (conceptId: string) => conceptId,
        },
      );
      assertEqualOrThrow(document.discounts, null, 'all-zero discounts build no block');
    }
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
