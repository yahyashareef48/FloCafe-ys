import {
  parseDbTimestamp,
  recordOrderAudit,
  tenantBusinessDayStartTime,
  type getDatabase,
} from '../db';
import { businessDateForInstant } from '../../shared/business-date';
import { shiftLocalDate } from '../../shared/offer-schedule';
import type { OfferDefinition } from '../../shared/offers';
import { TERMINAL_ITEM_STATUSES } from '../../shared/order-item-status';
import { couponOfferIds } from './offer-coupons';
import {
  offerCurrencyDecimals,
  parseOffersSnapshot,
  storeTimezone,
  writeOffersSnapshot,
  type OffersSnapshot,
  type OfferUsageCounts,
  type OfferUsageRecord,
} from './order-offers';

type Database = ReturnType<typeof getDatabase>;

const DAILY_USAGE_KEEP_DAYS = 7;

export function storeBusinessDate(at: string): string {
  return businessDateForInstant({
    instant: parseDbTimestamp(at),
    timezone: storeTimezone(),
    startTime: tenantBusinessDayStartTime(),
  });
}

/**
 * Applications each capped offer may still claim at `at`: the day's cap less what paid bills
 * counted on that business date, never less than what the order already holds.
 */
export function dailyUsageRemaining(
  db: Database,
  definitions: Iterable<OfferDefinition>,
  at: string,
  held: Record<string, number> = {},
): Record<string, number> | undefined {
  const capped = [...definitions].filter((definition) => definition.limits.maxApplicationsPerDay);
  if (capped.length === 0) return undefined;
  const businessDate = storeBusinessDate(at);
  const counted = db.prepare(
    'SELECT applications FROM offer_daily_usage WHERE offer_id = ? AND business_date = ?',
  );
  const remaining: Record<string, number> = {};
  for (const definition of capped) {
    const row = counted.get(definition.id, businessDate) as { applications: number } | undefined;
    const left = (definition.limits.maxApplicationsPerDay ?? 0) - Number(row?.applications ?? 0);
    remaining[definition.id] = Math.max(0, left, held[definition.id] ?? 0);
  }
  return remaining;
}

/** Item quantity on the order's active lines that carry each offer. */
function offerUnits(db: Database, orderId: number | string): Map<string, number> {
  const terminal = TERMINAL_ITEM_STATUSES.map(() => '?').join(', ');
  const rows = db
    .prepare(`
      SELECT oio.offer_id, SUM(oi.quantity) AS units
      FROM order_item_offers oio JOIN order_items oi ON oi.id = oio.order_item_id
      WHERE oio.order_id = ? AND COALESCE(oi.status, '') NOT IN (${terminal})
      GROUP BY oio.offer_id
    `)
    .all(orderId, ...TERMINAL_ITEM_STATUSES) as { offer_id: string; units: number }[];
  return new Map(rows.map((row) => [row.offer_id, Number(row.units) || 0]));
}

/**
 * Counts an order's coupon uses and daily offer usage once, inside the transaction that marks its
 * first bill paid; later calls (another bill paid, a paid-order edit saved) count only what was
 * added since. A capped code never goes past `max_uses`: open orders reserve their codes, and
 * in the case only a direct database edit could reach, the use is left uncounted and audited
 * instead of refusing a payment that may already be part-collected.
 */
export function countOrderOfferUsage(db: Database, orderId: number | string, at: string): void {
  const row = db
    .prepare('SELECT offers_snapshot_json, user_id FROM orders WHERE id = ?')
    .get(orderId) as { offers_snapshot_json: string | null; user_id: string | null } | undefined;
  if (!row?.offers_snapshot_json) return;
  const snapshot = parseOffersSnapshot(row.offers_snapshot_json, offerCurrencyDecimals());
  if (snapshot.usage) {
    if (!snapshot.usage.released) countLateOfferUsage(db, orderId, snapshot, at);
    return;
  }
  const applied = new Set(Object.keys(snapshot.offers));
  if (applied.size === 0 && snapshot.coupon_codes.length === 0) return;
  const usage: OfferUsageRecord = { business_date: storeBusinessDate(at), coupons: [], offers: {} };
  const countUse = db.prepare(
    'UPDATE offer_coupons SET uses_count = uses_count + 1 WHERE code = ? AND (max_uses IS NULL OR uses_count < max_uses)',
  );
  for (const [code, offerId] of couponOfferIds(db, snapshot.coupon_codes)) {
    if (!applied.has(offerId)) continue;
    if (countUse.run(code).changes > 0) {
      usage.coupons.push(code);
    } else {
      recordOrderAudit(db, {
        orderId,
        actorUserId: row.user_id || 'system',
        action: 'coupon_cap_exceeded',
        details: { code, offer_id: offerId },
      });
    }
  }
  const units = offerUnits(db, orderId);
  const addDaily = addDailyUsage(db);
  for (const offerId of applied) {
    const entry = {
      applications: snapshot.applications[offerId] ?? 0,
      units: units.get(offerId) ?? 0,
    };
    usage.offers[offerId] = entry;
    addDaily.run(offerId, usage.business_date, entry.units, entry.applications);
  }
  db.prepare('DELETE FROM offer_daily_usage WHERE business_date < ?').run(
    shiftLocalDate(usage.business_date, -DAILY_USAGE_KEEP_DAYS),
  );
  writeOffersSnapshot(db, orderId, (current) => {
    current.usage = usage;
  });
}

