import { Router, Request, Response } from 'express';
import expressRateLimit, { ipKeyGenerator } from 'express-rate-limit';
import { randomUUID } from 'crypto';
import { getDatabase, now, withTxn } from '../db';
import { requireAnyPermission, requirePermission } from '../services/authorization';
import { currentTime } from '../services/clock';
import {
  loadActiveOfferDefinitions,
  offerCurrencyDecimals,
  readOffersSettings,
  storeTimezone,
  type StoredOfferRow,
} from '../services/order-offers';
import {
  MAX_OFFER_NAME_LENGTH,
  OfferValidationError,
  isScheduleActiveAt,
  localInstantInTimezone,
  normalizeOfferDefinition,
  parseStoredOfferDefinition,
  type OfferDefinition,
  type OfferLocalInstant,
} from '../../shared/offers';
import { shiftLocalDate } from '../../shared/offer-schedule';
import { quoteOffersCart } from '../services/tax';
import {
  createCoupons,
  listCoupons,
  normalizeCouponCode,
  readCoupon,
  toCouponPayload,
  type CouponRow,
} from '../services/offer-coupons';
import { toCsvRow } from '../lib/csv';
import { isTimeScopedOffer, observeOfferClock } from '../services/offer-clock-guard';
import { offerStats } from '../services/offer-stats';

const router = Router();
// The waiter app and the main till both call from localhost, so each signed-in user gets a bucket.
const offerReadRateLimit = expressRateLimit({
  windowMs: 60 * 1000,
  limit: 240,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => {
    const userId = (req as Request & { user?: { userId?: string } }).user?.userId;
    return userId ? `user:${userId}` : ipKeyGenerator(req.ip ?? '');
  },
});
const offerWriteRateLimit = expressRateLimit({
  windowMs: 60 * 1000,
  limit: 60,
  standardHeaders: true,
  legacyHeaders: false,
});

type OfferState = 'live' | 'scheduled' | 'paused' | 'ended' | 'archived';

function httpError(statusCode: number, message: string, extra: Record<string, unknown> = {}) {
  return Object.assign(new Error(message), { statusCode, ...extra });
}

function sendError(res: Response, error: unknown): void {
  if (error instanceof OfferValidationError) {
    res.status(400).json({ error: error.message, code: 'invalid_offer', field: error.field });
    return;
  }
  const failure = (error ?? {}) as {
    statusCode?: unknown;
    message?: string;
    code?: string;
    offer?: unknown;
  };
  const statusCode = typeof failure.statusCode === 'number' ? failure.statusCode : 500;
  if (statusCode >= 500) console.error('[Offers] Internal error:', error);
  const body: Record<string, unknown> = {
    error: statusCode >= 500 ? 'Internal server error' : failure.message,
  };
  if (failure.code) body.code = failure.code;
  if (failure.offer) body.offer = failure.offer;
  res.status(statusCode).json(body);
}

function storedDefinition(row: StoredOfferRow, decimals: number): OfferDefinition {
  const parsed = parseStoredOfferDefinition(row.definition_json, decimals);
  if (parsed) return parsed;
  // A row the current validator rejects is still shown, so the owner can archive or fix it.
  return JSON.parse(row.definition_json) as OfferDefinition;
}

function offerState(
  row: StoredOfferRow,
  definition: OfferDefinition,
  today: string,
  liveNow: boolean,
): OfferState {
  if (row.status === 'archived') return 'archived';
  if (row.status === 'paused') return 'paused';
  if (liveNow) return 'live';
  const { dateTo } = definition.schedule ?? {};
  if (dateTo && today > dateTo) return 'ended';
  // Before its start date, or outside its time windows and weekdays today.
  return 'scheduled';
}

function toOfferRow(row: StoredOfferRow, decimals: number, at: OfferLocalInstant) {
  const definition = storedDefinition(row, decimals);
  let liveNow = false;
  if (row.status === 'active') {
    try {
      liveNow = isScheduleActiveAt(definition.schedule, at);
    } catch {
      liveNow = false;
    }
  }
  return {
    id: row.id,
    name: row.name,
    kind: row.kind,
    status: row.status,
    activation: row.activation,
    priority: row.priority,
    combinable: row.combinable === 1,
    starts_on: row.starts_on,
    ends_on: row.ends_on,
    revision: row.revision,
    definition,
    created_by: row.created_by,
    created_at: row.created_at,
    updated_at: row.updated_at,
    live_now: liveNow,
    state: offerState(row, definition, at.localDate, liveNow),
  };
}

