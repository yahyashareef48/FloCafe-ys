/**
 * Bills Print API Tests (supertest)
 *
 * Tests the POST /api/bills/:id/print and GET /api/bills/:id/print-history
 * endpoints by exercising the actual Express routes via supertest.
 *
 * Usage: ts-node --transpile-only -P tests/tsconfig.json tests/bills-print-api.test.ts
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

// Mock electron before importing any app modules
const Module = require('module');
const originalLoad = Module._load;
const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flo-bills-print-api-'));

const mockApp = {
  isPackaged: true,
  getPath: (_name: string) => testDir,
  getVersion: () => 'test',
};

Module._load = function (request: string, parent: unknown, isMain: boolean) {
  if (request === 'electron') return { app: mockApp };
  return originalLoad.apply(this, arguments as any);
};

// Set JWT_SECRET before importing auth modules
process.env.JWT_SECRET = 'test-secret-for-bills-print-api';

const express = require('express');
const jwt = require('jsonwebtoken');
const request = require('supertest');
const { initDatabase, getDatabase, closeDatabase } = require('../main/db');
const { getJWTSecret } = require('../main/routes/auth');
const { billRoutes } = require('../main/routes/bills');

let passed = 0;
let failed = 0;
let total = 0;

function assert(condition: boolean, message: string) {
  total++;
  if (condition) {
    passed++;
    console.log(`  ✓ ${message}`);
  } else {
    failed++;
    console.error(`  ✗ ${message}`);
  }
}

// ── Database setup ──────────────────────────────────────────────────────────

try {
  initDatabase();
} catch (error: any) {
  if (
    error?.code === 'ERR_DLOPEN_FAILED' &&
    String(error?.message || '').includes('NODE_MODULE_VERSION')
  ) {
    console.log('  ⚠ Skipping: better-sqlite3 ABI mismatch (run via Electron)');
    process.exit(77); // exit code 77 = skip (GNU convention)
  }
  console.error('Failed to initialize database:', error.message);
  process.exit(1);
}

const db = getDatabase();
// Regional settings come from signup, never a fallback; seed one
// explicitly so resolveRegionalSnapshot() resolves.
db.exec("INSERT OR IGNORE INTO settings (key, value) VALUES ('country', 'IN')");

// Create prerequisite rows for foreign keys
db.exec(
  "INSERT OR IGNORE INTO users (id, name, password, role) VALUES ('user-1', 'Test User', 'hash', 'cashier')",
);
db.exec(
  "INSERT OR IGNORE INTO users (id, name, password, role) VALUES ('user-2', 'Cashier Two', 'hash', 'cashier')",
);
db.exec(
  "INSERT OR IGNORE INTO orders (order_number, user_id) VALUES ('ORD-PRINT-API-0001', 'user-1')",
);
db.exec(
  "INSERT OR IGNORE INTO bills (bill_number, order_id) VALUES ('INV-PRINT-API-0001', (SELECT id FROM orders WHERE order_number = 'ORD-PRINT-API-0001'))",
);

const testBillId = db
  .prepare("SELECT id FROM bills WHERE bill_number = 'INV-PRINT-API-0001'")
  .get() as { id: number } | undefined;

// ── Express app for supertest ───────────────────────────────────────────────

// Build a minimal Express app that mirrors the production middleware stack
// (requireAuth + billRoutes) so supertest hits the real route handlers.
const app = express();
app.use(express.json());

// Replicate requireAuth from server.ts — verifies JWT and attaches decoded
// payload to req.user so downstream handlers can access it without re-verifying.
app.use((req: any, res: any, next: any) => {
  if (!req.path.startsWith('/api')) {
    next();
    return;
  }
  if (req.path === '/api/health') {
    next();
    return;
  }
  if (req.path.startsWith('/api/auth')) {
    next();
    return;
  }

  const authHeader = req.headers.authorization;
  if (!authHeader?.startsWith('Bearer ')) {
    res.status(401).json({ error: 'Authentication required' });
    return;
  }
  try {
    const payload = jwt.verify(authHeader.split(' ')[1], getJWTSecret());
    req.user = payload;
    next();
  } catch {
    res.status(401).json({ error: 'Invalid or expired token' });
  }
});

app.use('/api/bills', billRoutes);

// Generate a valid JWT for test requests
const token = jwt.sign(
  { userId: 'user-1', email: 'test@flo.local', role: 'cashier' },
  getJWTSecret(),
  { expiresIn: '1h' },
);
const authHeader = `Bearer ${token}`;

console.log('Bills Print API Tests (supertest)');
console.log('='.repeat(50));

// ── Tests ───────────────────────────────────────────────────────────────────

async function runTests() {
  // ── Test 1: POST /api/bills/:id/print logs print action ────────────
  console.log('\nTest 1: POST /api/bills/:id/print logs print action');
  {
    if (!testBillId) {
      assert(false, 'skipped: no test bill found');
    } else {
      const initialCount = (
        db
          .prepare('SELECT COUNT(*) as count FROM print_logs WHERE bill_id = ?')
          .get(testBillId.id) as { count: number }
      ).count;

      const res = await request(app)
        .post(`/api/bills/${testBillId.id}/print`)
        .set('Authorization', authHeader)
        .send({ print_type: 'receipt' });

      assert(res.status === 200, `POST /print returns 200 (got ${res.status})`);
      assert(res.body.success === true, 'POST /print returns success: true');
      assert(res.body.printLogId !== undefined, 'POST /print returns printLogId');

      const finalCount = (
        db
          .prepare('SELECT COUNT(*) as count FROM print_logs WHERE bill_id = ?')
          .get(testBillId.id) as { count: number }
      ).count;
      assert(finalCount === initialCount + 1, 'print_logs entry created for bill');
    }
  }

  // ── Test 2: POST /api/bills/:id/print with invalid bill returns 404 ─
  console.log('\nTest 2: POST /api/bills/:id/print with non-existent bill returns 404');
  {
    const res = await request(app)
      .post('/api/bills/999999/print')
      .set('Authorization', authHeader)
      .send({ print_type: 'receipt' });

    assert(res.status === 404, `returns 404 for non-existent bill (got ${res.status})`);
    assert(res.body.error !== undefined, 'response includes error message');
  }

  // ── Test 3: POST /api/bills/:id/print with reprint type ────────────
  console.log('\nTest 3: POST /api/bills/:id/print with reprint type');
  {
    if (!testBillId) {
      assert(false, 'skipped: no test bill found');
    } else {
      const res = await request(app)
        .post(`/api/bills/${testBillId.id}/print`)
        .set('Authorization', authHeader)
        .send({ print_type: 'reprint' });

      assert(res.status === 200, `reprint returns 200 (got ${res.status})`);
      assert(res.body.success === true, 'reprint returns success: true');

      const log = db
        .prepare('SELECT print_type FROM print_logs WHERE bill_id = ? ORDER BY id DESC LIMIT 1')
        .get(testBillId.id) as { print_type: string } | undefined;
      assert(log !== undefined, 'print_log row exists after reprint');
      assert(log!.print_type === 'reprint', 'print_type is "reprint"');
    }
  }

  // ── Test 4: POST /api/bills/:id/print with missing print_type returns 400 ──
  console.log('\nTest 4: POST /api/bills/:id/print with missing print_type returns 400');
  {
    if (!testBillId) {
      assert(false, 'skipped: no test bill found');
    } else {
      const res = await request(app)
        .post(`/api/bills/${testBillId.id}/print`)
        .set('Authorization', authHeader)
        .send({});

      assert(res.status === 400, `returns 400 for missing print_type (got ${res.status})`);
      assert(res.body.error !== undefined, 'response includes error message');
    }
  }

  // ── Test 5: POST /api/bills/:id/print without auth returns 401 ────
  console.log('\nTest 5: POST /api/bills/:id/print without auth returns 401');
  {
    if (!testBillId) {
      assert(false, 'skipped: no test bill found');
    } else {
      const res = await request(app)
        .post(`/api/bills/${testBillId.id}/print`)
        .send({ print_type: 'receipt' });

      assert(res.status === 401, `returns 401 without auth (got ${res.status})`);
    }
  }

  // ── Test 6: GET /api/bills/:id/print-history returns print logs ────
  console.log('\nTest 6: GET /api/bills/:id/print-history returns print logs');
  {
    if (!testBillId) {
      assert(false, 'skipped: no test bill found');
    } else {
      const res = await request(app)
        .get(`/api/bills/${testBillId.id}/print-history`)
        .set('Authorization', authHeader);

      assert(res.status === 200, `print-history returns 200 (got ${res.status})`);
      assert(Array.isArray(res.body.prints), 'print-history returns an array');
      assert(
        res.body.prints.length >= 2,
        `print-history has at least 2 entries (got ${res.body.prints.length})`,
      );
      assert(
        res.body.prints[0].user_name === 'Test User' ||
          res.body.prints[0].user_name === 'Cashier Two',
        'print log includes user_name',
      );
    }
  }

  // ── Test 7: GET /api/bills/:id/print-history returns empty for bill with no prints ──
  console.log('\nTest 7: GET /api/bills/:id/print-history returns empty for new bill');
  {
    // Create a new bill with no print history
    db.exec(
      "INSERT OR IGNORE INTO orders (order_number, user_id) VALUES ('ORD-PRINT-API-EMPTY', 'user-1')",
    );
    const newOrder = db
      .prepare("SELECT id FROM orders WHERE order_number = 'ORD-PRINT-API-EMPTY'")
      .get() as { id: number };
    db.exec(
      `INSERT INTO bills (bill_number, order_id) VALUES ('INV-PRINT-API-EMPTY', ${newOrder.id})`,
    );
    const newBill = db
      .prepare("SELECT id FROM bills WHERE bill_number = 'INV-PRINT-API-EMPTY'")
      .get() as { id: number };

    const res = await request(app)
      .get(`/api/bills/${newBill.id}/print-history`)
      .set('Authorization', authHeader);

    assert(res.status === 200, `print-history returns 200 (got ${res.status})`);
    assert(
      Array.isArray(res.body.prints),
      'print-history returns an array for bill with no prints',
    );
    assert(res.body.prints.length === 0, 'print-history is empty for bill with no prints');
  }

  // ── Test 8: POST /api/bills/:id/print updates bill printed_at ──────
  console.log('\nTest 8: POST /api/bills/:id/print updates bill printed_at');
  {
    if (!testBillId) {
      assert(false, 'skipped: no test bill found');
    } else {
      // Reset printed_at
      db.prepare('UPDATE bills SET printed_at = NULL WHERE id = ?').run(testBillId.id);
      const before = db.prepare('SELECT printed_at FROM bills WHERE id = ?').get(testBillId.id) as {
        printed_at: string | null;
      };
      assert(before.printed_at === null, 'printed_at is null before print');

      const res = await request(app)
        .post(`/api/bills/${testBillId.id}/print`)
        .set('Authorization', authHeader)
        .send({ print_type: 'receipt' });

      assert(res.status === 200, `print returns 200 (got ${res.status})`);
      const after = db.prepare('SELECT printed_at FROM bills WHERE id = ?').get(testBillId.id) as {
        printed_at: string | null;
      };
      assert(after.printed_at !== null, 'printed_at is set after print');
    }
  }

  // ── Test 9: GET /api/bills/:id returns hydrated loyalty fields ──────────
  console.log('\nTest 9: GET /api/bills/:id returns hydrated loyalty fields');
  {
    db.prepare('INSERT INTO tables (id, number) VALUES (?, ?)').run('table-print-api-bill', 'B-12');
    db.prepare('UPDATE orders SET table_id = ? WHERE order_number = ?').run(
      'table-print-api-bill',
      'ORD-PRINT-API-0001',
    );
    const customerId = 'customer-print-api-loyalty';
    db.exec(
      `INSERT OR REPLACE INTO customers (id, name, phone) VALUES ('${customerId}', 'Loyalty Customer', '+91 9876543210')`,
    );
    db.prepare('UPDATE bills SET customer_id = ? WHERE id = ?').run(customerId, testBillId?.id);
    db.prepare(`DELETE FROM loyalty_ledger WHERE customer_id = ?`).run(customerId);
    db.prepare(
      `INSERT INTO loyalty_ledger (customer_id, bill_id, type, amount, description) VALUES (?, ?, 'credit', ?, ?)`,
    ).run(customerId, testBillId?.id, 14, 'API test earned points');
    db.prepare(
      `INSERT INTO loyalty_ledger (customer_id, bill_id, type, amount, description) VALUES (?, ?, 'debit', ?, ?)`,
    ).run(customerId, testBillId?.id, 5, 'API test redeemed points');
    db.prepare(
      `INSERT OR REPLACE INTO settings (key, value) VALUES ('loyalty_enabled', 'true')`,
    ).run();

    if (!testBillId) {
      assert(false, 'skipped: no test bill found');
    } else {
      const res = await request(app)
        .get(`/api/bills/${testBillId.id}`)
        .set('Authorization', authHeader);

      assert(res.status === 200, `GET bill returns 200 (got ${res.status})`);
      assert(res.body.bill.points_earned === 14, 'GET bill returns earned loyalty points');
      assert(res.body.bill.points_redeemed === 5, 'GET bill returns redeemed loyalty points');
      assert(res.body.bill.points_balance === 9, 'GET bill returns current loyalty balance');
      assert(res.body.bill.order.table.name === 'B-12', 'GET bill returns the order table name');
    }
  }

  // ── Test 10: prepareReceipt honors the arabicShaping request override (#437) ──
  console.log('\nTest 10: prepareReceipt arabicShaping override (#437)');
  {
    const { prepareReceipt } = require('../main/printers/thermal');

    const persianOrder = {
      order_number: 'ORD-FA-437',
      created_at: '2026-08-21 10:00:00',
      items: [
        {
          product_name: 'چای زعفرانی مخصوص',
          quantity: 2,
          unit_price: 250000,
          total: 500000,
          tax_amount: 0,
          addons: [],
          special_instructions: '',
        },
        {
          product_name: 'Espresso',
          quantity: 1,
          unit_price: 200000,
          total: 200000,
          tax_amount: 0,
          addons: [],
          special_instructions: '',
        },
      ],
    };
    const persianBill = {
      bill_number: 'INV-FA-437',
      subtotal: 700000,
      discount_amount: 0,
      tax_amount: 0,
      service_charge: 0,
      delivery_charge: 0,
      total: 700000,
    };
    const iranBiz = { name: 'کافه فلو', currency_symbol: 'IRR', country: 'IR' };

    // No override and no profile capability: the paid Persian row refuses the
    // receipt before transport.
    const withoutOverride = prepareReceipt(persianOrder, persianBill, iranBiz, 'compact', true);
    const withoutText = withoutOverride.data.toString('utf8');
    assert(!withoutText.includes('چای زعفرانی'), 'without override, Persian item line is skipped');
    assert(
      withoutOverride.warnings.some((w: any) => /Persian\/Arabic/.test(w.message)),
      'without override, skipped Persian line reports Arabic-shaping warning',
    );
    assert(
      withoutOverride.data.length === 0,
      'without override, unsupported financial receipt is refused',
    );
    assert(
      withoutOverride.warnings.some((w: any) => w.kind === 'financial'),
      'without override, refusal reports a financial warning',
    );

    // Explicit request-body override (renderer global setting): Persian prints.
    const withOverride = prepareReceipt(
      persianOrder,
      persianBill,
      iranBiz,
      'compact',
      true,
      false,
      true,
    );
    const withText = withOverride.data.toString('utf8');
    assert(
      withText.includes('چای زعفرانی'),
      'with arabicShaping:true override, Persian item line is emitted',
    );
    assert(
      withOverride.warnings.length === 0,
      'with override, no unsupported-line warnings remain',
    );
  }

  console.log("\nTest: GET /api/bills/:id carries each line's offers, scaled to a split check");
  {
    const orderId = Number(
      db
        .prepare(
          "INSERT INTO orders (order_number, user_id, subtotal, total, offer_discount_amount) VALUES ('ORD-PRINT-OFFERS', 'user-1', 16, 16, 4)",
        )
        .run().lastInsertRowid,
    );
    const itemId = Number(
      db
        .prepare(`INSERT INTO order_items (order_id, product_id, product_name, quantity, unit_price, subtotal, discount_amount,
            offer_discount_amount, manual_discount_amount, total, status)
          VALUES (?, 'p-burger', 'Burger', 2, 11, 16, 6, 4, 2, 16, 'served')`)
        .run(orderId).lastInsertRowid,
    );
    db.prepare(`INSERT INTO order_item_offers (order_item_id, order_id, offer_id, offer_revision, offer_name, amount, free_qty)
      VALUES (?, ?, 'happy', 1, 'Happy hour', 4, 0)`).run(itemId, orderId);
    const wholeBillId = Number(
      db
        .prepare(
          "INSERT INTO bills (bill_number, order_id, subtotal, total, offer_discount_amount) VALUES ('INV-PRINT-OFFERS', ?, 16, 16, 4)",
        )
        .run(orderId).lastInsertRowid,
    );
    const splitIds = ['A', 'B'].map((suffix) =>
      Number(
        db
          .prepare(
            "INSERT INTO bills (bill_number, order_id, subtotal, total, offer_discount_amount, split_group_id) VALUES (?, ?, 8, 8, 2, 'offers-split')",
          )
          .run(`INV-PRINT-OFFERS-${suffix}`, orderId).lastInsertRowid,
      ),
    );
    for (const billId of splitIds) {
      db.prepare('INSERT INTO bill_items (bill_id, order_item_id, quantity) VALUES (?, ?, 1)').run(
        billId,
        itemId,
      );
    }

    const whole = await request(app)
      .get(`/api/bills/${wholeBillId}`)
      .set('Authorization', authHeader);
    const wholeItem = whole.body.bill?.order?.items?.[0];
    assert(whole.status === 200, `whole bill returns 200 (got ${whole.status})`);
    assert(
      JSON.stringify(wholeItem?.offers?.map((o: any) => [o.name, o.amount])) ===
        JSON.stringify([['Happy hour', 4]]),
      `whole bill item carries its offer (got ${JSON.stringify(wholeItem?.offers)})`,
    );
    assert(wholeItem?.manual_discount_amount === 2, 'whole bill item keeps its manual discount');

    const split = await request(app)
      .get(`/api/bills/${splitIds[0]}`)
      .set('Authorization', authHeader);
    const splitItem = split.body.bill?.order?.items?.[0];
    assert(split.status === 200, `split check returns 200 (got ${split.status})`);
    assert(splitItem?.quantity === 1, 'split check item carries its share of the quantity');
    assert(
      JSON.stringify(splitItem?.offers?.map((o: any) => [o.name, o.amount])) ===
        JSON.stringify([['Happy hour', 2]]),
      `split check item offer is scaled to its units (got ${JSON.stringify(splitItem?.offers)})`,
    );
    assert(
      splitItem?.manual_discount_amount === 1,
      'split check item manual discount is scaled to its units',
    );
    assert(
      splitItem?.offer_discount_amount === 2,
      'split check item offer total is scaled to its units',
    );
  }

  console.log(
    '\nTest: a tax-exclusive offer line prints before tax and before its offer, whole and split',
  );
  {
    const orderId = Number(
      db
        .prepare(
          "INSERT INTO orders (order_number, user_id, subtotal, tax_amount, total, offer_discount_amount) VALUES ('ORD-PRINT-TAXED-OFFER', 'user-1', 96, 6.72, 102.72, 24)",
        )
        .run().lastInsertRowid,
    );
    const itemId = Number(
      db
        .prepare(`INSERT INTO order_items (order_id, product_id, product_name, quantity, unit_price, subtotal, tax_amount,
            tax_type, discount_amount, offer_discount_amount, manual_discount_amount, total, status)
          VALUES (?, 'p-coffee', 'E2E Coffee', 2, 60, 96, 6.72, 'exclusive', 24, 24, 0, 102.72, 'served')`)
        .run(orderId).lastInsertRowid,
    );
    db.prepare(`INSERT INTO order_item_offers (order_item_id, order_id, offer_id, offer_revision, offer_name, amount, free_qty)
      VALUES (?, ?, 'happy', 1, 'Happy hour 20%', 24, 0)`).run(itemId, orderId);
    const wholeBillId = Number(
      db
        .prepare(
          "INSERT INTO bills (bill_number, order_id, subtotal, tax_amount, total, offer_discount_amount) VALUES ('INV-PRINT-TAXED-OFFER', ?, 96, 6.72, 102.72, 24)",
        )
        .run(orderId).lastInsertRowid,
    );
    const splitIds = ['A', 'B'].map((suffix) =>
      Number(
        db
          .prepare(
            "INSERT INTO bills (bill_number, order_id, subtotal, tax_amount, total, offer_discount_amount, split_group_id) VALUES (?, ?, 48, 3.36, 51.36, 12, 'taxed-offer-split')",
          )
          .run(`INV-PRINT-TAXED-OFFER-${suffix}`, orderId).lastInsertRowid,
      ),
    );
    for (const billId of splitIds) {
      db.prepare('INSERT INTO bill_items (bill_id, order_item_id, quantity) VALUES (?, ?, 1)').run(
        billId,
        itemId,
      );
    }

    const { buildBillDocument } = require('../shared/print/document');
    const {
      buildBillPrintContext,
      buildBillPrintData,
    } = require('../main/printers/document-classic');
    const { loadFrontendPrintModules } = require('./helpers/receipt-column-measure');
    const fe = loadFrontendPrintModules();
    const business = { country: 'IN', currency: 'INR', offers_enabled: true };
    const itemRow = (document: any) =>
      document.blocks.find((block: any) => block.kind === 'item-table')?.rows?.[0];
    const printedRows = (bill: any) => ({
      backend: itemRow(
        buildBillDocument(
          buildBillPrintData(bill.order, bill, business, false),
          buildBillPrintContext({ columns: 42, language: 'en', business }),
        ),
      ),
      frontend: itemRow(
        fe.printDocument.buildFrontendBillDocument(
          bill,
          { currency: 'INR', country: 'IN' },
          { languages: ['en'], showSavings: true },
        ),
      ),
    });

    const whole = await request(app)
      .get(`/api/bills/${wholeBillId}`)
      .set('Authorization', authHeader);
    assert(whole.status === 200, `whole bill returns 200 (got ${whole.status})`);
    for (const [path, row] of Object.entries(printedRows(whole.body.bill))) {
      assert(
        row?.amount === 120,
        `${path}: whole bill line prints 120.00 before tax and offer (got ${row?.amount})`,
      );
      assert(
        row?.discounts?.[0]?.amount === 24,
        `${path}: whole bill offer line prints -24.00 (got ${row?.discounts?.[0]?.amount})`,
      );
    }

    const split = await request(app)
      .get(`/api/bills/${splitIds[0]}`)
      .set('Authorization', authHeader);
    assert(split.status === 200, `split check returns 200 (got ${split.status})`);
    for (const [path, row] of Object.entries(printedRows(split.body.bill))) {
      assert(
        row?.amount === 60,
        `${path}: split check line prints its share before tax and offer, 60.00 (got ${row?.amount})`,
      );
      assert(
        row?.discounts?.[0]?.amount === 12,
        `${path}: split check offer line prints its share, -12.00 (got ${row?.discounts?.[0]?.amount})`,
      );
    }
  }

  console.log('\n' + '='.repeat(50));
  console.log(`${passed}/${total} passed, ${failed} failed`);

  closeDatabase();
  Module._load = originalLoad;
  fs.rmSync(testDir, { recursive: true, force: true });

  process.exit(failed === 0 ? 0 : 1);
}

runTests();
