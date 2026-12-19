// Offer schedules on the store-local calendar: a window belongs to the day it starts on, whatever
// the business day start. Windows compare wall-clock minutes, so DST can skip or repeat part of one.

export class OfferValidationError extends Error {
  readonly statusCode = 400;
  readonly field: string;
  constructor(field: string, message: string) {
    super(`${field}: ${message}`);
    this.name = 'OfferValidationError';
    this.field = field;
  }
}

export const OFFER_WEEKDAYS = [0, 1, 2, 3, 4, 5, 6] as const;
/** 0 = Sunday ... 6 = Saturday. */
export type Weekday = (typeof OFFER_WEEKDAYS)[number];

export const MINUTES_PER_DAY = 24 * 60;
export const MAX_SCHEDULE_WINDOWS = 21;

export interface OfferTimeWindow {
  /** Weekdays the window starts on. */
  days: Weekday[];
  /** `HH:MM`, inclusive. */
  start: string;
  /** `HH:MM`, exclusive. Earlier than `start` crosses midnight; equal to `start` never matches. */
  end: string;
}

export interface OfferSchedule {
  /** First local calendar date (`YYYY-MM-DD`) a window may start on. */
  dateFrom?: string;
  /** Last local calendar date (`YYYY-MM-DD`) a window may start on. */
  dateTo?: string;
  /** Empty means all day, every day (still bounded by the date range). */
  windows: OfferTimeWindow[];
}

/** A pricing instant in store-local calendar time. */
export interface OfferLocalInstant {
  localDate: string;
  minuteOfDay: number;
}

const LOCAL_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const TIME_OF_DAY_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Days since 1970-01-01 for a real calendar date, or null. */
function epochDay(localDate: string): number | null {
  const match = LOCAL_DATE_RE.exec(localDate);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const ms = Date.UTC(year, month - 1, day);
  const check = new Date(ms);
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day
  ) {
    return null;
  }
  return Math.round(ms / MS_PER_DAY);
}

function formatEpochDay(day: number): string {
  return new Date(day * MS_PER_DAY).toISOString().slice(0, 10);
}

export function isLocalDate(value: unknown): value is string {
  return typeof value === 'string' && epochDay(value) !== null;
}

/** Minutes after midnight for `HH:MM`, or null when malformed. */
export function parseTimeOfDay(value: unknown): number | null {
  if (typeof value !== 'string') return null;
  const match = TIME_OF_DAY_RE.exec(value);
  return match ? Number(match[1]) * 60 + Number(match[2]) : null;
}

export function weekdayOfLocalDate(localDate: string): Weekday {
  const day = epochDay(localDate);
  if (day === null) throw new OfferValidationError('localDate', 'must be a YYYY-MM-DD date');
  // 1970-01-01 was a Thursday.
  return ((((day + 4) % 7) + 7) % 7) as Weekday;
}

export function shiftLocalDate(localDate: string, days: number): string {
  const day = epochDay(localDate);
  if (day === null) throw new OfferValidationError('localDate', 'must be a YYYY-MM-DD date');
  return formatEpochDay(day + days);
}

/** Whole days from `from` to `to` (negative when `to` is earlier). */
export function daysBetweenLocalDates(from: string, to: string): number {
  const a = epochDay(from);
  const b = epochDay(to);
  if (a === null || b === null) {
    throw new OfferValidationError('localDate', 'must be a YYYY-MM-DD date');
  }
  return b - a;
}

function normalizeDays(raw: unknown, field: string): Weekday[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new OfferValidationError(field, 'must list at least one weekday');
  }
  const seen = new Set<Weekday>();
  raw.forEach((entry, index) => {
    if (typeof entry !== 'number' || !OFFER_WEEKDAYS.includes(entry as Weekday)) {
      throw new OfferValidationError(
        `${field}[${index}]`,
        'must be a weekday from 0 (Sunday) to 6',
      );
    }
    seen.add(entry as Weekday);
  });
  return OFFER_WEEKDAYS.filter((day) => seen.has(day));
}

function normalizeWindow(raw: unknown, field: string): OfferTimeWindow {
  if (!isRecord(raw)) throw new OfferValidationError(field, 'must be an object');
  const days = normalizeDays(raw.days, `${field}.days`);
  if (parseTimeOfDay(raw.start) === null) {
    throw new OfferValidationError(`${field}.start`, 'must be HH:MM (00:00-23:59)');
  }
  if (parseTimeOfDay(raw.end) === null) {
    throw new OfferValidationError(`${field}.end`, 'must be HH:MM (00:00-23:59)');
  }
  return { days, start: raw.start as string, end: raw.end as string };
}

function normalizeOptionalDate(raw: unknown, field: string): string | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  if (!isLocalDate(raw)) throw new OfferValidationError(field, 'must be a YYYY-MM-DD date');
  return raw;
}