function storeNow(): OfferLocalInstant {
  return localInstantInTimezone(currentTime(), storeTimezone());
}

function readOffer(db: ReturnType<typeof getDatabase>, id: string): StoredOfferRow | undefined {
  return db.prepare('SELECT * FROM offers WHERE id = ?').get(id) as StoredOfferRow | undefined;
}

function requireOffer(db: ReturnType<typeof getDatabase>, id: string): StoredOfferRow {
  const row = readOffer(db, id);
  if (!row) throw httpError(404, 'Offer not found', { code: 'offer_not_found' });
  return row;
}

function requireEditable(row: StoredOfferRow): void {
  if (row.status === 'archived') {
    throw httpError(409, 'Archived offers are read-only', { code: 'offer_archived' });
  }
}

/** The server owns `id` and `revision`; everything else comes from the client and is validated. */
function normalizeForStorage(
  raw: unknown,
  id: string,
  revision: number,
  decimals: number,
): OfferDefinition {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new OfferValidationError('definition', 'must be an object');
  }
  return normalizeOfferDefinition({ ...(raw as Record<string, unknown>), id, revision }, decimals);
}

function insertOffer(
  db: ReturnType<typeof getDatabase>,
  definition: OfferDefinition,
  status: StoredOfferRow['status'],
  actorUserId: string,
): void {
  const at = now();
  const json = JSON.stringify(definition);
  db.prepare(`
    INSERT INTO offers (id, name, kind, status, activation, priority, combinable, starts_on, ends_on,
      revision, definition_json, created_by, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    definition.id,
    definition.name,
    definition.kind,
    status,
    definition.activation,
    definition.priority,
    definition.combinable ? 1 : 0,
    definition.schedule.dateFrom ?? null,
    definition.schedule.dateTo ?? null,
    definition.revision,
    json,
    actorUserId,
    at,
    at,
  );
  db.prepare(
    'INSERT INTO offer_revisions (offer_id, revision, definition_json, changed_by, changed_at) VALUES (?, ?, ?, ?, ?)',
  ).run(definition.id, definition.revision, json, actorUserId, at);
}

function actorOf(req: Request): string {
  return String((req as Request & { user?: { userId?: string } }).user?.userId || '');
}

router.get(
  '/',
  offerReadRateLimit,
  requirePermission('offers.view'),
  (_req: Request, res: Response) => {
    try {
      const db = getDatabase();
      const decimals = offerCurrencyDecimals();
      const at = storeNow();
      const rows = db
        .prepare('SELECT * FROM offers ORDER BY created_at DESC, id')
        .all() as StoredOfferRow[];
      res.json({ offers: rows.map((row) => toOfferRow(row, decimals, at)) });
    } catch (error) {
      sendError(res, error);
    }
  },
);

router.get(
  '/active',
  offerReadRateLimit,
  requireAnyPermission('offers.view', 'pos.use', 'orders.create'),
  (_req: Request, res: Response) => {
    try {
      const settings = readOffersSettings();
      const timezone = storeTimezone();
      const instant = currentTime();
      const today = localInstantInTimezone(instant, timezone).localDate;
      // A window that started yesterday can still be running after midnight.
      const yesterday = shiftLocalDate(today, -1);
      const db = getDatabase();
      const clockGuard = settings.offers_enabled && observeOfferClock(db, now()).tripped;
      const definitions = settings.offers_enabled
        ? loadActiveOfferDefinitions(db, offerCurrencyDecimals()).filter(
            (definition) =>
              (!definition.schedule.dateFrom || definition.schedule.dateFrom <= today) &&
              (!definition.schedule.dateTo || definition.schedule.dateTo >= yesterday) &&
              !(clockGuard && isTimeScopedOffer(definition)),
          )
        : [];
      res.json({
        enabled: settings.offers_enabled,
        clock_guard: clockGuard,
        server_now: instant.toISOString(),
        timezone,
        resolution: settings.offers_resolution,
        remove_requires_pin: settings.offers_remove_requires_pin,
        allow_manual_discount: settings.offers_allow_manual_discount,
        definitions,
      });
    } catch (error) {
      sendError(res, error);
    }
  },
);

router.post(
  '/quote',
  offerReadRateLimit,
  requireAnyPermission('pos.use', 'orders.create'),
  (req: Request, res: Response) => {
    try {
      res.json(quoteOffersCart(req.body).response);
    } catch (error) {
      sendError(res, error);
    }
  },
);

router.get(
  '/stats',
  offerReadRateLimit,
  requirePermission('reports.view'),
  (req: Request, res: Response) => {
    try {
      res.json({ offers: offerStats(getDatabase(), req.query.from, req.query.to) });
    } catch (error) {
      sendError(res, error);
    }
  },
);

router.get(
  '/:id',
  offerReadRateLimit,
  requirePermission('offers.view'),
  (req: Request, res: Response) => {
    try {
      const db = getDatabase();
      const row = requireOffer(db, String(req.params.id));
      const revisions = db
        .prepare(
          'SELECT revision, changed_by, changed_at FROM offer_revisions WHERE offer_id = ? ORDER BY revision DESC',
        )
        .all(row.id);
      res.json({ offer: toOfferRow(row, offerCurrencyDecimals(), storeNow()), revisions });
    } catch (error) {
      sendError(res, error);
    }
  },
);

router.post(
  '/',
  offerWriteRateLimit,
  requirePermission('offers.manage'),
  (req: Request, res: Response) => {
    try {
      const db = getDatabase();
      const decimals = offerCurrencyDecimals();
      const definition = normalizeForStorage(req.body?.definition, randomUUID(), 1, decimals);
      const row = withTxn(() => {
        insertOffer(db, definition, 'active', actorOf(req));
        return requireOffer(db, definition.id);
      });
      res.status(201).json({ offer: toOfferRow(row, decimals, storeNow()) });
    } catch (error) {
      sendError(res, error);
    }
  },
);

router.put(
  '/:id',
  offerWriteRateLimit,
  requirePermission('offers.manage'),
  (req: Request, res: Response) => {
    try {
      const db = getDatabase();
      const decimals = offerCurrencyDecimals();
      const expected = req.body?.expected_revision;
      if (!Number.isSafeInteger(expected) || expected < 1) {
        throw httpError(400, 'expected_revision must be a positive whole number', {
          code: 'invalid_offer',
        });
      }
      const row = withTxn(() => {
        const current = requireOffer(db, String(req.params.id));
        requireEditable(current);
        if (current.revision !== expected) {
          throw httpError(409, 'The offer was changed by someone else', {
            code: 'revision_conflict',
            offer: toOfferRow(current, decimals, storeNow()),
          });
        }
        const definition = normalizeForStorage(
          req.body?.definition,
          current.id,
          current.revision + 1,
          decimals,
        );
        const at = now();
        const json = JSON.stringify(definition);
        db.prepare(`
          UPDATE offers SET name = ?, kind = ?, activation = ?, priority = ?, combinable = ?, starts_on = ?,
            ends_on = ?, revision = ?, definition_json = ?, updated_at = ?
          WHERE id = ?
        `).run(
          definition.name,
          definition.kind,
          definition.activation,
          definition.priority,
          definition.combinable ? 1 : 0,
          definition.schedule.dateFrom ?? null,
          definition.schedule.dateTo ?? null,
          definition.revision,
          json,
          at,
          current.id,
        );
        db.prepare(
          'INSERT INTO offer_revisions (offer_id, revision, definition_json, changed_by, changed_at) VALUES (?, ?, ?, ?, ?)',
        ).run(current.id, definition.revision, json, actorOf(req), at);
        return requireOffer(db, current.id);
      });
      res.json({ offer: toOfferRow(row, decimals, storeNow()) });
    } catch (error) {
      sendError(res, error);
    }
  },
);

function requireCouponOffer(db: ReturnType<typeof getDatabase>, id: string): StoredOfferRow {
  const row = requireOffer(db, id);
  requireEditable(row);
  if (row.activation !== 'coupon') {
    throw httpError(409, 'Only coupon offers take codes', { code: 'offer_not_coupon' });
  }
  return row;
}

router.get(
  '/:id/coupons.csv',
  offerReadRateLimit,
  requirePermission('offers.manage'),
  (req: Request, res: Response) => {
    try {
      const db = getDatabase();
      const row = requireOffer(db, String(req.params.id));
      const lines = [
        toCsvRow([
          'code',
          'max_uses',
          'uses_count',
          'valid_from',
          'valid_to',
          'is_active',
          'batch_id',
          'created_at',
        ]),
        ...listCoupons(db, row.id).map((coupon) =>
          toCsvRow([
            coupon.code,
            coupon.max_uses,
            coupon.uses_count,
            coupon.valid_from,
            coupon.valid_to,
            coupon.is_active,
            coupon.batch_id,
            coupon.created_at,
          ]),
        ),
      ];
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="offer-codes-${row.id}.csv"`);
      res.send(`${lines.join('\r\n')}\r\n`);
    } catch (error) {
      sendError(res, error);
    }
  },
);

