# Daily sales export (XLSX / CSV)

Contract for `GET /api/reports/daily-sales/export`: an owner-only export of one tenant business
day as a single XLSX workbook or a set of CSV files (three, or four while offers are enabled).

## Scope

- One business day at a time (no multi-day ranges).
- Formats: `xlsx` (Summary + Items + Payments sheets in one workbook) and `csv` (separate `summary`, `items`, and `payments` files; each request returns one part).
- While `offers_enabled` is `true`, Items gains the offer split of `item_discounts` and the export adds an Offers sheet and an `offers` CSV part. While it is `false`, the export is byte-for-byte what it was before offers existed, even for a day that has offer data from when they were on.
- Owner-only. No PII, no staff/Addons sheets.

## Architecture

| Layer             | File                                              | Responsibility                                                                                                                                                                                                                                              |
| ----------------- | ------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Dataset builder   | `main/services/daily-sales-export.ts`             | Single source of truth for all accounting: `buildDailySalesExportDataset`, `dailySalesSummaryMetricRows`, `dailySalesItemColumns`, `DAILY_SALES_OFFER_COLUMNS`, `DAILY_SALES_PAYMENT_COLUMNS`.                                                              |
| Offer totals      | `main/services/offer-sales.ts`                    | `offerSalesBetween`: per-offer applications, units, discount and net sales from `order_item_offers`, shared with the Z report and `GET /api/offers/stats`.                                                                                                  |
| Serializers       | `main/services/daily-sales-export-files.ts`       | Encode only - no accounting math. `serializeDailySalesExportXlsx`, `serializeDailySalesExportCsv`, `dailySalesExportFilename`.                                                                                                                              |
| Shared CSV helper | `main/lib/csv.ts`                                 | `toCsvRow` with CWE-1236 formula neutralization (leading quote on `= + - @` non-numerics); `main/routes/menu-csv.ts` wraps it via `toQuoteV1CsvRow` (see [product invariants](product-invariants.md#catalog-csv-encoding-and-legacy-apostrophe-ambiguity)). |
| Endpoint          | `main/routes/reports.ts`                          | Validation, serialization, headers, error mapping (400 / 401 / 403 / 409 / 500).                                                                                                                                                                            |
| Frontend          | `frontend/src/app/(dashboard)/dashboard/page.tsx` | Blob download only; two buttons shown when `periodMode === 'day'` (CSV downloads every part, `offers` only while offers are enabled).                                                                                                                       |

Backend owns all logic; the frontend never computes totals.

## Accounting rules (approved contract)

- **Sale day:** keyed on `bills.paid_at`. Include cancelled-but-paid bills; exclude open/unpaid and pre-payment voided bills.
- **Refunds:** keyed on `refunds.created_at` (not attributed to the original pay day).
- **`net_collected = gross_collected - refunds_issued`.**
- **Counts:** both `order_count` (distinct orders) and `paid_bill_count`.
- **Payment methods:** `paymentMethodBreakdown(paidOnly, refunds-by-created_at, keyByPaidAt)` so `Σ payment totals = net_collected`. Only totals are exported (no per-method `count` - that count covers payment+refund lines, not payments). Summary keys use stable snake_case (`payment_visa_terminal_2` for `Visa Terminal 2`).
- **Items:** products on paid bills, split via `bill_items`; exclude `status IN ('cancelled','voided','void_adjustment')`; include `refunded` originals (they were collected; cash reversal lives only in `refunds_issued`). Group by `product_id` + snapshot `product_name` + `product_sku`. Add-ons fold into the parent item. Order-level discounts are Summary-only. Ingredient cost, profit, and margin use frozen `order_items.ingredient_cost` on lines with `ingredient_cost_known = 1` (allocated by `bi.quantity / oi.quantity` on split bills) against ex-tax net item sales of those known-cost lines (`known_cost_net_item_sales`); `cost_status` and `cost_coverage_status` are `known`, `partial`, or `unknown` (when `unknown`, cost, profit, and margin are `null`; see [product invariants](product-invariants.md#supplies-stock-and-recipe-depletion)).
- **Payments:** one row per `bills.payment_details` ledger line of every bill paid in the window, including lines recorded on an earlier day for a bill settled in this one. `payment_time` is the line's timestamp in the store timezone (`YYYY-MM-DD HH:MM:SS`); `method` resolves custom methods to their current name; `transaction_id` is the stored external reference verbatim (empty when none), so card lines can be matched against the card terminal's batch report. Refunds are not rows here.
- **Offer split (offers enabled):** `offer_discounts` and `manual_item_discounts` sum `order_items.offer_discount_amount` and `order_items.manual_discount_amount` over the same lines and split allocation as `item_discounts`.
- **Offers (offers enabled):** one row per offer from `order_item_offers` joined through `order_items`, with exactly the Items line filter and `bi.quantity / oi.quantity` split allocation. `applications` counts distinct paid orders the offer saved money on (an order paid in split checks counts once), `units` sums the quantity of the discounted lines, and `discount` sums the allocations. A renamed offer reports under its latest stored name.
- **`discount_total`** = order-level (`bills.discount_amount`) + item-level discounts.
- **No** tips, no alternate refund attribution, no `net_ex_tax` metric.

### Reconciliation identities

| Identity             | Expected                                                            |
| -------------------- | ------------------------------------------------------------------- |
| `Σ net_item_sales`   | `= Σ bills.subtotal` (paid window)                                  |
| `Σ gross_item_sales` | `= Σ net_item_sales + Σ item_discounts`                             |
| `Σ offer_discounts`  | `+ Σ manual_item_discounts = Σ item_discounts` (offers enabled)     |
| `Σ Offers.discount`  | `= Σ offer_discounts` (offers enabled)                              |
| `Σ payment_<method>` | `= net_collected`                                                   |
| `Σ Payments.amount`  | `= gross_collected`                                                 |
| `Σ item tax_amount`  | `≠ tax_total` - intentional (per-line tax vs aggregated components) |

## File formats

- **XLSX:** sheets `Summary`, `Items`, then `Payments`, then `Offers` while offers are enabled. Money cells are numeric with `moneyNumFmt(fractionDigits)` and percentage cells (`*_percent`) use `'0.00'`; `null` cost, profit, and margin values are empty string `""`; no formulas. Frozen header row.
- **CSV:** stable English snake_case headers; ASCII `.` decimals; formula-neutralized via shared `toCsvRow`.
- **Filenames:** `daily-sales-YYYY-MM-DD.xlsx`, `daily-sales-YYYY-MM-DD-summary.csv`, `daily-sales-YYYY-MM-DD-items.csv`, `daily-sales-YYYY-MM-DD-payments.csv`, `daily-sales-YYYY-MM-DD-offers.csv` (from `dailySalesExportFilename`). `part=offers` returns the header only while offers are disabled.

### Summary metric field order

`business_date`, `timezone`, `business_day_start`, `currency`, `order_count`, `paid_bill_count`, `gross_collected`, `refunds_issued`, `net_collected`, `tax_total`, `discount_total`, `service_charge_total`, `packaging_charge_total`, `delivery_charge_total`, `known_cost_net_item_sales`, `ingredient_cost_total`, `gross_profit_total`, `gross_margin_percent`, `cost_coverage_status`, then one `payment_<method>` total per method (snake_case key via `dailySalesPaymentMetricKey`).

### Items columns

`product_id`, `product_name`, `product_sku`, `quantity`, `gross_item_sales`, `item_discounts`, `net_item_sales`, `tax_amount`, `ingredient_cost`, `profit`, `margin_percent`, `cost_status`. While offers are enabled, `offer_discounts` and `manual_item_discounts` follow `item_discounts`.

### Offers columns

`offer_id`, `offer`, `applications`, `units`, `discount`.

### Payments columns

`bill_number`, `order_number`, `payment_time`, `method`, `amount`, `transaction_id`.

## API

See [API.md § GET `/api/reports/daily-sales/export`](api.md#get-apireportsdaily-salesexport).

## Tests

- `tests/daily-sales-export.test.ts` (`npm run test:daily-sales-export`) - role gating, validation, XLSX sheet/metric assertions, Payments rows (store-local time, verbatim transaction id), CSV headers and filenames, formula neutralization, empty-day header-only Items and Payments, and the offer columns, Offers sheet and CSV part (unchanged export while offers are off, excluded lines, split allocation, both offer identities).
- Script coverage gate: `test:daily-sales-export` is chained from `npm test`; `npm run test:script-coverage` fails if it is removed from the chain without adding it to `TEST_EXCLUSIONS`.
