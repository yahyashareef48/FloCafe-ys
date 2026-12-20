# Order lifecycle

An order is the server's record of a sale in progress. The renderer collects choices - cart lines, a
table, a discount, a tender - and submits them; the API resolves prices, tax, discounts, balances,
and settlement, and the renderer reads the result back. What a customer owes is never decided in the
renderer; the reasoning is in
[0002: backend-authoritative security and tax](../decisions/0002-backend-authoritative-security-and-tax.md).

```mermaid
flowchart LR
  Cart["Cart in the renderer"] -->|"POST /api/held-orders"| Held["held_orders row<br/>tables.status = held"]
  Cart -->|"POST /api/orders"| Order["orders row<br/>status = pending"]
  Held -->|"DELETE the hold, then restore cached cart"| Cart
  Order -->|"PATCH /discount, /items, /status"| Order
  Order -->|"POST /api/bills/generate"| Bill["bills row<br/>payment_status = unpaid"]
  Bill -->|"POST /api/bills/:id/payment(s)"| Settled["partial or paid"]
  Settled -->|"last unpaid bill settles; order is not terminal"| Done["orders.status = completed<br/>dine-in table released"]
  Settled -->|"POST /api/refunds"| Refund["refunds row<br/>bill partially_refunded or refunded"]
```

The endpoint tables, authorization gates, and rate limits are in the
[API reference](../reference/api.md); this page explains how the stages fit together and where each
boundary fails.

## Cart and held carts

A held cart is a snapshot of the renderer's cart, not an order. `POST /api/held-orders` stores it in
`held_orders` and marks the table `held`; nothing is priced, stock is not touched, and no kitchen
ticket exists. A table holds at most one cart: posting again for the same table replaces the stored
row, returning a new `ho-` id.

The POS resume path is [`frontend/src/store/held-orders.ts`](../../frontend/src/store/held-orders.ts)
plus the POS page at `frontend/src/app/(dashboard)/pos/page.tsx`: the store deletes the persisted
hold before returning its cached cart, which the page then loads into the renderer for checkout.
Order creation happens later. If checkout or order creation fails after the restore, the hold is
already gone and the cart remains only in renderer memory. The held-order API reference describes
the delete guard and table update.

Cart decisions travel with the hold as ids (`waivedChargeIds`, `optedInChargeIds`, and
`offerSelections`) and are handed to the charges and offers engines when the order is created, which
stay authoritative about which of them apply. A manager approval given in the cart is never stored
with the hold, so a resumed cart asks for it again.

## Creating the order

`POST /api/orders` in [`main/routes/orders.ts`](../../main/routes/orders.ts) is the pricing entry
point. It requires 1 to 200 items and a `type` of `dine_in`, `takeaway`, `delivery`, or `online`, and
accepts a table, customer, guest count, notes, manual charge amounts, cart charge choices, and the
delivery-only fields documented in the API reference.

Everything monetary is resolved server-side inside one transaction:

