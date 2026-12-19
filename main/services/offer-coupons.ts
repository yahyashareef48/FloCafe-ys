import { randomInt, randomUUID } from 'crypto';
import type { getDatabase } from '../db';
import { isLocalDate } from '../../shared/offer-schedule';

type Database = ReturnType<typeof getDatabase>;

export const COUPON_CODE_RE = /^[A-Za-z0-9_-]{1,32}$/;
const COUPON_PREFIX_RE = /^[A-Za-z0-9_-]{0,16}$/;
const MAX_COUPON_BATCH = 1000;
const MAX_COUPON_USES = 1_000_000_000;
const BATCH_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const BATCH_CODE_LENGTH = 8;

export type CouponRejection = 'unknown' | 'inactive' | 'expired' | 'used_up' | 'conditions_not_met';

export interface RejectedCoupon {
  code: string;
  reason: CouponRejection;
}

export interface CouponRow {
  code: string;
  offer_id: string;
  max_uses: number | null;
  uses_count: number;
  valid_from: string | null;
  valid_to: string | null;
  is_active: number;
  batch_id: string | null;
  created_at: string;
}

const COUPON_COLUMNS =
  'code, offer_id, max_uses, uses_count, valid_from, valid_to, is_active, batch_id, created_at';

export function toCouponPayload(row: CouponRow) {
  return {
    code: row.code,
    max_uses: row.max_uses,
    uses_count: row.uses_count,
    valid_from: row.valid_from,
    valid_to: row.valid_to,
    is_active: row.is_active === 1,
    batch_id: row.batch_id,
    created_at: row.created_at,
  };
}

/** The stored form of a code (upper case), or null when it is not a valid code. */
export function normalizeCouponCode(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const code = raw.trim().toUpperCase();
  return COUPON_CODE_RE.test(code) ? code : null;
}

export function readCoupon(db: Database, code: string): CouponRow | undefined {
  return db
    .prepare(`SELECT ${COUPON_COLUMNS} FROM offer_coupons WHERE code = ? COLLATE NOCASE`)
    .get(code) as CouponRow | undefined;
}

export function listCoupons(db: Database, offerId: string): CouponRow[] {
  return db
    .prepare(
      `SELECT ${COUPON_COLUMNS} FROM offer_coupons WHERE offer_id = ? ORDER BY created_at DESC, id DESC`,
    )
    .all(offerId) as CouponRow[];
}

/** Open orders other than `excludeOrderId` that hold the code and have not counted it yet. */
function reservedUses(db: Database, code: string, excludeOrderId: number | string | null): number {
  const row = db
    .prepare(`
      SELECT COUNT(*) AS n FROM (
        SELECT CASE WHEN json_valid(offers_snapshot_json) THEN offers_snapshot_json ELSE '{}' END AS snapshot
        FROM orders
        WHERE offers_snapshot_json LIKE '%coupon_codes%' AND status NOT IN ('completed', 'cancelled') AND id != ?
      ) o
      JOIN json_each(o.snapshot, '$.coupon_codes') j
      WHERE json_extract(o.snapshot, '$.usage') IS NULL AND j.value = ? COLLATE NOCASE
    `)
    .get(excludeOrderId ?? -1, code) as { n: number };
  return Number(row.n) || 0;
}

/**
 * Whether a code can be added to a cart or order on `localDate`. Open orders holding the code
 * count against `max_uses`, so a capped code cannot be spent twice before either order is paid.
 */
export function checkCoupon(
  db: Database,
  rawCode: string,
  localDate: string,
  excludeOrderId: number | string | null = null,
): { ok: true; coupon: CouponRow } | { ok: false; reason: CouponRejection } {
  const code = normalizeCouponCode(rawCode);
  const coupon = code ? readCoupon(db, code) : undefined;
  if (!coupon) return { ok: false, reason: 'unknown' };
  const offer = db
    .prepare('SELECT status, activation FROM offers WHERE id = ?')
    .get(coupon.offer_id) as { status: string; activation: string } | undefined;
  if (coupon.is_active !== 1 || offer?.status !== 'active' || offer.activation !== 'coupon') {
    return { ok: false, reason: 'inactive' };
  }
  if (coupon.valid_from && localDate < coupon.valid_from) return { ok: false, reason: 'inactive' };
  if (coupon.valid_to && localDate > coupon.valid_to) return { ok: false, reason: 'expired' };
  if (
    coupon.max_uses !== null &&
    coupon.uses_count + reservedUses(db, coupon.code, excludeOrderId) >= coupon.max_uses
  ) {
    return { ok: false, reason: 'used_up' };
  }
  return { ok: true, coupon };
}