router.get(
  '/:id/coupons',
  offerReadRateLimit,
  requirePermission('offers.manage'),
  (req: Request, res: Response) => {
    try {
      const db = getDatabase();
      const row = requireOffer(db, String(req.params.id));
      res.json({ coupons: listCoupons(db, row.id).map(toCouponPayload) });
    } catch (error) {
      sendError(res, error);
    }
  },
);

router.post(
  '/:id/coupons',
  offerWriteRateLimit,
  requirePermission('offers.manage'),
  (req: Request, res: Response) => {
    try {
      const db = getDatabase();
      const coupons = withTxn(() => {
        const row = requireCouponOffer(db, String(req.params.id));
        return createCoupons(db, row.id, req.body, now());
      });
      res.status(201).json({ coupons: coupons.map(toCouponPayload) });
    } catch (error) {
      sendError(res, error);
    }
  },
);

router.patch(
  '/coupons/:code',
  offerWriteRateLimit,
  requirePermission('offers.manage'),
  (req: Request, res: Response) => {
    try {
      const db = getDatabase();
      const isActive = req.body?.is_active;
      if (typeof isActive !== 'boolean') {
        throw httpError(400, 'is_active must be true or false', { code: 'invalid_coupon' });
      }
      const coupon = withTxn(() => {
        const code = normalizeCouponCode(String(req.params.code));
        const current = code ? readCoupon(db, code) : undefined;
        if (!current) throw httpError(404, 'Code not found', { code: 'coupon_not_found' });
        db.prepare('UPDATE offer_coupons SET is_active = ? WHERE code = ?').run(
          isActive ? 1 : 0,
          current.code,
        );
        return readCoupon(db, current.code) as CouponRow;
      });
      res.json({ coupon: toCouponPayload(coupon) });
    } catch (error) {
      sendError(res, error);
    }
  },
);