- Each line is priced from the catalog by `priceLine` (see [Pricing](#pricing)). A client-sent
  price is never read.
- Quantity rules are checked per sale unit, including fractional and weight-precision products.
- Stock deduction and recipe depletion are written in the same transaction, so the order and its
  inventory effects commit together.
- Each line's tax is computed by the tax engine ([Taxation](taxation.md)) and stored on the line as
  `tax_amount`, `tax_breakdown`, `tax_snapshot`, and `tax_type`.
- The charges engine decides which configured charges apply, honouring the cart's waived and
  opted-in ids. Standard ids are projected onto the order's `packaging_charge` and `service_charge`
  columns; non-standard charges are added to the total. The snapshot rules are in
  [product invariants](../reference/product-invariants.md#applied-charge-snapshots-stay-with-existing-orders).
- The total is the discounted subtotal plus exclusive tax plus delivery, packaging, service, and
  other charges, rounded to the currency's decimal places. A total whose minor-unit
  value would leave the safe-integer range is rejected instead of being stored lossily.

Order numbers are allocated inside the transaction. Request replay follows the
[order API idempotency contract](../reference/api.md#orders).
The order starts `pending` with its totals snapshotted, and a `dine_in` order with a table marks the
table `occupied`.

## Pricing

[`main/services/order-pricing.ts`](../../main/services/order-pricing.ts) holds the one line pricer
and the one order recompute. No route prices a line or totals an order any other way.

`priceLine` prices a line for `POST /api/orders`, for items added to an open order, for item edits,
and for `POST /api/tax/preview`:

- The unit price is the variant's price when the line names a variant (its `online_price`, when it
  has one, for an order with an `online_platform`), otherwise `products.price`. A quantity edit keeps
  the unit price the line was sold at. An owner price override replaces the unit price.
- Add-ons are resolved by id through `resolveItemAddons`, which takes each price from the catalog and
  refuses an add-on that is unknown, inactive, not linked to the product, out of stock, or outside
  its group's selection rules. Each add-on adds its price times its quantity times the line
  quantity.
- The line's offer and manual discounts are subtracted, and the line subtotal never goes below
  zero.

`priceLine` returns money before tax. Order creation and the preview tax all lines as one document
together with the order's charges; lines added to an open order are taxed one at a time.

`repriceOrder(db, orderId, ctx)` recomputes an existing order inside the caller's `withTxn`: it
applies offers to the lines (see [Offers](#offers)), totals the active lines, applies the order discount (rules in [Discounts](#discounts)), resolves the
charges, writes the order's subtotal, discount, tax, charges, round-off, and total, and re-syncs
unpaid bills through `syncUnpaidBillsForOrder`. Item and order discounts, order edits, and bill
discounts write their bill themselves and skip that sync. Every mutation that changes an order's
money calls it: adding, editing, cancelling, voiding, and restoring items, item and order discounts,
price overrides, customer changes, convert-to-takeaway, order edits, bill discounts, and bill
charge toggles. The caller passes the timestamp the order row records, so a recompute never reads
the clock.

`order_items.discount_amount` is the line's whole discount and is what tax, bills, splits, refunds,
and exports read. Every write composes it with `lineDiscount` as `offer_discount_amount` plus
`manual_discount_amount`. Staff discounts live only in `manual_discount_amount`: the item discount
endpoint and quantity edits rewrite the manual share and keep the offer share, and a price override
keeps the manual share (capped at the new line total) and clears the offer share. Void and refund
adjustment rows negate both shares. `offer_priced_at` records the instant a sold line is priced at:
the instant of the request that added it, or, for the replacement line a quantity edit writes, the
instant of the line it replaces. Adjustment rows leave it empty.

## Offers

Offers are automatic, staff-applied, or coupon-code savings: happy-hour item discounts,
buy-X-get-Y, combos, basket thresholds, charge waivers, and cashback boosts. The pure engine is
[`shared/offers.ts`](../../shared/offers.ts), with time windows in
[`shared/offer-schedule.ts`](../../shared/offer-schedule.ts); the order side is
[`main/services/order-offers.ts`](../../main/services/order-offers.ts), which `repriceOrder` calls
before it totals the order. Offers are off by default (`offers_enabled`). While they are off, no
line gets a new offer: an order with no offers locked in skips the engine and every amount is
computed as before, and an order that holds offers keeps each line's stored allocations. The
request contract is under [offers on orders](../reference/api.md#offers-on-orders).

- **Each line is priced at its own instant.** Order creation and item append stamp every new line's
  `offer_priced_at` with the request's instant, and the engine judges time windows from that column
  in the store's timezone (the regional snapshot). A reprice never reads the clock, so editing an
  order at 18:05 does not move a line rung up at 17:55 out of a happy hour that ended at 18:00.
- **Extra units go on their own line when they would price differently.** While offers are in play,
  a quantity increase stays on the line only if the order has taken no money and the offers timed
  for the product are the same at the line's instant and now; otherwise the extra units become a new
  line priced now. This holds for item edits and order edits, on top of the kitchen rule for lines
  already started. A decrease scales the line's saving down with its quantity.
- **Savings live on lines.** Every saving, including basket offers, is split per line in minor units
  and written to `order_items.offer_discount_amount` and `order_item_offers`, so tax, split checks,
  refunds, cashback, and exports follow the items. `orders.offer_discount_amount` is the order's
  total. `orders.discount_amount` and `bills.discount_amount` stay the manual discount.
- **Orders lock in their offers.** `orders.offers_snapshot_json` keeps the definition revision of
  every offer applied to the order, plus the staff's `manual_offer_ids` and `suppressed_offer_ids`,
  the `coupon_codes` it holds, the chosen `payment_method`, each line's `cashback_boosts`, and the
  `usage` it counted when it was paid.
  A reprice evaluates the snapshot first and then any other active offer, so editing, pausing, or
  archiving an offer changes only orders it has not applied to yet, and turning offers off keeps
  what an order already locked in.
- **Paid lines freeze.** Once any bill of the order has taken money, existing lines keep their
  stored allocations and only lines added afterwards are priced. A paid order edit prices with the
  snapshot's offers only. Staff cannot apply or remove offers or coupon codes on an order that has
  taken money or been split (`409`).
- **What offers skip.** A line with an owner price override gets no offer and keeps its manual
  discount. Online-platform orders get no offer unless the offer opts in. A manual item discount is
  taken first: the offer never takes a line below its manual discount plus any inclusive fixed levy,
  and on a line that keeps its stored allocations they are scaled down to that floor. The item
  discount route sizes the manual discount on the line after its offer.
  The order and bill discounts apply to the subtotal after offers.
- **Charges.** Percentage charges are computed on the subtotal after offers. An offer that waives a
  charge records it in `charges_breakdown` with `waived_by_offer`; free delivery zeroes the manual
  `delivery_charge` and restores it if the waiver stops applying.
- **Staff offers.** A staff preset (`activation: 'manual'`) applies only when chosen, in the cart or
  with `POST /api/orders/:id/offers`. Removing an automatic offer suppresses it for that order. A
  preset with `requires_approval`, and a removal by staff without `orders.offer.remove` while
  `offers_remove_requires_pin` is on, need a manager PIN, which is re-checked inside the write
  transaction.
- **Coupon codes.** A coupon offer (`activation: 'coupon'`) applies only to an order that holds one
  of its codes from `offer_coupons`. A code is checked when it is entered, at the store-local date:
  it must exist and be switched on, its offer must be active, the date must fall within
  `valid_from` to `valid_to`, and a code with `max_uses` must have `uses_count` plus the open orders
  that already hold it below `max_uses`. A code that passes goes into the snapshot's `coupon_codes`
  and is not checked again; one whose offer then does not apply is taken off. A use is counted once,
  in the transaction that marks the order's first bill `paid`, and given back when every bill of
  the order that took money is fully refunded. Counting never takes `uses_count` above `max_uses`:
  a use that would, which only a direct database edit can cause, is left uncounted and audited, and
  the payment goes through.
- **Customer offers.** An offer's `customer` conditions read the order's customer, and a walk-in
  order matches none of them: `customerIds`, any of `tags` (`customers.tags`, ignoring case),
  `birthdayWithinDays` (the line's local date within that many days of `customers.birthday`,
  `MM-DD`), `firstOrder`, and `everyNthVisit`. A visit is an order with a `paid` bill for the
  customer (the bill's customer, else the order's), not counting the order being priced, so a
  first-order offer applies until the customer's first order is paid. Visits are counted only when
  an offer being evaluated has a visit condition. A dine-in order with no customer, placed for a
  reserved table, is priced for the reservation's guest; the quote, the tax preview, and order
  creation resolve that customer with the same helper (`resolveOrderCustomerId` in
  [`main/services/tax.ts`](../../main/services/tax.ts)).
- **Daily caps.** `limits.maxApplicationsPerDay` caps an offer's applications, in the unit of
  `maxApplicationsPerOrder`, across one business day. The applications and the units on the lines
  carrying the offer are added to `offer_daily_usage` under the business date of the payment that
  marks the order's first bill `paid`, and taken back with a full refund under the same rule as
  coupon uses. Applications and units a paid-order edit adds are counted under the business date
  the edit is saved, recorded in the snapshot's `usage.late`, and given back by the same refund.
  When an order is priced, a capped offer can take the day's cap less what paid orders have
  counted, and never fewer than the order already holds. Open orders reserve nothing, so two
  orders open at once can both take the last application. Rows more than seven days older than the
  business date being counted are deleted.
- **Cashback boosts.** A `cashback_boost` offer adds its `extraPercent` to the cashback rate of the
  lines it targets: a line earns at its product's cashback percent, or the global one, plus its
  boosts. When several boosts target a line, `chooseCashback` in the engine picks them under
  `offers_resolution`.
  Boosts are kept per line in the snapshot's `cashback_boosts` and freeze with the line once the
  order takes money; like all cashback, they earn nothing while loyalty is off or without a customer.
- **Payment-method offers.** An offer with `paymentMethods` applies only when the order is priced
  for one of those tenders. The tender is chosen before payment with
  `PUT /api/bills/:id/payment-method`, which stores it as the snapshot's `payment_method` and
  reprices the order, and only while the bill is unpaid, unsplit, and has taken no money. While an
  order holds an applied payment-method offer and a tender, a payment must settle the whole balance
  at once with that tender: another tender in any payment line is `409` with
  `code: 'offer_payment_method_mismatch'`, a part payment is `409` with
  `code: 'offer_payment_partial'`, and nothing is recorded; both refusals name the tender to take
  in `offer_payment_method`. A bill such an offer brings to zero is
  never closed on its own: repricing leaves it unpaid, and settling the zero balance must name that
  tender (any other is `offer_payment_method_mismatch`). A zero-balance settle needs no card
  transaction id, since nothing is charged. Clearing the tender (`method: null`) reprices the order
  without the offer.
  While such an offer is live, the POS payment screen and prepaid checkout show a tender picker
  (`OfferTenderPicker`). On an open bill, picking a tender reprices it at once and leaves only that
  tender's row; a refusal naming another tender switches the picker to it. Prepaid checkout records
  the pick, then sets it on the new order's bill and shows the repriced amount for confirmation
  before payment; cancelling there leaves the order placed and unpaid. With no such offer live, or
  offers off, neither screen shows the picker.
- **Clock guard.** While offers are on, pricing records the latest clock reading in the
  `offers_clock_guard_last_seen` setting. A request whose clock reads more than ten minutes behind
  it, as when a device clock is wound back into a happy hour, trips the guard: offers with a time
  window, a date range, or a birthday condition are held back from pricing and quotes, lines that
  have already frozen keep their savings, `GET /api/offers/active` reports `clock_guard: true` and
  leaves those offers out, and the first order priced during the trip records an
  `offer_clock_guard` audit row with both readings. The guard clears when the clock passes the
  recorded reading again, or when someone with `settings.manage` saves the offer settings, which
  restarts it from the current time.
- **Stats.** `GET /api/offers/stats` reports, per offer, the orders, units, saving, and net sales of
  its line savings on bills paid in a business-date range; the fields are in the
  [API reference](../reference/api.md#offers).
- **Prepaid confirmation.** The cart quotes with `POST /api/offers/quote` to show its offer rows,
  retrying a failed quote after 2 and 5 seconds; a failed quote never blocks checkout. The prepaid
  checkout sends `summary.order_total_before_manual_minor` from its own `POST /api/tax/preview` as
  `expected_total_minor`. Order creation prices the cart again at its own instant and refuses a
  different total with `409 offers_changed` and a fresh quote, so the checkout can confirm the new
  total before the customer pays. A postpaid order is created and returns `offers_changed_lines` for
  the lines whose offers changed since the cart showed them. An order edit sends its previewed total
  the same way and, on `409 offers_changed`, shows the new total and asks to confirm again.
- **Audit.** When the set of offers on an order changes, `order_audit_log` records order-level
  `offer_applied`, `offer_manual_applied`, or `offer_removed` rows with the offer, its revision and
  amount, the actor, and the approving manager when a PIN was used. It also records
  `coupon_applied` and `coupon_removed` with the code, `coupon_cap_exceeded` for a use left
  uncounted, `offer_payment_method_set` with the bill and tender, and `offer_clock_guard`.
- **Bills.** `bills.offer_discount_amount` is the saving of the lines a bill holds: all active lines
  for a whole bill, and each line's saving per unit times its units for a split check. Cancelled and
  voided lines lose their `order_item_offers` rows; refunded lines keep them, and void and refund
  adjustment rows mirror the offer share. Deleting an order deletes its offer rows.

## Discounts

Three surfaces apply discounts, all gated by the discount permission for their scope and by the same
settings:

| Surface    | Endpoint                                       | Notes                                                                                                                                                                                          |
| ---------- | ---------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Order      | `PATCH /api/orders/:id/discount`               | Percentage or flat amount against the item subtotal; split or refunded bills or discounts below collected payments return `409`, and completed or cancelled orders return `400`.               |
| Order item | `PATCH /api/orders/:id/items/:itemId/discount` | One line; split or refunded bills or discounts below collected payments return `409`, and completed or cancelled orders or cancelled, voided, void-adjustment, or refunded items return `400`. |
| Bill       | `POST /api/bills/:id/applyDiscount`            | Recomputes the bill and order; paid bills return `400`, split or refunded bills, completed or cancelled orders, and discounts below collected payments return `409`.                           |

Common rules, enforced in the handlers:

- `discount_mode` selects what is allowed (`percentage` by default; `none` disables discounts, `flat`
  rejects percentage discounts and vice versa).
- `discount_max_percentage` (default 25) and `discount_max_amount` (`0` means no limit) cap the
  value. A discount above the cap is a `400`.
- `discount_requires_approval` requires a manager PIN, and the approving user must itself hold the
  discount permission. When an approver is explicitly supplied (`approver_id`, `manager_id`, or
  `user_id`) on an order, item, or bill discount, PIN verification is restricted to that active user
  without falling back to scanning other managers.
- A percentage discount applies to the fresh item subtotal, and a flat discount is capped at that
  subtotal. Re-applying a discount never compounds on the previous one. When a later item addition,
  edit, discount, price override, cancellation, or restoration, or a customer update changes the
  order subtotal, an existing percentage order discount scales to the new subtotal while a flat
  order discount stays at its fixed amount, capped at the new subtotal.
- Order and bill discounts scale item taxes by the discounted share of the subtotal while keeping
  stored `order_items` taxes un-order-discounted; see
  [Taxation](taxation.md#where-the-amount-came-from).
- Applying a discount to an order that has an unpaid bill re-syncs the bill's totals and balance.
  A zero `discount_value` clears an order discount, and a zero `value` clears a bill discount,
  subject to the bill endpoint's discount-mode checks. The item endpoint requires a positive
  `discount_value`.
- A discount cannot reduce a bill's total below collected payments (`below_collected_funds`,
  `409`). Handlers re-read current order, bill, item, and payment rows inside the database
  transaction lock so that concurrent payments, item edits, or bill splits revalidate against fresh
  state.
- With offers on and `offers_allow_manual_discount` off, all three surfaces refuse a non-zero
  discount on an order or line that carries an offer saving (`409`, `manual_discount_blocked`), and
  the POS hides its manual discount controls there. An item discount on a line with an offer is a
  percentage of, or capped at, the line's total after its offer.
- Applying an order or bill discount records an `order_discount_applied` action in
  `order_audit_log` with the authenticated actor, discount details, and the approving manager ID
  when a manager PIN override was used (the raw PIN is never stored).

## Manual item price overrides

The owner (only) can sell one line at a price other than its menu price, including `0` for a
complimentary item. The permission `orders.item.price_override` is owner-only and not configurable.

- `PATCH /api/orders/:id/items/:itemId/price` takes `price` and a required `reason`. The same
  `price_override: { price, reason }` object is accepted on a line when an order is created or items
  are added, and a request from any other role is a `403`.
- The line's `unit_price` becomes the override, rounded half-up to the currency's decimal places. The
  first menu price stays in `original_unit_price` across repeated overrides, and `price_overridden`,
  `price_override_reason`, `price_overridden_by`, and `price_overridden_at` record the change.
  Receipts and bills read `unit_price`, so they show the selling price.
- The backend recomputes item tax, order totals, and an open bill. An existing item discount stays,
  capped at the new line total.
- Overrides are allowed once a line has been sent to the kitchen, because only the price changes.
  They are refused (`409`) once a bill has payments, a split, or a refund, and (`400`) on completed or
  cancelled orders and cancelled or voided lines.
- In the POS the owner sees a price control on each cart line (also when adding items to an open
  order). The normalized override is part of the line's cart identity, so it never merges into a
  menu-price line, survives holding and resuming, and is quoted by `POST /api/tax/preview` through an
  optional per-item `price_override: { price }`. The placed order re-checks the owner permission, so a
  held cart with an override placed by another role is refused with `403`.
- A quantity edit keeps the override flag and menu price on the replacement line; replacing the line
  with a different product or variant starts at that product's menu price.
- Each override records an `item_price_overridden` action in `order_audit_log`.
- `GET /api/reports/price-exceptions` lists overridden, non-cancelled lines whose override time falls
  in the selected store-timezone date range, or in one cash shift's window when `shift_id` is given.
  The dashboard shows them as the price exceptions card with a shift selector.

## Bills

`POST /api/bills/generate` creates the order's bill, or, when a bill already exists in `unpaid`,
`partial`, or `partially_paid` status, re-syncs its totals, discount, tax, and charges from the
order and recomputes `balance` against `paid_amount`. A `paid`, `partially_refunded`, or `refunded`
bill (including a zero-total `paid` bill) is never rewritten by bill generation or order-to-bill
synchronization (`syncUnpaidBillsForOrder`), except for a zero-total `paid` split sibling during
split-bill reallocation. Bills snapshot subtotal, discount, tax, charges, `total`, `paid_amount`,
`balance`, and `payment_status`; payable rounding may add a `round_off` adjustment for packs that
define one.

Order mutations that change the customer (`PATCH /api/orders/:id/customer`) or convert a dine-in
order to takeaway (`PATCH /api/orders/:id/convert-to-takeaway`) re-sync open bills under the same
rules:

- `PATCH /api/orders/:id/customer` requires an active order (`400` on `completed` or `cancelled`),
  refuses changes once any bill has payments, a split, or a refund (`409`), re-evaluates
  non-terminal item taxes for the new customer against each item's saved `tax_snapshot` category,
  behavior, and pack version when taxes are enabled and the customer's tax context (B2B status or
  state code) changes, recomputes order and open-bill totals, and records `customer_updated` in
  `order_audit_log`.
- `PATCH /api/orders/:id/convert-to-takeaway` requires an active `dine_in` order (`400`), refuses
  split, paid, or refunded bills (`409`), re-resolves charges for `takeaway`, rejects conversions
  whose payable total would fall below already-collected payments (`409` with
  `below_collected_funds`), re-syncs open bills, releases the table to `available`, and records
  `converted_to_takeaway` in `order_audit_log`.

A split order can have multiple bills, each with its own payments and balance. An order completes
only once every bill of the order is settled; the API reference documents split eligibility and
limits.

## Payments

`POST /api/bills/:id/payment` takes one payment line; `POST /api/bills/:id/payments` takes up to 100
lines and applies them in a single transaction. Both require the payment permission and read the
same fields:

- `method`: `cash`, `card`, `wallet`, or an active configured method, resolved by name or explicitly
  as `{ method: 'custom', payment_method_id }`. An inactive or unknown method is a `400`.
- `amount`: a number in major units with no more decimal places than the currency allows. A
  single-line payment may omit it to settle the remaining balance; a multi-line batch requires every
  amount.
- `transaction_id`: an external reference scoped to its payment method. Reusing it on another bill is
  a `409`; repeating it for the same method twice in a new multi-line batch is also a `409`, while
  reusing it across methods in that batch is a `400`. Replaying an identical committed payment
  returns the bill without writing again. When `card_transaction_id_required` is `true` (default
  `false`, toggled under Settings → Payment methods), a built-in `card` line without one is a `400`
  with display code `card_transaction_id_required`; custom methods are unaffected. The POS payment
  and prepaid checkout dialogs then ask for the card terminal's number on the card line.
- `notes` (up to 1024 UTF-16 code units); serialized payment-line JSON is limited to 8192 UTF-16
  code units.
- `customer_id`: if neither the bill nor order has a customer, a non-wallet payment may attach one;
  if either already has an associated customer, a different id is a `400`. Wallet payments require a
  customer already associated with the bill or order, with enough points.
- `override_pin`: the manager override described below.
- `approver_id`: when supplying `override_pin`, the selected manager ID (`manager_id` and `user_id`
  remain compatibility aliases).

Non-cash lines can never exceed the balance (`400`). Cash is applied up to the amount still owed and
the difference is recorded as change, so an over-tendered bill settles and its ledger line carries
`tendered_amount` and `change_amount`. When a bill's remaining balance is zero, any positive payment
tender (cash or non-cash) is rejected (`400` with `payment_exceeds_balance`), while an omitted-amount
single payment line or zero-amount batch payment completes zero-balance settlement. Single and batch
zero-balance settlements bind any newly selected `customer_id` to the bill and award eligible
loyalty cashback once when `bill.total > 0`.

The optional `Idempotency-Key` is actor-scoped: the same key with the same normalized request
returns the committed response, and the same key with a different request is a `409`. Concurrent
in-flight requests sharing the same key and actor await the active attempt. Replay detection runs
before gate checks and manager PIN verification, so replaying a committed payment with a missing,
changed, or invalid `override_pin` succeeds without re-evaluating the PIN or creating duplicate
payments.

Two gates sit between a valid request and the write:

- **Shift gate.** When `require_open_shift` is on, a cash tender (including a custom method that
  resolves to cash) needs an open shift, or the request is a `409`. The check runs after replay
  detection, so a committed payment can be re-read with the same key after its shift closed. A cash
  ledger line records the open `cash_session_id`.
- **Kitchen-delivery gate.** When `require_kitchen_delivered_before_settlement` is on, `kds_enabled`
  is not `false`, and `billing_type` is not `prepaid`, paying while kitchen items are undelivered
  is a `409` with code `KITCHEN_ITEMS_UNDELIVERED` unless a manager PIN is supplied as `override_pin`.
  When an approver is explicitly supplied (`approver_id`, `manager_id`, or `user_id`), PIN
  verification is restricted to that active manager without falling back to scanning other managers.
  When all kitchen items are delivered, `override_pin` verification is bypassed. The override is
  recorded in the order audit log.

A paid bill refuses positive payment (`400` with `bill_already_paid`) and a refunded bill refuses
payment with `409`. A zero-balance payment retry on an already-settled bill returns `200`
idempotently without rejecting. The response carries the updated bill plus the wallet and loyalty
effects; `bill.payment_details` is the
settlement ledger, one entry per line with the applied amount, the requested amount, cash tendered
and change, the `cash_session_id`, and the timestamp.

## Settlement and completion

A bill moves `unpaid` to `partial` to `paid`; refunds move it to `partially_refunded` or `refunded`.
When a payment settles the last unpaid bill of an order, the order becomes `completed` (unless it was
already completed or cancelled) and its dine-in table is released to `available`. A payment never
resurrects a terminal order.

When a discount, an order mutation (`syncUnpaidBillsForOrder`), or a `POST /api/bills/generate`
re-sync reduces the remaining balance of a partially paid bill to exactly zero (where collected funds
equal the updated payable total), auto-settlement to `paid` is gated by kitchen delivery status. When
`require_kitchen_delivered_before_settlement` is enabled, `kds_enabled` is not `false`, and
`billing_type` is not `prepaid`:

- If kitchen items remain undelivered (`pending`, `preparing`, or `ready`), auto-settlement is held:
  the discount applies and reduces the balance to zero, but the bill remains in `partial` status
  (`paid_at` is unset), the order stays active, and the dine-in table remains occupied. Supplying a
  valid manager PIN as `override_pin` (or via an explicit approver) overrides the gate, recording
  `kitchen_delivery_override` in `order_audit_log` and allowing auto-settlement to proceed immediately.
- Once undelivered kitchen items are served (or when settled with an `override_pin`), a zero-balance
  payment retry settles the bill to `paid`.

When all kitchen items are delivered (or kitchen-delivery enforcement does not apply), the bill
automatically settles to `paid` with its `paid_at` timestamp recorded. If all sibling bills are
settled, the order transitions to `completed` and releases its dine-in table to `available`. Loyalty
cashback is credited on collected net funds, and no phantom payment lines are written to
`bill.payment_details`. A zero-balance settlement retry on an already settled bill returns `200`
idempotently without rejecting. Discounts that would reduce the bill total below already-collected
payments are rejected (`409` with diagnostic code `below_collected_funds`). Discounts on orders with
zero collected payments leave the bill `unpaid` until explicitly settled.

Wallet lines debit the customer's loyalty ledger. A paid bill credits cashback when loyalty is
enabled, excluding the share funded by wallet points.

## Order status

`PATCH /api/orders/:id/status` advances the order through preparation, service, and terminal
statuses inside a single transaction. Its allowed transitions, terminal completion and cancellation
safeguards, `override_pin` approval rules, pending-only restock rule, and audit fields are in the
[API reference](../reference/api.md#orders). Kitchen item status is a separate surface
(`/api/order-items`); see [order-item status](../reference/api.md#order-item-status).

## Refunds

`POST /api/refunds` reverses part or all of a paid bill. Cash refunds follow the same shift gate as
cash payments. Refund approval tiers, cutoff, and store-credit requirements are in
[product invariants](../reference/product-invariants.md#refunds-and-staff-approval-pins).

## Failure behaviour

All of the stages above run against the local SQLite database, so the whole lifecycle works offline.
Duplicate submissions are guarded by the `Idempotency-Key` header (orders, payments, refunds),
`transaction_id` uniqueness, and the database's own constraints. Mutations that update order,
held-order, bill, payment, or refund state use `withTxn` for their database writes. Bill
print-status updates run outside this transaction. A failure in a wrapped mutation rolls back its
database writes, so it leaves no partial order, bill, or ledger line behind. A closed business day
does not block new orders or new payments; it blocks cash-drawer
movements, and refunds have their own end-of-business-day cutoff described above.

## Verification

```sh
npm run test:pricing-paths-characterization  # every pricing path's stored money, pinned
npm run test:order-clock                      # order and line timestamps come from the clock seam
npm run test:integration-order-hold-payment   # hold, discount, tax, installments, gates, replay
npm run test:financial-safety-remediation     # payment replay idempotency, PIN decoupling, discount revalidation
npm run test:issue-terminal-state-guards      # terminal bill/order guards, takeaway/customer sync, flat discount caps
npm run test:issue-exact-balance-settlement    # auto-settle bill and complete order on exact-balance discount
npm run test:integration-happy                # order to payment, discount recalculated
npm run test:integration-payments             # payment methods and split lines
npm run test:integration-discount             # discount edge cases
npm run test:integration-tax                  # tax extraction and rounding
npm run test:held-orders                      # held-cart API and store
npm run test:offers-api                       # offers on every order path, lock-in, freeze, approvals
npm run test:offers-extras-api                # coupons, customer offers, daily caps, boosts, tenders, clock guard, stats
npm run test:cash-sessions                    # shift gate
npm run test:refunds                          # refund window and approvals
```