/** Checks each code once; `accepted` maps the stored code to its offer id. */
export function checkCouponCodes(
  db: Database,
  codes: readonly string[],
  localDate: string,
  excludeOrderId: number | string | null = null,
): { accepted: Map<string, string>; rejected: RejectedCoupon[] } {
  const accepted = new Map<string, string>();
  const rejected: RejectedCoupon[] = [];
  for (const raw of codes) {
    const code = normalizeCouponCode(raw) ?? String(raw).trim();
    if (accepted.has(code) || rejected.some((entry) => entry.code === code)) continue;
    const result = checkCoupon(db, code, localDate, excludeOrderId);
    if (result.ok) accepted.set(result.coupon.code, result.coupon.offer_id);
    else rejected.push({ code, reason: result.reason });
  }
  return { accepted, rejected };
}

/** Offer ids unlocked by codes an order already holds; held codes are never re-validated. */
export function couponOfferIds(db: Database, codes: readonly string[]): Map<string, string> {
  const byCode = new Map<string, string>();
  for (const code of codes) {
    const coupon = readCoupon(db, code);
    if (coupon) byCode.set(coupon.code, coupon.offer_id);
  }
  return byCode;
}

function couponInputError(message: string): Error {
  return Object.assign(new Error(message), { statusCode: 400, code: 'invalid_coupon' });
}

function readMaxUses(raw: unknown, fallback: number | null): number | null {
  if (raw === undefined) return fallback;
  if (raw === null) return null;
  if (!Number.isSafeInteger(raw) || (raw as number) < 1 || (raw as number) > MAX_COUPON_USES) {
    throw couponInputError('max_uses must be a positive whole number or null');
  }
  return raw as number;
}

function readValidity(record: Record<string, unknown>): {
  validFrom: string | null;
  validTo: string | null;
} {
  const read = (field: 'valid_from' | 'valid_to') => {
    const value = record[field];
    if (value === undefined || value === null || value === '') return null;
    if (!isLocalDate(value)) throw couponInputError(`${field} must be a YYYY-MM-DD date`);
    return value;
  };
  const validFrom = read('valid_from');
  const validTo = read('valid_to');
  if (validFrom && validTo && validFrom > validTo) {
    throw couponInputError('valid_from must not be after valid_to');
  }
  return { validFrom, validTo };
}

function batchCode(prefix: string): string {
  let code = prefix;
  for (let i = 0; i < BATCH_CODE_LENGTH; i++) {
    code += BATCH_CODE_ALPHABET[randomInt(BATCH_CODE_ALPHABET.length)];
  }
  return code;
}

/**
 * Adds one code (`{ code, max_uses?, valid_from?, valid_to? }`) or a batch of single-use codes
 * (`{ batch: { count, prefix?, max_uses?, valid_from?, valid_to? } }`) to an offer. Returns only the
 * codes it created.
 */
export function createCoupons(
  db: Database,
  offerId: string,
  body: unknown,
  createdAt: string,
): CouponRow[] {
  const record = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  const insert = db.prepare(`
    INSERT OR IGNORE INTO offer_coupons (code, offer_id, max_uses, uses_count, valid_from, valid_to, is_active, batch_id, created_at)
    VALUES (?, ?, ?, 0, ?, ?, 1, ?, ?)
  `);
  if (record.batch !== undefined) {
    const batch = (record.batch && typeof record.batch === 'object' ? record.batch : {}) as Record<
      string,
      unknown
    >;
    const count = batch.count;
    if (
      !Number.isSafeInteger(count) ||
      (count as number) < 1 ||
      (count as number) > MAX_COUPON_BATCH
    ) {
      throw couponInputError(`batch.count must be a whole number from 1 to ${MAX_COUPON_BATCH}`);
    }
    const prefixInput = batch.prefix === undefined || batch.prefix === null ? '' : batch.prefix;
    if (typeof prefixInput !== 'string' || !COUPON_PREFIX_RE.test(prefixInput.trim())) {
      throw couponInputError('batch.prefix must be up to 16 letters, digits, - or _');
    }
    const prefix = prefixInput.trim().toUpperCase();
    const maxUses = readMaxUses(batch.max_uses, 1);
    const { validFrom, validTo } = readValidity(batch);
    const batchId = randomUUID();
    const created: string[] = [];
    for (let attempt = 0; created.length < (count as number); attempt++) {
      if (attempt >= (count as number) * 20) {
        throw Object.assign(new Error('Could not generate enough unique codes'), {
          statusCode: 409,
          code: 'coupon_exists',
        });
      }
      const code = batchCode(prefix);
      if (insert.run(code, offerId, maxUses, validFrom, validTo, batchId, createdAt).changes > 0) {
        created.push(code);
      }
    }
    return created.map((code) => readCoupon(db, code) as CouponRow);
  }
  const code = normalizeCouponCode(record.code);
  if (!code) throw couponInputError('code must be 1 to 32 letters, digits, - or _');
  const maxUses = readMaxUses(record.max_uses, null);
  const { validFrom, validTo } = readValidity(record);
  if (insert.run(code, offerId, maxUses, validFrom, validTo, null, createdAt).changes === 0) {
    throw Object.assign(new Error('That code already exists'), {
      statusCode: 409,
      code: 'coupon_exists',
    });
  }
  return [readCoupon(db, code) as CouponRow];
}
