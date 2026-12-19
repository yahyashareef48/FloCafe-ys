import type { getDatabase } from '../db';
import { MAX_OFFER_LIST_ENTRY_LENGTH, type OfferCustomer } from '../../shared/offers';

type Database = ReturnType<typeof getDatabase>;

const BIRTHDAY_RE = /^(\d{2})-(\d{2})$/;
const MAX_CUSTOMER_TAGS = 50;

/** `MM-DD` with a real month and day; 02-29 is allowed. */
export function isCustomerBirthday(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const match = BIRTHDAY_RE.exec(value);
  if (!match) return false;
  const month = Number(match[1]);
  const day = Number(match[2]);
  return (
    month >= 1 && month <= 12 && day >= 1 && day <= new Date(Date.UTC(2024, month, 0)).getUTCDate()
  );
}

/** The stored `customers.tags` JSON as a list; anything unreadable is no tags. */
export function parseCustomerTags(raw: unknown): string[] {
  if (typeof raw !== 'string' || raw === '') return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((tag): tag is string => typeof tag === 'string' && tag.trim() !== '')
      : [];
  } catch {
    return [];
  }
}

function customerFieldError(message: string): Error {
  return Object.assign(new Error(message), { statusCode: 400 });
}

/** A request's `birthday`: undefined keeps the stored value, null or '' clears it. */
export function readBirthdayInput(raw: unknown): string | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null || raw === '') return null;
  const value = typeof raw === 'string' ? raw.trim() : raw;
  if (!isCustomerBirthday(value)) throw customerFieldError('birthday must be MM-DD');
  return value;
}

/** A request's `tags` as stored JSON: undefined keeps the stored value, null or [] clears it. */
export function readTagsInput(raw: unknown): string | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  if (!Array.isArray(raw) || raw.length > MAX_CUSTOMER_TAGS) {
    throw customerFieldError(`tags must be an array of at most ${MAX_CUSTOMER_TAGS} strings`);
  }
  const tags: string[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    const tag = typeof entry === 'string' ? entry.trim() : '';
    if (!tag || tag.length > MAX_OFFER_LIST_ENTRY_LENGTH) {
      throw customerFieldError(
        `tags must be non-empty strings of at most ${MAX_OFFER_LIST_ENTRY_LENGTH} characters`,
      );
    }
    if (seen.has(tag.toLowerCase())) continue;
    seen.add(tag.toLowerCase());
    tags.push(tag);
  }
  return tags.length > 0 ? JSON.stringify(tags) : null;
}

/**
 * Distinct orders with a paid bill for the customer, leaving out the order being priced. Same
 * attribution as the WhatsApp visit count: the bill's customer, else the order's.
 */
export function paidVisitCount(
  db: Database,
  customerId: string,
  excludeOrderId: number | string | null,
): number {
  const row = db
    .prepare(`
      SELECT COUNT(DISTINCT b.order_id) AS visit_count
      FROM bills b
      WHERE b.payment_status = 'paid'
        AND b.order_id IS NOT ?
        AND (
          b.customer_id = ?
          OR (b.customer_id IS NULL AND b.order_id IN (SELECT id FROM orders WHERE customer_id = ?))
        )
    `)
    .get(excludeOrderId === null ? null : Number(excludeOrderId), customerId, customerId) as
    | { visit_count: number }
    | undefined;
  return Number(row?.visit_count || 0);
}

/** The engine's view of a customer row, or null for a walk-in; visits are read only when an offer counts them. */
export function offerCustomerFor(
  db: Database,
  customerRow: object | null | undefined,
  options: { excludeOrderId: number | string | null; countVisits: boolean },
): OfferCustomer | null {
  const customer = customerRow as { id?: unknown; birthday?: unknown; tags?: unknown } | null;
  if (!customer || customer.id === undefined || customer.id === null) return null;
  const id = String(customer.id);
  return {
    id,
    tags: parseCustomerTags(customer.tags),
    paidVisitCount: options.countVisits ? paidVisitCount(db, id, options.excludeOrderId) : 0,
    birthday: isCustomerBirthday(customer.birthday) ? customer.birthday : null,
  };
}
