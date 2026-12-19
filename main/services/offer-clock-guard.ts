import { now, parseDbTimestamp, recordOrderAudit, type getDatabase } from '../db';
import type { OfferDefinition } from '../../shared/offers';

type Database = ReturnType<typeof getDatabase>;

const CLOCK_GUARD_LAST_SEEN_KEY = 'offers_clock_guard_last_seen';
const CLOCK_GUARD_AUDITED_KEY = 'offers_clock_guard_audited';
const CLOCK_GUARD_TOLERANCE_MS = 10 * 60_000;
const LAST_SEEN_STEP_MS = 60_000;

export interface OfferClockState {
  tripped: boolean;
  lastSeen: string | null;
}

function readSetting(db: Database, key: string): string | null {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as
    | { value: string | null }
    | undefined;
  return row?.value ?? null;
}

function writeSetting(db: Database, key: string, value: string): void {
  db.prepare(
    `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
  ).run(key, value, now());
}

/**
 * Records the latest clock reading seen while pricing offers and reports whether `at` is more
 * than ten minutes behind it, as when a device clock is wound back into an offer window.
 */
export function observeOfferClock(db: Database, at: string): OfferClockState {
  const lastSeen = readSetting(db, CLOCK_GUARD_LAST_SEEN_KEY);
  const atMs = parseDbTimestamp(at).getTime();
  const lastMs = parseDbTimestamp(lastSeen).getTime();
  if (!Number.isFinite(atMs)) return { tripped: false, lastSeen };
  if (!Number.isFinite(lastMs) || atMs >= lastMs + LAST_SEEN_STEP_MS) {
    writeSetting(db, CLOCK_GUARD_LAST_SEEN_KEY, at);
    return { tripped: false, lastSeen: at };
  }
  return { tripped: atMs < lastMs - CLOCK_GUARD_TOLERANCE_MS, lastSeen };
}

/** Starts the guard again from `at`, after a manager has confirmed the store clock. */
export function resetOfferClock(db: Database, at: string): void {
  writeSetting(db, CLOCK_GUARD_LAST_SEEN_KEY, at);
}

/** Offers whose result depends on the clock: time windows, date ranges or a birthday week. */
export function isTimeScopedOffer(definition: OfferDefinition): boolean {
  const { schedule } = definition;
  return (
    schedule.windows.length > 0 ||
    schedule.dateFrom !== undefined ||
    schedule.dateTo !== undefined ||
    definition.customer?.birthdayWithinDays !== undefined
  );
}

/** Ids of the time-scoped offers to hold back while the guard is tripped. */
export function clockSuspendedOfferIds(
  definitions: Iterable<OfferDefinition>,
  clock: OfferClockState,
): string[] {
  if (!clock.tripped) return [];
  return [...definitions].filter(isTimeScopedOffer).map((definition) => definition.id);
}

/** One order audit row per trip, on the first order priced while the guard holds offers back. */
export function auditOfferClockGuard(
  db: Database,
  orderId: number | string,
  actorUserId: string,
  at: string,
  clock: OfferClockState,
): void {
  if (!clock.tripped || !clock.lastSeen) return;
  if (readSetting(db, CLOCK_GUARD_AUDITED_KEY) === clock.lastSeen) return;
  writeSetting(db, CLOCK_GUARD_AUDITED_KEY, clock.lastSeen);
  recordOrderAudit(db, {
    orderId,
    actorUserId,
    action: 'offer_clock_guard',
    details: { now: at, last_seen: clock.lastSeen },
  });
}