const STATUS_ACTIONS: Record<
  'pause' | 'resume' | 'archive',
  { from: StoredOfferRow['status'][]; to: StoredOfferRow['status'] }
> = {
  pause: { from: ['active', 'paused'], to: 'paused' },
  resume: { from: ['active', 'paused'], to: 'active' },
  archive: { from: ['active', 'paused', 'archived'], to: 'archived' },
};

for (const action of Object.keys(STATUS_ACTIONS) as (keyof typeof STATUS_ACTIONS)[]) {
  router.post(
    `/:id/${action}`,
    offerWriteRateLimit,
    requirePermission('offers.manage'),
    (req: Request, res: Response) => {
      try {
        const db = getDatabase();
        const row = withTxn(() => {
          const current = requireOffer(db, String(req.params.id));
          if (action !== 'archive') requireEditable(current);
          const { to } = STATUS_ACTIONS[action];
          if (current.status !== to) {
            const at = now();
            db.prepare(
              'UPDATE offers SET status = ?, updated_at = ?, archived_at = ? WHERE id = ?',
            ).run(to, at, to === 'archived' ? at : null, current.id);
          }
          return requireOffer(db, current.id);
        });
        res.json({ offer: toOfferRow(row, offerCurrencyDecimals(), storeNow()) });
      } catch (error) {
        sendError(res, error);
      }
    },
  );
}

router.post(
  '/:id/duplicate',
  offerWriteRateLimit,
  requirePermission('offers.manage'),
  (req: Request, res: Response) => {
    try {
      const db = getDatabase();
      const decimals = offerCurrencyDecimals();
      const row = withTxn(() => {
        const source = requireOffer(db, String(req.params.id));
        const copyName = `${source.name} (copy)`.slice(0, MAX_OFFER_NAME_LENGTH);
        const definition = normalizeForStorage(
          { ...storedDefinition(source, decimals), name: copyName },
          randomUUID(),
          1,
          decimals,
        );
        // A copy starts paused so it never doubles up with its source before the owner edits it.
        insertOffer(db, definition, 'paused', actorOf(req));
        return requireOffer(db, definition.id);
      });
      res.status(201).json({ offer: toOfferRow(row, decimals, storeNow()) });
    } catch (error) {
      sendError(res, error);
    }
  },
);

export const offerRoutes = router;
