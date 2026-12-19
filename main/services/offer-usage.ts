import {
  parseDbTimestamp,
  recordOrderAudit,
  tenantBusinessDayStartTime,
  type getDatabase,
} from '../db';
import { businessDateForInstant } from '../../shared/business-date';
import { couponOfferIds } from './offer-coupons';
import {
  offerCurrencyDecimals,
  parseOffersSnapshot,
  storeTimezone,
  writeOffersSnapshot,
  type OfferUsageRecord,
} from './order-offers';

type Database = ReturnType<typeof getDatabase>;

export function storeBusinessDate(at: string): string {
  return businessDateForInstant({
    instant: parseDbTimestamp(at),
    timezone: storeTimezone(),
    startTime: tenantBusinessDayStartTime(),
  });
}

/**
 * Counts an order's coupon uses once, inside the transaction that marks its first bill paid. A
 * capped code never goes past `max_uses`: open orders reserve their codes, and in the case only a
 * direct database edit could reach, the use is left uncounted and audited instead of refusing a
 * payment that may already be part-collected.
 */
export function countOrderOfferUsage(db: Database, orderId: number | string, at: string): void {
  const row = db
    .prepare('SELECT offers_snapshot_json, user_id FROM orders WHERE id = ?')
    .get(orderId) as { offers_snapshot_json: string | null; user_id: string | null } | undefined;
  if (!row?.offers_snapshot_json) return;
  const snapshot = parseOffersSnapshot(row.offers_snapshot_json, offerCurrencyDecimals());
  if (snapshot.usage) return;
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
  writeOffersSnapshot(db, orderId, (current) => {
    current.usage = usage;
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
  writeOffersSnapshot(db, orderId, (current) => {
    if (current.usage) current.usage.released = true;
  });
}