function addDailyUsage(db: Database) {
  return db.prepare(`
    INSERT INTO offer_daily_usage (offer_id, business_date, units, applications) VALUES (?, ?, ?, ?)
    ON CONFLICT(offer_id, business_date) DO UPDATE SET
      units = units + excluded.units, applications = applications + excluded.applications
  `);
}

/** Counts what a paid-order edit added beyond what the order already counted, on the edit's date. */
function countLateOfferUsage(
  db: Database,
  orderId: number | string,
  snapshot: OffersSnapshot,
  at: string,
): void {
  const usage = snapshot.usage!;
  const counted = new Map<string, { applications: number; units: number }>();
  for (const entry of [usage, ...(usage.late ?? [])]) {
    for (const [offerId, count] of Object.entries(entry.offers)) {
      const total = counted.get(offerId) ?? { applications: 0, units: 0 };
      total.applications += count.applications;
      total.units += count.units;
      counted.set(offerId, total);
    }
  }
  const units = offerUnits(db, orderId);
  const added: OfferUsageCounts = {};
  for (const offerId of Object.keys(snapshot.offers)) {
    const prior = counted.get(offerId) ?? { applications: 0, units: 0 };
    const applications = Math.max(0, (snapshot.applications[offerId] ?? 0) - prior.applications);
    const addedUnits = Math.max(0, (units.get(offerId) ?? 0) - prior.units);
    if (applications > 0 || addedUnits > 0) added[offerId] = { applications, units: addedUnits };
  }
  if (Object.keys(added).length === 0) return;
  const businessDate = storeBusinessDate(at);
  const addDaily = addDailyUsage(db);
  for (const [offerId, count] of Object.entries(added)) {
    addDaily.run(offerId, businessDate, count.units, count.applications);
  }
  writeOffersSnapshot(db, orderId, (current) => {
    if (!current.usage) return;
    const late = (current.usage.late ??= []);
    let entry = late.find((candidate) => candidate.business_date === businessDate);
    if (!entry) {
      entry = { business_date: businessDate, offers: {} };
      late.push(entry);
    }
    for (const [offerId, count] of Object.entries(added)) {
      const total = (entry.offers[offerId] ??= { applications: 0, units: 0 });
      total.applications += count.applications;
      total.units += count.units;
    }
  });
}

/** Gives back what an order counted once every bill that took money is fully refunded. */
export function releaseOrderOfferUsage(db: Database, orderId: number | string): void {
  const unrefunded = db
    .prepare(
      "SELECT 1 FROM bills WHERE order_id = ? AND COALESCE(paid_amount, 0) > 0 AND payment_status != 'refunded' LIMIT 1",
    )
    .get(orderId);
  if (unrefunded) return;
  const row = db.prepare('SELECT offers_snapshot_json FROM orders WHERE id = ?').get(orderId) as
    | { offers_snapshot_json: string | null }
    | undefined;
  const usage = parseOffersSnapshot(row?.offers_snapshot_json, offerCurrencyDecimals()).usage;
  if (!usage || usage.released) return;
  const releaseUse = db.prepare(
    'UPDATE offer_coupons SET uses_count = MAX(0, uses_count - 1) WHERE code = ?',
  );
  for (const code of usage.coupons) releaseUse.run(code);
  const releaseDaily = db.prepare(`
    UPDATE offer_daily_usage SET units = MAX(0, units - ?), applications = MAX(0, applications - ?)
    WHERE offer_id = ? AND business_date = ?
  `);
  for (const counted of [usage, ...(usage.late ?? [])]) {
    for (const [offerId, entry] of Object.entries(counted.offers)) {
      releaseDaily.run(entry.units, entry.applications, offerId, counted.business_date);
    }
  }
  writeOffersSnapshot(db, orderId, (current) => {
    if (current.usage) current.usage.released = true;
  });
}
