import type { Database } from 'better-sqlite3';
import { parseDbTimestamp } from '../db';

export type OfferSalesRow = {
  offer_id: string;
  name: string;
  /** Paid orders the offer saved money on. */
  applications: number;
  /** Units of the discounted lines. */
  units: number;
  discount: number;
  /** Net sales of the discounted lines. */
  net_sales: number;
  /** Discount per store-local hour of payment; present when a timezone is passed. */
  by_hour?: number[];
};

const SPLIT_SHARE = `CASE WHEN b.split_group_id IS NULL OR b.split_group_id = '' THEN 1.0
  ELSE CAST(bi.quantity AS REAL) / NULLIF(oi.quantity, 0) END`;

/**
 * Offer allocations on bills paid in [start, end). Same line filter and split
 * pro-rating as the daily export item query, so the totals reconcile with it.
 */
export function offerSalesBetween(
  db: Database,
  start: string,
  end: string,
  options: { timezone?: string } = {},
): OfferSalesRow[] {
  const lines = db
    .prepare(`
    SELECT
      ooi.offer_id AS offer_id,
      ooi.offer_name AS name,
      o.id AS order_id,
      b.paid_at AS paid_at,
      oi.quantity * (${SPLIT_SHARE}) AS units,
      ooi.amount * (${SPLIT_SHARE}) AS discount,
      oi.subtotal * (${SPLIT_SHARE}) AS net_sales
    FROM bills b
    JOIN orders o ON o.id = b.order_id
    JOIN order_items oi ON oi.order_id = o.id
    JOIN order_item_offers ooi ON ooi.order_item_id = oi.id
    LEFT JOIN bill_items bi ON bi.bill_id = b.id AND bi.order_item_id = oi.id
    WHERE b.paid_at >= ? AND b.paid_at < ?
      AND (oi.status IS NULL OR oi.status NOT IN ('cancelled', 'voided', 'void_adjustment'))
      AND (b.split_group_id IS NULL OR b.split_group_id = '' OR bi.bill_id IS NOT NULL)
    ORDER BY ooi.id
  `)
    .all(start, end) as Array<{
    offer_id: string;
    name: string;
    order_id: number;
    paid_at: string;
    units: number | null;
    discount: number | null;
    net_sales: number | null;
  }>;

  const hourOf = options.timezone ? storeHour(options.timezone) : null;
  const totals = new Map<string, OfferSalesRow & { orders: Set<number> }>();
  for (const line of lines) {
    let total = totals.get(line.offer_id);
    if (!total) {
      total = {
        offer_id: line.offer_id,
        name: line.name,
        applications: 0,
        units: 0,
        discount: 0,
        net_sales: 0,
        ...(hourOf ? { by_hour: new Array<number>(24).fill(0) } : {}),
        orders: new Set<number>(),
      };
      totals.set(line.offer_id, total);
    }
    // Lines come oldest first, so a renamed offer reports under its latest name.
    total.name = line.name;
    total.orders.add(line.order_id);
    total.units += Number(line.units || 0);
    total.discount += Number(line.discount || 0);
    total.net_sales += Number(line.net_sales || 0);
    if (hourOf && total.by_hour) {
      const hour = hourOf(line.paid_at);
      if (hour !== null) total.by_hour[hour] += Number(line.discount || 0);
    }
  }
  return [...totals.values()]
    .map(({ orders, ...row }) => ({ ...row, applications: orders.size }))
    .sort((a, b) => b.discount - a.discount || a.name.localeCompare(b.name));
}

function storeHour(timezone: string): (stored: string) => number | null {
  const format = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    hour: '2-digit',
    hourCycle: 'h23',
  });
  return (stored) => {
    const instant = parseDbTimestamp(stored);
    if (Number.isNaN(instant.getTime())) return null;
    const hour = Number(format.format(instant));
    return Number.isInteger(hour) && hour >= 0 && hour < 24 ? hour : null;
  };
}
