import { getSettingValue, parseDbTimestamp, type getDatabase } from '../db';
import { getCurrencyFractionDigits, resolveRegionalSnapshot } from '../countries';
import { getTenantCurrency } from '../routes/bills';
import {
  MAX_OFFER_ID_LENGTH,
  OFFER_RESOLUTIONS,
  localInstantInTimezone,
  parseStoredOfferDefinition,
  type OfferDefinition,
  type OfferLocalInstant,
  type OfferResolution,
} from '../../shared/offers';

type Database = ReturnType<typeof getDatabase>;

export interface OffersSettings {
  offers_enabled: boolean;
  offers_resolution: OfferResolution;
  offers_allow_manual_discount: boolean;
  offers_remove_requires_pin: boolean;
}

export function readOffersSettings(): OffersSettings {
  const resolution = getSettingValue('offers_resolution');
  return {
    offers_enabled: getSettingValue('offers_enabled') === 'true',
    offers_resolution: OFFER_RESOLUTIONS.includes(resolution as OfferResolution)
      ? (resolution as OfferResolution)
      : 'best_for_customer',
    offers_allow_manual_discount: getSettingValue('offers_allow_manual_discount') !== 'false',
    offers_remove_requires_pin: getSettingValue('offers_remove_requires_pin') !== 'false',
  };
}

export function offersEnabled(): boolean {
  return getSettingValue('offers_enabled') === 'true';
}

export function offerCurrencyDecimals(): number {
  return getCurrencyFractionDigits(getTenantCurrency());
}

/** The store timezone from the regional snapshot; an unconfigured store reads as UTC. */
export function storeTimezone(): string {
  try {
    return resolveRegionalSnapshot({
      country: getSettingValue('country') ?? undefined,
      currency: getSettingValue('currency') ?? undefined,
      timezone: getSettingValue('timezone') ?? undefined,
    }).timezone;
  } catch {
    return 'UTC';
  }
}

/** Store-local calendar instant of a stored UTC timestamp, or null when it does not parse. */
export function offerInstant(
  timestamp: string | null | undefined,
  timezone: string,
): OfferLocalInstant | null {
  const date = parseDbTimestamp(timestamp);
  return Number.isNaN(date.getTime()) ? null : localInstantInTimezone(date, timezone);
}

export interface StoredOfferRow {
  id: string;
  name: string;
  kind: string;
  status: 'active' | 'paused' | 'archived';
  activation: string;
  priority: number;
  combinable: number;
  starts_on: string | null;
  ends_on: string | null;
  revision: number;
  definition_json: string;
  created_by: string | null;
  created_at: string;
  updated_at: string;
  archived_at: string | null;
}

/** Definitions of the offers that can apply to new pricing: status `active`, valid as stored. */
export function loadActiveOfferDefinitions(db: Database, decimals: number): OfferDefinition[] {
  const rows = db
    .prepare("SELECT id, definition_json FROM offers WHERE status = 'active' ORDER BY created_at, id")
    .all() as Pick<StoredOfferRow, 'id' | 'definition_json'>[];
  const definitions: OfferDefinition[] = [];
  for (const row of rows) {
    const definition = parseStoredOfferDefinition(row.definition_json, decimals);
    if (definition && definition.id === row.id) definitions.push(definition);
  }
  return definitions;
}

const MAX_SELECTION_IDS = 50;

export interface OfferSelections {
  manualOfferIds: string[];
  suppressedOfferIds: string[];
  couponCodes: string[];
  /** Offer ids the cart showed per request line index; null when the cart sent none. */
  shownOfferIdsByLine: Map<number, string[]> | null;
  overridePin?: string;
  approverId?: string;
}

function selectionError(message: string): Error {
  return Object.assign(new Error(message), { statusCode: 400 });
}

function readIdList(raw: unknown, field: string): string[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || raw.length > MAX_SELECTION_IDS) {
    throw selectionError(`offer_selections.${field} must be an array of at most ${MAX_SELECTION_IDS} ids`);
  }
  const ids = raw.map((entry) => {
    if (typeof entry !== 'string' || entry.trim() === '' || entry.length > MAX_OFFER_ID_LENGTH) {
      throw selectionError(`offer_selections.${field} must contain offer ids`);
    }
    return entry.trim();
  });
  return [...new Set(ids)];
}

/** Parses `offer_selections` from a cart, quote or order request. */
export function parseOfferSelections(raw: unknown): OfferSelections {
  if (raw === undefined || raw === null) {
    return { manualOfferIds: [], suppressedOfferIds: [], couponCodes: [], shownOfferIdsByLine: null };
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw selectionError('offer_selections must be an object');
  }
  const record = raw as Record<string, unknown>;
  let shown: Map<number, string[]> | null = null;
  const rawShown = record.shown_offer_ids_by_line;
  if (rawShown !== undefined && rawShown !== null) {
    if (typeof rawShown !== 'object') {
      throw selectionError('offer_selections.shown_offer_ids_by_line must be an array or object');
    }
    shown = new Map();
    for (const [key, value] of Object.entries(rawShown as Record<string, unknown>)) {
      const index = Number(key);
      if (!Number.isSafeInteger(index) || index < 0) {
        throw selectionError('offer_selections.shown_offer_ids_by_line must be keyed by line index');
      }
      shown.set(index, readIdList(value, 'shown_offer_ids_by_line'));
    }
  }
  const selections: OfferSelections = {
    manualOfferIds: readIdList(record.manual_offer_ids, 'manual_offer_ids'),
    suppressedOfferIds: readIdList(record.suppressed_offer_ids, 'suppressed_offer_ids'),
    couponCodes: readIdList(record.coupon_codes, 'coupon_codes'),
    shownOfferIdsByLine: shown,
  };
  if (typeof record.override_pin === 'string' && record.override_pin !== '') {
    selections.overridePin = record.override_pin;
  }
  if (typeof record.approver_id === 'string' && record.approver_id.trim() !== '') {
    selections.approverId = record.approver_id.trim();
  }
  return selections;
}
