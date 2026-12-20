/**
 * Frontend entry point for the offers engine. The shared path is relative rather than the
 * `@shared` alias for the same reason as `lib/charges.ts`: print-path test harnesses do not
 * resolve `@shared/`.
 */
import { getCurrencyFractionDigits, type CurrencyUnitAdapter } from '@/lib/countries';
import {
  OFFER_WEEKDAYS,
  isScheduleActiveAt,
  parseTimeOfDay,
  type OfferLocalInstant,
  type OfferSchedule,
  type Weekday,
} from '../../../shared/offer-schedule';
import type { OfferDefinition, OfferKind, OfferResolution } from '../../../shared/offers';

export {
  MAX_COMBO_SLOTS,
  MAX_OFFER_GROUP_QTY,
  MAX_OFFER_NAME_LENGTH,
  MAX_OFFER_PRIORITY,
  MAX_OFFER_TIERS,
  OFFER_ACTIVATIONS,
  OFFER_KINDS,
  OFFER_ORDER_TYPES,
  OFFER_RESOLUTIONS,
  OfferValidationError,
  evaluateOffers,
  localInstantInTimezone,
  normalizeOfferDefinition,
  offerLineGrossMinor,
  parseStoredOfferDefinition,
} from '../../../shared/offers';
export type {
  AppliedOffer,
  BuyXGetYParams,
  BuyXGetYReward,
  CashbackBoostParams,
  ChargeWaiverParams,
  ComboParams,
  ComboSlot,
  EvaluateInput,
  EvaluateResult,
  FreeItemParams,
  ItemDiscountParams,
  MultiBuyParams,
  MultiBuyTier,
  OfferActivation,
  OfferChannels,
  OfferCustomerConditions,
  OfferDefinition,
  OfferKind,
  OfferLimits,
  OfferLineInput,
  OfferOrderType,
  OfferParamsByKind,
  OfferResolution,
  OfferTargets,
  OrderDiscountParams,
} from '../../../shared/offers';
export {
  MAX_SCHEDULE_WINDOWS,
  MINUTES_PER_DAY,
  OFFER_WEEKDAYS,
  isScheduleActiveAt,
  parseTimeOfDay,
} from '../../../shared/offer-schedule';
export type {
  OfferLocalInstant,
  OfferSchedule,
  OfferTimeWindow,
  Weekday,
} from '../../../shared/offer-schedule';

// ── API shapes ──────────────────────────────────────────────────────────────

export type OfferStatus = 'active' | 'paused' | 'archived';
export type OfferState = 'live' | 'scheduled' | 'paused' | 'ended' | 'archived';
export const OFFER_STATES: readonly OfferState[] = [
  'live',
  'scheduled',
  'paused',
  'ended',
  'archived',
];

export interface OfferRow {
  id: string;
  name: string;
  kind: OfferKind;
  status: OfferStatus;
  activation: OfferDefinition['activation'];
  priority: number;
  combinable: boolean;
  starts_on: string | null;
  ends_on: string | null;
  revision: number;
  definition: OfferDefinition;
  created_by: string | null;
  created_at: string;
  updated_at: string;
  live_now: boolean;
  state: OfferState;
}

export interface OfferRevisionEntry {
  revision: number;
  changed_by: string | null;
  changed_at: string;
}

export interface ActiveOffersResponse {
  enabled: boolean;
  server_now: string;
  timezone: string;
  resolution: OfferResolution;
  /** Staff without the remove permission may remove an offer with a manager PIN. */
  remove_requires_pin: boolean;
  /** Manual discounts may stack on an offer saving. */
  allow_manual_discount: boolean;
  definitions: OfferDefinition[];
}

export interface OffersSettings {
  offers_enabled: boolean;
  offers_resolution: OfferResolution;
  offers_allow_manual_discount: boolean;
  offers_remove_requires_pin: boolean;
}

export interface OfferCoupon {
  code: string;
  max_uses: number | null;
  uses_count: number;
  valid_from: string | null;
  valid_to: string | null;
  is_active: boolean;
  batch_id: string | null;
  created_at: string;
}

// ── Money (integer minor units ↔ the tenant's display unit) ─────────────────

/** Minor-unit decimals the engine uses for the tenant currency. */
export function offerCurrencyDecimals(currency: string): number {
  return getCurrencyFractionDigits(currency);
}

export function minorToDisplay(
  minor: number,
  decimals: number,
  adapter: Pick<CurrencyUnitAdapter, 'toDisplay'>,
): number {
  return adapter.toDisplay(minor / Math.pow(10, decimals));
}

/** Display amount to minor units; null for an empty, negative or non-numeric entry. */
export function displayToMinor(
  raw: string,
  decimals: number,
  adapter: Pick<CurrencyUnitAdapter, 'toStored'>,
): number | null {
  if (raw.trim() === '') return null;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) return null;
  return Math.round(adapter.toStored(value) * Math.pow(10, decimals));
}