/** Parses an untrusted schedule. A missing schedule means always on. */
export function normalizeOfferSchedule(raw: unknown, field = 'schedule'): OfferSchedule {
  if (raw === undefined || raw === null) return { windows: [] };
  if (!isRecord(raw)) throw new OfferValidationError(field, 'must be an object');
  const dateFrom = normalizeOptionalDate(raw.dateFrom, `${field}.dateFrom`);
  const dateTo = normalizeOptionalDate(raw.dateTo, `${field}.dateTo`);
  if (dateFrom && dateTo && dateFrom > dateTo) {
    throw new OfferValidationError(`${field}.dateTo`, 'must not be before dateFrom');
  }
  const rawWindows = raw.windows === undefined || raw.windows === null ? [] : raw.windows;
  if (!Array.isArray(rawWindows)) {
    throw new OfferValidationError(`${field}.windows`, 'must be an array');
  }
  if (rawWindows.length > MAX_SCHEDULE_WINDOWS) {
    throw new OfferValidationError(
      `${field}.windows`,
      `must have at most ${MAX_SCHEDULE_WINDOWS} windows`,
    );
  }
  const schedule: OfferSchedule = {
    windows: rawWindows.map((window, index) =>
      normalizeWindow(window, `${field}.windows[${index}]`),
    ),
  };
  if (dateFrom) schedule.dateFrom = dateFrom;
  if (dateTo) schedule.dateTo = dateTo;
  return schedule;
}

export function normalizeLocalInstant(raw: unknown, field = 'at'): OfferLocalInstant {
  if (!isRecord(raw)) throw new OfferValidationError(field, 'must be an object');
  if (!isLocalDate(raw.localDate)) {
    throw new OfferValidationError(`${field}.localDate`, 'must be a YYYY-MM-DD date');
  }
  const minute = raw.minuteOfDay;
  if (typeof minute !== 'number' || !Number.isInteger(minute) || minute < 0) {
    throw new OfferValidationError(`${field}.minuteOfDay`, 'must be an integer from 0 to 1439');
  }
  if (minute >= MINUTES_PER_DAY) {
    throw new OfferValidationError(`${field}.minuteOfDay`, 'must be an integer from 0 to 1439');
  }
  return { localDate: raw.localDate, minuteOfDay: minute };
}

function dateInRange(schedule: OfferSchedule, localDate: string): boolean {
  if (schedule.dateFrom && localDate < schedule.dateFrom) return false;
  if (schedule.dateTo && localDate > schedule.dateTo) return false;
  return true;
}

function windowStartedOn(
  schedule: OfferSchedule,
  window: OfferTimeWindow,
  startDate: string,
): boolean {
  return window.days.includes(weekdayOfLocalDate(startDate)) && dateInRange(schedule, startDate);
}

/** Same-day `[s, e)` matches weekday(d) and date d; overnight (`s > e`) gives minutes `>= s` to
 *  date d and minutes `< e` to date d - 1. */
export function isScheduleActiveAt(schedule: OfferSchedule, at: OfferLocalInstant): boolean {
  if (schedule.windows.length === 0) return dateInRange(schedule, at.localDate);
  const minute = at.minuteOfDay;
  for (const window of schedule.windows) {
    const start = parseTimeOfDay(window.start);
    const end = parseTimeOfDay(window.end);
    if (start === null || end === null || start === end) continue;
    if (start < end) {
      if (minute >= start && minute < end && windowStartedOn(schedule, window, at.localDate)) {
        return true;
      }
    } else if (minute >= start) {
      if (windowStartedOn(schedule, window, at.localDate)) return true;
    } else if (minute < end) {
      if (windowStartedOn(schedule, window, shiftLocalDate(at.localDate, -1))) return true;
    }
  }
  return false;
}

const formatterCache = new Map<string, Intl.DateTimeFormat>();

function formatterFor(timezone: string): Intl.DateTimeFormat {
  let formatter = formatterCache.get(timezone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    });
    formatterCache.set(timezone, formatter);
  }
  return formatter;
}

function utcLocalInstant(instant: Date): OfferLocalInstant {
  const iso = instant.toISOString();
  return {
    localDate: iso.slice(0, 10),
    minuteOfDay: instant.getUTCHours() * 60 + instant.getUTCMinutes(),
  };
}

/** Store-local calendar date and minute of an instant; an unknown zone falls back to UTC, as
 *  `shared/business-date.ts` does. */
export function localInstantInTimezone(instant: Date, timezone: string): OfferLocalInstant {
  if (!(instant instanceof Date) || Number.isNaN(instant.getTime())) {
    throw new OfferValidationError('instant', 'must be a valid Date');
  }
  let parts: Intl.DateTimeFormatPart[];
  try {
    parts = formatterFor(timezone).formatToParts(instant);
  } catch {
    return utcLocalInstant(instant);
  }
  const get = (type: string) => parts.find((part) => part.type === type)?.value ?? '';
  const hour = Number(get('hour')) % 24;
  const minute = Number(get('minute'));
  const localDate = `${get('year')}-${get('month')}-${get('day')}`;
  if (!isLocalDate(localDate) || !Number.isInteger(hour) || !Number.isInteger(minute)) {
    return utcLocalInstant(instant);
  }
  return { localDate, minuteOfDay: hour * 60 + minute };
}
