import {
  dayBoundsInTimezone,
  parseDbTimestamp,
  tenantBusinessDayStartTime,
  type getDatabase,
} from '../db';
import {
  daysBetweenLocalDates,
  isLocalDate,
  localInstantInTimezone,
} from '../../shared/offer-schedule';
import { offerCurrencyDecimals, storeTimezone } from './order-offers';

type Database = ReturnType<typeof getDatabase>;

const MAX_STATS_DAYS = 366;

export interface OfferStatsRow {
  offer_id: string;
  name: string;
  applications: number;
  units: number;
  discount: number;
  net_sales: number;
  by_hour: number[];
}

function statsInputError(message: string): Error {
  return Object.assign(new Error(message), { statusCode: 400, code: 'invalid_range' });
}

/**
 * Offer performance for the business dates `from`..`to`, from `order_item_offers` on bills paid
 * in that window, with the daily export's item filters: cancelled, voided and adjustment lines are
 * left out, refunded originals stay, and a split check counts its share of each line.
 * `applications` counts orders; `by_hour` is the saving by store-local hour the line was priced.
 */
export function offerStats(db: Database, from: unknown, to: unknown): OfferStatsRow[] {
  if (!isLocalDate(from) || !isLocalDate(to)) {
    throw statsInputError('from and to must be YYYY-MM-DD dates');
  }
  if (from > to) throw statsInputError('from must not be after to');
  if (daysBetweenLocalDates(from, to) >= MAX_STATS_DAYS) {
    throw statsInputError(`The range is limited to ${MAX_STATS_DAYS} days`);
  }
  const timezone = storeTimezone();
  const dayStart = tenantBusinessDayStartTime(db);
  const [start] = dayBoundsInTimezone(from, timezone, dayStart);
  const [, end] = dayBoundsInTimezone(to, timezone, dayStart);
  const factor = Math.pow(10, offerCurrencyDecimals());
  const rows = db
    .prepare(`
      SELECT oio.offer_id, oio.offer_name, o.name AS current_name, oio.order_id, oio.amount,
        oi.quantity, oi.subtotal, oi.tax_type, oi.tax_amount, oi.offer_priced_at, b.paid_at,
        CASE WHEN b.split_group_id IS NULL OR b.split_group_id = '' THEN 1.0
             ELSE CAST(bi.quantity AS REAL) / NULLIF(oi.quantity, 0) END AS share
      FROM order_item_offers oio
      JOIN order_items oi ON oi.id = oio.order_item_id
      JOIN bills b ON b.order_id = oio.order_id
      LEFT JOIN bill_items bi ON bi.bill_id = b.id AND bi.order_item_id = oi.id
      LEFT JOIN offers o ON o.id = oio.offer_id
      WHERE b.paid_at >= ? AND b.paid_at < ?
        AND (oi.status IS NULL OR oi.status NOT IN ('cancelled', 'voided', 'void_adjustment'))
        AND (b.split_group_id IS NULL OR b.split_group_id = '' OR bi.bill_id IS NOT NULL)
      ORDER BY oio.id
    `)
    .all(start, end) as {
    offer_id: string;
    offer_name: string;
    current_name: string | null;
    order_id: number;
    amount: number;
    quantity: number;
    subtotal: number;
    tax_type: string | null;
    tax_amount: number | null;
    offer_priced_at: string | null;
    paid_at: string;
    share: number | null;
  }[];

  const byOffer = new Map<
    string,
    {
      name: string;
      orders: Set<number>;
      units: number;
      discountMinor: number;
      netMinor: number;
      byHourMinor: number[];
    }
  >();
  for (const row of rows) {
    const share = Number(row.share) || 0;
    if (share <= 0) continue;
    const entry = byOffer.get(row.offer_id) ?? {
      name: row.current_name ?? row.offer_name,
      orders: new Set<number>(),
      units: 0,
      discountMinor: 0,
      netMinor: 0,
      byHourMinor: Array.from({ length: 24 }, () => 0),
    };
    const inclusiveTax = row.tax_type === 'inclusive' ? Number(row.tax_amount || 0) : 0;
    const discountMinor = Math.round(Number(row.amount) * share * factor);
    entry.orders.add(row.order_id);
    entry.units += Number(row.quantity) * share;
    entry.discountMinor += discountMinor;
    entry.netMinor += Math.round((Number(row.subtotal) - inclusiveTax) * share * factor);
    const pricedAt = parseDbTimestamp(row.offer_priced_at ?? row.paid_at);
    if (Number.isFinite(pricedAt.getTime())) {
      const hour = Math.floor(localInstantInTimezone(pricedAt, timezone).minuteOfDay / 60);
      entry.byHourMinor[hour] += discountMinor;
    }
    byOffer.set(row.offer_id, entry);
  }
  return [...byOffer.entries()]
    .map(([offerId, entry]) => ({
      offer_id: offerId,
      name: entry.name,
      applications: entry.orders.size,
      units: Math.round(entry.units * 1000) / 1000,
      discount: entry.discountMinor / factor,
      net_sales: entry.netMinor / factor,
      by_hour: entry.byHourMinor.map((minor) => minor / factor),
    }))
    .sort((a, b) => b.discount - a.discount || a.name.localeCompare(b.name));
}