// ── Schedule helpers ────────────────────────────────────────────────────────

/** Monday-first display order; values stay 0 = Sunday ... 6 = Saturday. */
export const WEEKDAY_DISPLAY_ORDER: readonly Weekday[] = [1, 2, 3, 4, 5, 6, 0];

export function weekdayShortName(day: Weekday, locale: string): string {
  // 1970-01-04 was a Sunday.
  const date = new Date(Date.UTC(1970, 0, 4 + day));
  try {
    return new Intl.DateTimeFormat(locale, { weekday: 'short', timeZone: 'UTC' }).format(date);
  } catch {
    return ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][day];
  }
}

export function formatLocalDate(localDate: string, locale: string): string {
  const [year, month, day] = localDate.split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (Number.isNaN(date.getTime())) return localDate;
  try {
    return new Intl.DateTimeFormat(locale, {
      day: 'numeric',
      month: 'short',
      year: 'numeric',
      timeZone: 'UTC',
    }).format(date);
  } catch {
    return localDate;
  }
}

/** "Mon–Fri", "Sat, Sun", or `everyDay` for all seven. */
export function summarizeWeekdays(
  days: readonly number[],
  locale: string,
  everyDay: string,
): string {
  const set = new Set(days);
  if (OFFER_WEEKDAYS.every((day) => set.has(day))) return everyDay;
  const runs: Weekday[][] = [];
  for (const day of WEEKDAY_DISPLAY_ORDER) {
    if (!set.has(day)) continue;
    const last = runs[runs.length - 1];
    const previous = last?.[last.length - 1];
    const index = WEEKDAY_DISPLAY_ORDER.indexOf(day);
    if (last && previous !== undefined && WEEKDAY_DISPLAY_ORDER.indexOf(previous) === index - 1) {
      last.push(day);
    } else {
      runs.push([day]);
    }
  }
  return runs
    .map((run) =>
      run.length >= 3
        ? `${weekdayShortName(run[0], locale)}–${weekdayShortName(run[run.length - 1], locale)}`
        : run.map((day) => weekdayShortName(day, locale)).join(', '),
    )
    .join(', ');
}

export interface ScheduleSummaryLabels {
  locale: string;
  everyDay: string;
  /** No time windows: every day, all day. */
  always: string;
  fromDate: (date: string) => string;
  untilDate: (date: string) => string;
}

/** Plain-language schedule, e.g. "Mon–Fri 16:00–18:00 · Sat 12:00–14:00 · 1 Jan – 31 Jan". */
export function summarizeSchedule(schedule: OfferSchedule, labels: ScheduleSummaryLabels): string {
  const parts: string[] = [];
  if (schedule.windows.length === 0) {
    parts.push(labels.always);
  } else {
    const byDays = new Map<string, { days: number[]; times: string[] }>();
    for (const window of schedule.windows) {
      const key = [...window.days].sort().join(',');
      const entry = byDays.get(key) ?? { days: window.days, times: [] };
      entry.times.push(`${window.start}–${window.end}`);
      byDays.set(key, entry);
    }
    for (const { days, times } of byDays.values()) {
      parts.push(`${summarizeWeekdays(days, labels.locale, labels.everyDay)} ${times.join(', ')}`);
    }
  }
  const { dateFrom, dateTo } = schedule;
  if (dateFrom && dateTo) {
    parts.push(
      `${formatLocalDate(dateFrom, labels.locale)} – ${formatLocalDate(dateTo, labels.locale)}`,
    );
  } else if (dateFrom) {
    parts.push(labels.fromDate(formatLocalDate(dateFrom, labels.locale)));
  } else if (dateTo) {
    parts.push(labels.untilDate(formatLocalDate(dateTo, labels.locale)));
  }
  return parts.join(' · ');
}

/** Offers whose schedule covers the given store-local instant. */
export function liveOffersAt(
  definitions: readonly OfferDefinition[],
  at: OfferLocalInstant,
): OfferDefinition[] {
  return definitions.filter((definition) => isScheduleActiveAt(definition.schedule, at));
}

/** Minutes from `at` to the next window start or end (or midnight), at least 1. */
export function minutesToNextScheduleBoundary(
  definitions: readonly OfferDefinition[],
  at: OfferLocalInstant,
): number {
  let best = 1440 - at.minuteOfDay;
  for (const definition of definitions) {
    for (const window of definition.schedule.windows) {
      for (const boundary of [parseTimeOfDay(window.start), parseTimeOfDay(window.end)]) {
        if (boundary === null) continue;
        const delta = (boundary - at.minuteOfDay + 1440) % 1440;
        if (delta > 0 && delta < best) best = delta;
      }
    }
  }
  return Math.max(1, best);
}
