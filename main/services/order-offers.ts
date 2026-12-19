import { getSettingValue, parseDbTimestamp, recordOrderAudit, type getDatabase } from '../db';
import { getCurrencyFractionDigits, resolveRegionalSnapshot } from '../countries';
import { getTenantCurrency } from '../routes/bills';
import { isTerminalItemStatus } from '../../shared/order-item-status';
import {
  MAX_OFFER_ID_LENGTH,
  OFFER_RESOLUTIONS,
  evaluateOffers,
  localInstantInTimezone,
  offerLineGrossMinor,
  offerIdsTimedForLine,
  parseStoredOfferDefinition,
  type AppliedOffer,
  type EvaluateResult,
  type OfferAllocation,
  type OfferCustomer,
  type OfferDefinition,
  type OfferLineInput,
  type OfferLocalInstant,
  type OfferResolution,
  type OfferWaivedCharge,
} from '../../shared/offers';
import { priceLine } from './order-pricing';
import { calculateItemTax, type Customer, type TenantInfo } from './tax';
import { checkCouponCodes, couponOfferIds, type RejectedCoupon } from './offer-coupons';
import { offerCustomerFor } from './offer-customers';
import { dailyUsageRemaining } from './offer-usage';
import {
  auditOfferClockGuard,
  clockSuspendedOfferIds,
  observeOfferClock,
} from './offer-clock-guard';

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
    .prepare(
      "SELECT id, definition_json FROM offers WHERE status = 'active' ORDER BY created_at, id",
    )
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
    throw selectionError(
      `offer_selections.${field} must be an array of at most ${MAX_SELECTION_IDS} ids`,
    );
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
    return {
      manualOfferIds: [],
      suppressedOfferIds: [],
      couponCodes: [],
      shownOfferIdsByLine: null,
    };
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
        throw selectionError(
          'offer_selections.shown_offer_ids_by_line must be keyed by line index',
        );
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

// ── Order snapshot ──────────────────────────────────────────────────────────

/** `orders.offers_snapshot_json`: the terms each applied offer locked in, plus staff selections. */
export interface OffersSnapshot {
  offers: Record<string, OfferDefinition>;
  manual_offer_ids: string[];
  suppressed_offer_ids: string[];
  /** Codes the order holds, validated when they were added. */
  coupon_codes: string[];
  /** Per applied offer: engine applications the order claims, counted against a daily cap. */
  applications: Record<string, number>;
  /** Per order item id, per cashback-boost offer id: the extra cashback percent. */
  cashback_boosts: Record<string, Record<string, number>>;
  /** The tender chosen before payment (lower-cased key), for payment-method offers. */
  payment_method?: string;
  /** What the order counted when its first bill was paid; present means counted. */
  usage?: OfferUsageRecord;
  /** The manual delivery charge a "free delivery" waiver zeroed, restored if the waiver lapses. */
  waived_delivery_charge?: number;
}

/** Per offer id: engine applications and the item quantity it touched. */
export type OfferUsageCounts = Record<string, { applications: number; units: number }>;

export interface OfferUsageRecord {
  business_date: string;
  coupons: string[];
  offers: OfferUsageCounts;
  /** What paid-order edits added afterwards, each under the business date it was saved on. */
  late?: { business_date: string; offers: OfferUsageCounts }[];
  /** Set once a full refund has given the counts back. */
  released?: true;
}

function parseUsageCounts(raw: unknown): OfferUsageCounts {
  const counts: OfferUsageCounts = {};
  if (!raw || typeof raw !== 'object') return counts;
  for (const [id, value] of Object.entries(raw as Record<string, unknown>)) {
    const entry = (value ?? {}) as Record<string, unknown>;
    counts[id] = {
      applications: Math.max(0, Number(entry.applications) || 0),
      units: Math.max(0, Number(entry.units) || 0),
    };
  }
  return counts;
}

function parseUsage(raw: unknown): OfferUsageRecord | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  if (typeof record.business_date !== 'string') return undefined;
  const usage: OfferUsageRecord = {
    business_date: record.business_date,
    coupons: stringList(record.coupons),
    offers: parseUsageCounts(record.offers),
  };
  if (Array.isArray(record.late)) {
    usage.late = record.late
      .filter(
        (entry): entry is Record<string, unknown> =>
          !!entry && typeof entry === 'object' && typeof entry.business_date === 'string',
      )
      .map((entry) => ({
        business_date: entry.business_date as string,
        offers: parseUsageCounts(entry.offers),
      }));
  }
  if (record.released === true) usage.released = true;
  return usage;
}

function stringList(raw: unknown): string[] {
  return Array.isArray(raw)
    ? raw.filter((entry): entry is string => typeof entry === 'string')
    : [];
}

export function parseOffersSnapshot(raw: unknown, decimals: number): OffersSnapshot {
  const snapshot: OffersSnapshot = {
    offers: {},
    manual_offer_ids: [],
    suppressed_offer_ids: [],
    coupon_codes: [],
    applications: {},
    cashback_boosts: {},
  };
  if (typeof raw !== 'string' || raw === '') return snapshot;
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return snapshot;
  }
  if (!parsed || typeof parsed !== 'object') return snapshot;
  const offers = parsed.offers && typeof parsed.offers === 'object' ? parsed.offers : {};
  for (const [id, value] of Object.entries(offers as Record<string, unknown>)) {
    const definition = parseStoredOfferDefinition(value, decimals);
    if (definition && definition.id === id) snapshot.offers[id] = definition;
  }
  snapshot.manual_offer_ids = stringList(parsed.manual_offer_ids);
  snapshot.suppressed_offer_ids = stringList(parsed.suppressed_offer_ids);
  snapshot.coupon_codes = stringList(parsed.coupon_codes);
  if (parsed.applications && typeof parsed.applications === 'object') {
    for (const [id, value] of Object.entries(parsed.applications as Record<string, unknown>)) {
      const count = Number(value);
      if (Number.isSafeInteger(count) && count > 0) snapshot.applications[id] = count;
    }
  }
  if (typeof parsed.payment_method === 'string' && parsed.payment_method !== '') {
    snapshot.payment_method = parsed.payment_method;
  }
  if (parsed.cashback_boosts && typeof parsed.cashback_boosts === 'object') {
    for (const [itemId, raw] of Object.entries(parsed.cashback_boosts as Record<string, unknown>)) {
      if (!raw || typeof raw !== 'object') continue;
      const boosts: Record<string, number> = {};
      for (const [offerId, value] of Object.entries(raw as Record<string, unknown>)) {
        const percent = Number(value);
        if (Number.isFinite(percent) && percent > 0) boosts[offerId] = percent;
      }
      if (Object.keys(boosts).length > 0) snapshot.cashback_boosts[itemId] = boosts;
    }
  }
  const usage = parseUsage(parsed.usage);
  if (usage) snapshot.usage = usage;
  const waived = Number(parsed.waived_delivery_charge);
  if (Number.isFinite(waived) && waived > 0) snapshot.waived_delivery_charge = waived;
  return snapshot;
}

function isEmptySnapshot(snapshot: OffersSnapshot): boolean {
  return (
    Object.keys(snapshot.offers).length === 0 &&
    snapshot.manual_offer_ids.length === 0 &&
    snapshot.suppressed_offer_ids.length === 0 &&
    snapshot.coupon_codes.length === 0 &&
    Object.keys(snapshot.cashback_boosts).length === 0 &&
    snapshot.payment_method === undefined &&
    snapshot.usage === undefined &&
    snapshot.waived_delivery_charge === undefined
  );
}

export function serializeOffersSnapshot(snapshot: OffersSnapshot): string | null {
  return isEmptySnapshot(snapshot) ? null : JSON.stringify(snapshot);
}

/** Adds staff selections to an order's snapshot before it is repriced. */
export function mergeOfferSelections(
  db: Database,
  orderId: number | string,
  selections: Pick<OfferSelections, 'manualOfferIds' | 'suppressedOfferIds'>,
): void {
  if (selections.manualOfferIds.length === 0 && selections.suppressedOfferIds.length === 0) return;
  const row = db.prepare('SELECT offers_snapshot_json FROM orders WHERE id = ?').get(orderId) as
    | { offers_snapshot_json: string | null }
    | undefined;
  if (!row) return;
  const snapshot = parseOffersSnapshot(row.offers_snapshot_json, offerCurrencyDecimals());
  snapshot.manual_offer_ids = [
    ...new Set([...snapshot.manual_offer_ids, ...selections.manualOfferIds]),
  ].filter((id) => !selections.suppressedOfferIds.includes(id));
  snapshot.suppressed_offer_ids = [
    ...new Set([...snapshot.suppressed_offer_ids, ...selections.suppressedOfferIds]),
  ].filter((id) => !selections.manualOfferIds.includes(id));
  db.prepare('UPDATE orders SET offers_snapshot_json = ? WHERE id = ?').run(
    serializeOffersSnapshot(snapshot),
    orderId,
  );
}

export function writeOffersSnapshot(
  db: Database,
  orderId: number | string,
  change: (snapshot: OffersSnapshot) => void,
): OffersSnapshot | null {
  const row = db.prepare('SELECT offers_snapshot_json FROM orders WHERE id = ?').get(orderId) as
    | { offers_snapshot_json: string | null }
    | undefined;
  if (!row) return null;
  const snapshot = parseOffersSnapshot(row.offers_snapshot_json, offerCurrencyDecimals());
  change(snapshot);
  db.prepare('UPDATE orders SET offers_snapshot_json = ? WHERE id = ?').run(
    serializeOffersSnapshot(snapshot),
    orderId,
  );
  return snapshot;
}

/** Store-local calendar date of a stored UTC timestamp, for coupon validity. */
function localDateOf(at: string): string {
  return (offerInstant(at, storeTimezone()) ?? { localDate: at.slice(0, 10) }).localDate;
}

/** The tender an order must be paid with because an applied offer was priced for it, else null. */
export function requiredOfferPaymentMethod(db: Database, orderId: number | string): string | null {
  const row = db.prepare('SELECT offers_snapshot_json FROM orders WHERE id = ?').get(orderId) as
    | { offers_snapshot_json: string | null }
    | undefined;
  const snapshot = parseOffersSnapshot(row?.offers_snapshot_json, offerCurrencyDecimals());
  if (!snapshot.payment_method) return null;
  const priced = Object.values(snapshot.offers).some(
    (definition) => (definition.paymentMethods?.length ?? 0) > 0,
  );
  return priced ? snapshot.payment_method : null;
}

/** Validates codes for an order and stores the ones that pass, before the order is repriced. */
export function addOrderCoupons(
  db: Database,
  orderId: number | string,
  codes: readonly string[],
  at: string,
): { added: string[]; rejected: RejectedCoupon[] } {
  const row = db.prepare('SELECT offers_snapshot_json FROM orders WHERE id = ?').get(orderId) as
    | { offers_snapshot_json: string | null }
    | undefined;
  const held = new Set(
    parseOffersSnapshot(row?.offers_snapshot_json, offerCurrencyDecimals()).coupon_codes,
  );
  const { accepted, rejected } = checkCouponCodes(
    db,
    codes.filter((code) => !held.has(code.trim().toUpperCase())),
    localDateOf(at),
    orderId,
  );
  const added = [...accepted.keys()];
  if (added.length > 0) {
    writeOffersSnapshot(db, orderId, (snapshot) => {
      snapshot.coupon_codes = [...snapshot.coupon_codes, ...added];
    });
  }
  return { added, rejected };
}

/**
 * After repricing: takes off the just-added codes whose offer did not apply and audits the rest.
 * Returns the codes taken off.
 */
export function confirmOrderCoupons(
  db: Database,
  orderId: number | string,
  added: readonly string[],
  actorUserId: string,
): RejectedCoupon[] {
  if (added.length === 0) return [];
  const offerIds = couponOfferIds(db, added);
  const rejected: RejectedCoupon[] = [];
  writeOffersSnapshot(db, orderId, (snapshot) => {
    for (const code of added) {
      const offerId = offerIds.get(code);
      if (offerId && snapshot.offers[offerId]) {
        recordOrderAudit(db, {
          orderId,
          actorUserId,
          action: 'coupon_applied',
          details: { code, offer_id: offerId, name: snapshot.offers[offerId].name },
        });
      } else {
        rejected.push({ code, reason: 'conditions_not_met' });
      }
    }
    snapshot.coupon_codes = snapshot.coupon_codes.filter(
      (code) => !rejected.some((entry) => entry.code === code),
    );
  });
  return rejected;
}

/** Takes a code off an order before it is repriced; false when the order did not hold it. */
export function removeOrderCoupon(db: Database, orderId: number | string, code: string): boolean {
  let removed = false;
  writeOffersSnapshot(db, orderId, (snapshot) => {
    const kept = snapshot.coupon_codes.filter((entry) => entry !== code);
    removed = kept.length !== snapshot.coupon_codes.length;
    snapshot.coupon_codes = kept;
  });
  return removed;
}

// ── Lines ───────────────────────────────────────────────────────────────────

export function parseProductTags(raw: unknown): string[] {
  if (Array.isArray(raw)) return raw.map(String);
  if (typeof raw !== 'string' || raw === '') return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
}

/** Category ids from a product's category up through its parents. */
export function categoryPathResolver(db: Database): (categoryId: string | null) => string[] {
  const cache = new Map<string, string[]>();
  const parentOf = db.prepare('SELECT parent_id FROM categories WHERE id = ?');
  return (categoryId) => {
    if (!categoryId) return [];
    const cached = cache.get(categoryId);
    if (cached) return cached;
    const path: string[] = [];
    let current: string | null = categoryId;
    while (current && !path.includes(current) && path.length < 32) {
      path.push(current);
      const parent = parentOf.get(current) as { parent_id: string | null } | undefined;
      current = parent?.parent_id ?? null;
    }
    cache.set(categoryId, path);
    return path;
  };
}

/** A fixed levy inside an inclusive price stays payable: the line may not go below it. */
export function inclusiveFixedLevy(taxSnapshot: unknown): number {
  let snapshot = taxSnapshot;
  if (typeof snapshot === 'string') {
    try {
      snapshot = JSON.parse(snapshot);
    } catch {
      return 0;
    }
  }
  const line = (snapshot as { lines?: { taxBehavior?: string; components?: unknown[] }[] } | null)
    ?.lines?.[0];
  if (!line || line.taxBehavior !== 'inclusive' || !Array.isArray(line.components)) return 0;
  let levy = 0;
  for (const component of line.components as { type?: string; amount?: unknown }[]) {
    const amount = Number(component?.amount);
    if (component?.type === 'fixed' && Number.isFinite(amount)) levy += amount;
  }
  return levy;
}

export interface OfferPricingLine {
  key: string;
  productId: string;
  variantId: string | null;
  categoryPath: string[];
  tags: string[];
  quantity: number;
  wholeUnits: boolean;
  unitPrice: number;
  addonsPerUnit: number;
  priceOverridden: boolean;
  manualDiscount: number;
  levyFloor: number;
  /** The pricing instant; a line without one gets no offer. */
  at: OfferLocalInstant | null;
  frozenAllocations?: OfferAllocation[];
}

export interface OfferPricingContext {
  definitions: OfferDefinition[];
  orderType: string;
  onlinePlatform: string | null;
  customer?: OfferCustomer | null;
  manualOfferIds: string[];
  couponOfferIds?: string[];
  suppressedOfferIds: string[];
  usageRemaining?: Record<string, number>;
  paymentMethod?: string | null;
  decimals: number;
  resolution: OfferResolution;
}

const NO_INSTANT: OfferLocalInstant = { localDate: '1970-01-01', minuteOfDay: 0 };

/** Line key in creation order, so the engine's tie-breaks match between a quote and its order. */
export function offerLineKey(position: number): string {
  return String(position).padStart(12, '0');
}

/**
 * Scales a frozen line's allocations down to `capMinor`, so its offer plus the manual discount
 * never takes the line below its levy floor; the engine only bounds lines it prices itself.
 */
function capAllocations(allocations: OfferAllocation[], capMinor: number): OfferAllocation[] {
  const minors = allocations.map((allocation) => allocation.amountMinor);
  if (minors.reduce((sum, minor) => sum + minor, 0) <= capMinor) return allocations;
  const shares = splitMinor(Math.max(0, capMinor), minors);
  return allocations
    .map((allocation, index) => ({ ...allocation, amountMinor: shares[index] }))
    .filter((allocation) => allocation.amountMinor > 0);
}

/** Runs the engine over priced lines; null when the input cannot be evaluated. */
export function evaluateOfferPricing(
  lines: readonly OfferPricingLine[],
  context: OfferPricingContext,
): EvaluateResult | null {
  const factor = Math.pow(10, context.decimals);
  const toMinor = (value: number) => Math.max(0, Math.round(value * factor));
  const known = new Set(context.definitions.map((definition) => definition.id));
  const inputs = lines.map((line): OfferLineInput => {
    const unitGrossMinor = toMinor(line.unitPrice);
    const addonsGrossMinorPerUnit = toMinor(line.addonsPerUnit);
    const gross = offerLineGrossMinor({
      qty: line.quantity,
      unitGrossMinor,
      addonsGrossMinorPerUnit,
    });
    const input: OfferLineInput = {
      key: line.key,
      productId: line.productId,
      variantId: line.variantId,
      categoryPath: line.categoryPath,
      tags: line.tags,
      qty: line.quantity,
      wholeUnits: line.wholeUnits,
      unitGrossMinor,
      addonsGrossMinorPerUnit,
      priceOverridden: line.priceOverridden || line.at === null,
      minNetMinor: Math.min(gross, toMinor(line.manualDiscount) + toMinor(line.levyFloor)),
      at: line.at ?? NO_INSTANT,
    };
    if (line.frozenAllocations) {
      input.frozenAllocations = capAllocations(
        line.frozenAllocations.filter((entry) => known.has(entry.offerId)),
        gross - input.minNetMinor,
      );
    }
    return input;
  });
  try {
    return evaluateOffers({
      definitions: context.definitions,
      lines: inputs,
      context: {
        orderType: context.orderType,
        onlinePlatform: context.onlinePlatform,
        customer: context.customer ?? null,
        manualOfferIds: context.manualOfferIds,
        couponOfferIds: context.couponOfferIds ?? [],
        suppressedOfferIds: context.suppressedOfferIds,
        usageRemaining: context.usageRemaining,
        paymentMethod: context.paymentMethod ?? null,
      },
      currencyDecimals: context.decimals,
      resolution: context.resolution,
    });
  } catch (error) {
    console.error('[Offers] Evaluation skipped:', error);
    return null;
  }
}

/** The K6 waiver id that zeroes the manual delivery charge column. */
export const DELIVERY_WAIVER_ID = 'delivery';

// ── Applying offers to an order ─────────────────────────────────────────────

/** Whether any definition reads the customer's paid visit count. */
export function countsVisits(definitions: Iterable<OfferDefinition>): boolean {
  for (const definition of definitions) {
    if (definition.customer?.firstOrder || definition.customer?.everyNthVisit) return true;
  }
  return false;
}

/** The order's locked-in definitions plus active ones it has not locked in yet. */
function evaluationSet(
  db: Database,
  snapshot: OffersSnapshot,
  settings: OffersSettings,
  decimals: number,
  snapshotOnly: boolean,
): Map<string, OfferDefinition> {
  const definitions = new Map<string, OfferDefinition>(Object.entries(snapshot.offers));
  if (settings.offers_enabled && !snapshotOnly) {
    for (const definition of loadActiveOfferDefinitions(db, decimals)) {
      if (!definitions.has(definition.id)) definitions.set(definition.id, definition);
    }
  }
  return definitions;
}

/**
 * Whether extra units on a line must go on their own line priced now: once the order has taken
 * money, or when an offer's time window covers the line's instant and now differently.
 */
export function extraUnitsNeedOwnLine(
  db: Database,
  order: OfferOrderRow,
  line: { product_id: string; variant_id: string | null; offer_priced_at: string | null },
  at: string,
): boolean {
  const settings = readOffersSettings();
  const decimals = offerCurrencyDecimals();
  const snapshot = parseOffersSnapshot(order.offers_snapshot_json, decimals);
  if (!settings.offers_enabled && isEmptySnapshot(snapshot)) return false;
  const definitions = [...evaluationSet(db, snapshot, settings, decimals, false).values()];
  if (definitions.length === 0) return false;
  if (
    db.prepare('SELECT 1 FROM bills WHERE order_id = ? AND paid_amount > 0 LIMIT 1').get(order.id)
  ) {
    return true;
  }
  const product = db
    .prepare('SELECT category_id, tags FROM products WHERE id = ?')
    .get(line.product_id) as { category_id: string | null; tags: string | null } | undefined;
  const timezone = storeTimezone();
  const then = offerInstant(line.offer_priced_at, timezone);
  const current = offerInstant(at, timezone);
  if (!product || !then || !current) return false;
  const input = {
    productId: line.product_id,
    variantId: line.variant_id,
    categoryPath: categoryPathResolver(db)(product.category_id),
    tags: parseProductTags(product.tags),
  };
  return (
    offerIdsTimedForLine(definitions, input, then).join('\u0000') !==
    offerIdsTimedForLine(definitions, input, current).join('\u0000')
  );
}

export interface ScaledLineOffers {
  offer: number;
  rows: Pick<
    StoredAllocationRow,
    'offer_id' | 'offer_revision' | 'offer_name' | 'amount' | 'free_qty'
  >[];
}

/** A line's offer and its allocations scaled to `ratio` of its units, in whole minor units. */
export function scaledLineOffers(
  db: Database,
  itemId: number | bigint,
  ratio: number,
): ScaledLineOffers {
  const factor = Math.pow(10, offerCurrencyDecimals());
  const item = db
    .prepare('SELECT offer_discount_amount FROM order_items WHERE id = ?')
    .get(itemId) as { offer_discount_amount: number | null } | undefined;
  const rows = db
    .prepare(
      'SELECT offer_id, offer_revision, offer_name, amount, free_qty FROM order_item_offers WHERE order_item_id = ? ORDER BY id',
    )
    .all(itemId) as ScaledLineOffers['rows'];
  if (rows.length === 0) {
    return {
      offer: Math.round(Number(item?.offer_discount_amount || 0) * factor * ratio) / factor,
      rows: [],
    };
  }
  const minors = rows.map((row) => Math.round(Number(row.amount) * factor));
  const totalMinor = Math.round(minors.reduce((sum, minor) => sum + minor, 0) * ratio);
  const shares = splitMinor(totalMinor, minors);
  return {
    offer: totalMinor / factor,
    rows: rows.map((row, index) => ({
      ...row,
      amount: shares[index] / factor,
      free_qty: Number((Number(row.free_qty || 0) * ratio).toFixed(6)),
    })),
  };
}

/** Replaces a line's offer allocations. */
export function writeLineOffers(
  db: Database,
  itemId: number | bigint,
  orderId: number | string,
  rows: ScaledLineOffers['rows'],
): void {
  db.prepare('DELETE FROM order_item_offers WHERE order_item_id = ?').run(itemId);
  const insert = db.prepare(`
    INSERT INTO order_item_offers (order_item_id, order_id, offer_id, offer_revision, offer_name, amount, free_qty)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);
  for (const row of rows) {
    insert.run(
      itemId,
      orderId,
      row.offer_id,
      row.offer_revision,
      row.offer_name,
      row.amount,
      row.free_qty,
    );
  }
}

interface OfferLineRow {
  id: number;
  status: string | null;
  product_id: string;
  product_name: string;
  variant_id: string | null;
  quantity: number;
  unit_price: number;
  offer_discount_amount: number | null;
  manual_discount_amount: number | null;
  price_overridden: number | null;
  offer_priced_at: string | null;
  tax_snapshot: string | null;
  catalog_id: string | null;
  category_id: string | null;
  tags: string | null;
  sale_unit: string | null;
}

interface StoredAllocationRow {
  order_item_id: number;
  offer_id: string;
  offer_revision: number;
  offer_name: string;
  amount: number;
  free_qty: number;
}

export interface OfferOrderRow {
  id: number | string;
  type?: string | null;
  online_platform?: string | null;
  offers_snapshot_json?: string | null;
  delivery_charge?: number | string | null;
  user_id?: string | null;
}

export interface ApplyOrderOffersOptions {
  tenantInfo: TenantInfo;
  customer: Customer | null;
  /** Stamped on rewritten lines. */
  at: string;
  /** Lines this write inserted; once money is taken only these are priced again. */
  newLineIds?: readonly (number | bigint)[];
  /** Paid-order edits evaluate against the order's own snapshot, never current definitions. */
  snapshotOnly?: boolean;
  actorUserId?: string | null;
  auditDetails?: Record<string, unknown>;
}

export interface AppliedOrderOffers {
  waivers: OfferWaivedCharge[];
  deliveryCharge: number;
}

function addonsPerUnit(
  db: Database,
  itemIds: number[],
): Map<number, { price: number; quantity: number }[]> {
  const byItem = new Map<number, { price: number; quantity: number }[]>();
  for (let offset = 0; offset < itemIds.length; offset += 400) {
    const chunk = itemIds.slice(offset, offset + 400);
    const rows = db
      .prepare(
        `SELECT order_item_id, price, quantity FROM order_item_addons WHERE order_item_id IN (${chunk.map(() => '?').join(',')})`,
      )
      .all(...chunk) as { order_item_id: number; price: number; quantity: number | null }[];
    for (const row of rows) {
      const list = byItem.get(row.order_item_id) ?? [];
      list.push({ price: Number(row.price) || 0, quantity: Number(row.quantity) || 1 });
      byItem.set(row.order_item_id, list);
    }
  }
  return byItem;
}

function sameAllocations(a: readonly OfferAllocation[], b: readonly OfferAllocation[]): boolean {
  const key = (list: readonly OfferAllocation[]) =>
    JSON.stringify(
      [...list]
        .map((entry) => [entry.offerId, entry.revision, entry.amountMinor, entry.freeQty ?? 0])
        .sort(),
    );
  return key(a) === key(b);
}

function rewriteLineOffer(
  db: Database,
  row: OfferLineRow,
  offer: number,
  addons: { price: number; quantity: number }[],
  options: ApplyOrderOffersOptions,
): void {
  const product = db.prepare('SELECT * FROM products WHERE id = ?').get(row.product_id) as
    | (Parameters<typeof calculateItemTax>[1] & { name: string; price: number })
    | undefined;
  if (!product) return;
  const line = priceLine({
    product,
    variant: null,
    isOnlineOrder: false,
    quantity: Number(row.quantity),
    soldUnitPrice: Number(row.unit_price),
    addons,
    manualDiscount: Number(row.manual_discount_amount || 0),
    offerDiscount: offer,
  });
  const tax = calculateItemTax(options.tenantInfo, product, line.subtotal, options.customer);
  db.prepare(`
    UPDATE order_items SET subtotal = ?, discount_amount = ?, offer_discount_amount = ?, tax_amount = ?,
      tax_breakdown = ?, tax_snapshot = ?, tax_type = ?, total = ?, updated_at = ?
    WHERE id = ?
  `).run(
    line.subtotal,
    line.discount_amount,
    line.offer_discount_amount,
    tax.tax_amount,
    JSON.stringify(tax.tax_breakdown),
    tax.tax_snapshot ? JSON.stringify(tax.tax_snapshot) : null,
    tax.tax_type,
    line.subtotal + (tax.tax_type === 'inclusive' ? 0 : tax.tax_amount),
    options.at,
    row.id,
  );
}

function writeOfferAudit(
  db: Database,
  orderId: number | string,
  before: OffersSnapshot,
  after: OffersSnapshot,
  applied: AppliedOffer[],
  factor: number,
  actorUserId: string,
  details: Record<string, unknown> | undefined,
): void {
  const previous = new Set(Object.keys(before.offers));
  const current = new Set(Object.keys(after.offers));
  for (const offer of applied) {
    if (previous.has(offer.offerId)) continue;
    recordOrderAudit(db, {
      orderId,
      actorUserId,
      action: after.manual_offer_ids.includes(offer.offerId)
        ? 'offer_manual_applied'
        : 'offer_applied',
      details: {
        offer_id: offer.offerId,
        name: offer.name,
        kind: offer.kind,
        revision: offer.revision,
        amount: offer.totalMinor / factor,
        ...details,
      },
    });
  }
  for (const offerId of previous) {
    if (current.has(offerId)) continue;
    const definition = before.offers[offerId];
    recordOrderAudit(db, {
      orderId,
      actorUserId,
      action: 'offer_removed',
      details: {
        offer_id: offerId,
        name: definition?.name ?? offerId,
        kind: definition?.kind,
        revision: definition?.revision,
        suppressed: after.suppressed_offer_ids.includes(offerId),
        ...details,
      },
    });
  }
}

/**
 * Prices an order's lines through the offers engine inside the caller's transaction: rewrites
 * line offer columns, tax and `order_item_offers`, keeps the snapshot to the offers still
 * applied, and returns the charge waivers for the totals that follow. Reads no clock. Null when
 * the order takes no part in offers (switch off and nothing locked in).
 */
export function applyOrderOffers(
  db: Database,
  order: OfferOrderRow,
  options: ApplyOrderOffersOptions,
): AppliedOrderOffers | null {
  const settings = readOffersSettings();
  const decimals = offerCurrencyDecimals();
  const factor = Math.pow(10, decimals);
  const before = parseOffersSnapshot(order.offers_snapshot_json, decimals);
  if (!settings.offers_enabled && isEmptySnapshot(before)) return null;
  const definitions = evaluationSet(db, before, settings, decimals, options.snapshotOnly === true);
  const clock = settings.offers_enabled
    ? observeOfferClock(db, options.at)
    : { tripped: false, lastSeen: null };
  const clockSuspended = clockSuspendedOfferIds(definitions.values(), clock);

  const rows = db
    .prepare(`
      SELECT oi.id, oi.status, oi.product_id, oi.product_name, oi.variant_id, oi.quantity, oi.unit_price,
        oi.offer_discount_amount, oi.manual_discount_amount, oi.price_overridden, oi.offer_priced_at,
        oi.tax_snapshot, p.id AS catalog_id, p.category_id, p.tags, p.sale_unit
      FROM order_items oi LEFT JOIN products p ON p.id = oi.product_id
      WHERE oi.order_id = ? ORDER BY oi.id
    `)
    .all(order.id) as OfferLineRow[];
  const stored = new Map<number, OfferAllocation[]>();
  for (const row of db
    .prepare('SELECT * FROM order_item_offers WHERE order_id = ? ORDER BY id')
    .all(order.id) as StoredAllocationRow[]) {
    const list = stored.get(row.order_item_id) ?? [];
    const allocation: OfferAllocation = {
      offerId: row.offer_id,
      revision: row.offer_revision,
      amountMinor: Math.round(Number(row.amount) * factor),
    };
    if (Number(row.free_qty) > 0) allocation.freeQty = Number(row.free_qty);
    list.push(allocation);
    stored.set(row.order_item_id, list);
  }
  const paid = !!db
    .prepare('SELECT 1 FROM bills WHERE order_id = ? AND paid_amount > 0 LIMIT 1')
    .get(order.id);
  const newLineIds = new Set((options.newLineIds ?? []).map(Number));
  const timezone = storeTimezone();
  const categoryPath = categoryPathResolver(db);
  const active = rows.filter((row) => !isTerminalItemStatus(row.status));
  const addons = addonsPerUnit(
    db,
    active.map((row) => row.id),
  );
  // While offers are off nothing is priced again: lines keep what they hold and new lines get none.
  const holdAll = !settings.offers_enabled;
  const frozen = (row: OfferLineRow) =>
    holdAll || (paid && !newLineIds.has(row.id)) || !row.catalog_id || !row.offer_priced_at;

  const lines = active.map((row): OfferPricingLine => {
    const rowAddons = addons.get(row.id) ?? [];
    const quantity = Number(row.quantity);
    const line: OfferPricingLine = {
      key: offerLineKey(row.id),
      productId: row.product_id,
      variantId: row.variant_id,
      categoryPath: categoryPath(row.category_id),
      tags: parseProductTags(row.tags),
      quantity,
      wholeUnits: Number.isInteger(quantity) && (row.sale_unit ?? 'each') === 'each',
      unitPrice: Number(row.unit_price),
      addonsPerUnit: rowAddons.reduce((sum, addon) => sum + addon.price * addon.quantity, 0),
      priceOverridden: Number(row.price_overridden) === 1,
      manualDiscount: Number(row.manual_discount_amount || 0),
      levyFloor: inclusiveFixedLevy(row.tax_snapshot),
      at: offerInstant(row.offer_priced_at, timezone),
    };
    if (frozen(row)) line.frozenAllocations = stored.get(row.id) ?? [];
    return line;
  });
  const result = evaluateOfferPricing(lines, {
    definitions: [...definitions.values()],
    orderType: String(order.type || ''),
    onlinePlatform: order.online_platform ?? null,
    customer: offerCustomerFor(db, options.customer, {
      excludeOrderId: order.id,
      countVisits: countsVisits(definitions.values()),
    }),
    manualOfferIds: before.manual_offer_ids,
    couponOfferIds: [...couponOfferIds(db, before.coupon_codes).values()],
    suppressedOfferIds: [...before.suppressed_offer_ids, ...clockSuspended],
    usageRemaining: dailyUsageRemaining(db, definitions.values(), options.at, before.applications),
    paymentMethod: before.payment_method ?? null,
    decimals,
    resolution: settings.offers_resolution,
  });
  if (!result) return null;

  const names = new Map(
    [...definitions.values()].map((definition) => [definition.id, definition.name]),
  );
  const insertAllocation = db.prepare(`
    INSERT INTO order_item_offers (order_item_id, order_id, offer_id, offer_revision, offer_name, amount, free_qty)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);
  const deleteAllocations = db.prepare('DELETE FROM order_item_offers WHERE order_item_id = ?');
  const heldMinor = (itemId: number) =>
    (stored.get(itemId) ?? [])
      .filter((allocation) => definitions.has(allocation.offerId))
      .reduce((sum, allocation) => sum + allocation.amountMinor, 0);
  let offerTotal = 0;
  active.forEach((row, index) => {
    const evaluated = result.lines[index];
    const held = Number(row.offer_discount_amount || 0);
    const offer = Number((evaluated.offerDiscountMinor / factor).toFixed(decimals));
    // A frozen line is only rewritten when the engine capped its held allocations to the line.
    if (frozen(row) && evaluated.offerDiscountMinor >= heldMinor(row.id)) {
      offerTotal += held;
      return;
    }
    if (Math.abs(offer - held) > 1e-9) {
      rewriteLineOffer(db, row, offer, addons.get(row.id) ?? [], options);
    }
    offerTotal += offer;
    if (!sameAllocations(stored.get(row.id) ?? [], evaluated.allocations)) {
      deleteAllocations.run(row.id);
      for (const allocation of evaluated.allocations) {
        insertAllocation.run(
          row.id,
          order.id,
          allocation.offerId,
          allocation.revision,
          names.get(allocation.offerId) ?? allocation.offerId,
          allocation.amountMinor / factor,
          allocation.freeQty ?? 0,
        );
      }
    }
  });
  // Refunded lines keep their rows, as the daily export keeps refunded originals.
  for (const row of rows) {
    if ((row.status === 'cancelled' || row.status === 'voided') && stored.has(row.id)) {
      deleteAllocations.run(row.id);
    }
  }

  const after: OffersSnapshot = {
    offers: {},
    manual_offer_ids: before.manual_offer_ids,
    suppressed_offer_ids: before.suppressed_offer_ids,
    coupon_codes: before.coupon_codes,
    applications: {},
    cashback_boosts: {},
  };
  if (before.usage) after.usage = before.usage;
  if (before.payment_method) after.payment_method = before.payment_method;
  // Frozen lines are not evaluated for cashback, so they keep the boosts they were priced with.
  for (const row of active) {
    const kept = frozen(row) ? before.cashback_boosts[String(row.id)] : undefined;
    if (!kept) continue;
    after.cashback_boosts[String(row.id)] = kept;
    for (const offerId of Object.keys(kept)) {
      if (!before.offers[offerId]) continue;
      after.offers[offerId] = before.offers[offerId];
      if (before.applications[offerId]) after.applications[offerId] = before.applications[offerId];
    }
  }
  const lineByKey = new Map(active.map((row) => [offerLineKey(row.id), row]));
  for (const boost of result.cashbackBoosts) {
    const row = lineByKey.get(boost.lineKey);
    if (!row || frozen(row)) continue;
    const boosts = (after.cashback_boosts[String(row.id)] ??= {});
    boosts[boost.offerId] = boost.extraPercent;
  }
  for (const offer of result.applied) {
    const definition = definitions.get(offer.offerId);
    if (definition) after.offers[offer.offerId] = definition;
    // Once money is taken only new lines are evaluated, so their applications add to the held ones.
    const applications =
      offer.applications + (paid || holdAll ? (before.applications[offer.offerId] ?? 0) : 0);
    if (applications > 0) after.applications[offer.offerId] = applications;
  }

  // "Free delivery" zeroes the manual delivery column and remembers it, so it returns if the
  // waiver lapses; the delivery charge is not an engine charge.
  let deliveryCharge = Number(order.delivery_charge || 0);
  const waivesDelivery = result.offerWaivedChargeIds.some(
    (waiver) => waiver.chargeId === DELIVERY_WAIVER_ID,
  );
  if (waivesDelivery) {
    if (deliveryCharge > 0) after.waived_delivery_charge = deliveryCharge;
    else if (before.waived_delivery_charge)
      after.waived_delivery_charge = before.waived_delivery_charge;
    deliveryCharge = 0;
  } else if (before.waived_delivery_charge && deliveryCharge === 0) {
    deliveryCharge = before.waived_delivery_charge;
  }

  const snapshotJson = serializeOffersSnapshot(after);
  const roundedTotal = Number(offerTotal.toFixed(decimals));
  const current = db
    .prepare(
      'SELECT offers_snapshot_json, offer_discount_amount, delivery_charge FROM orders WHERE id = ?',
    )
    .get(order.id) as {
    offers_snapshot_json: string | null;
    offer_discount_amount: number | null;
    delivery_charge: number | null;
  };
  if (
    current.offers_snapshot_json !== snapshotJson ||
    Number(current.offer_discount_amount || 0) !== roundedTotal ||
    Number(current.delivery_charge || 0) !== deliveryCharge
  ) {
    db.prepare(
      'UPDATE orders SET offers_snapshot_json = ?, offer_discount_amount = ?, delivery_charge = ? WHERE id = ?',
    ).run(snapshotJson, roundedTotal, deliveryCharge, order.id);
  }
  writeOfferAudit(
    db,
    order.id,
    before,
    after,
    result.applied,
    factor,
    options.actorUserId || order.user_id || 'system',
    options.auditDetails,
  );
  auditOfferClockGuard(
    db,
    order.id,
    options.actorUserId || order.user_id || 'system',
    options.at,
    clock,
  );
  return {
    waivers: result.offerWaivedChargeIds.filter((waiver) => waiver.chargeId !== DELIVERY_WAIVER_ID),
    deliveryCharge,
  };
}

// ── Payloads and bills ──────────────────────────────────────────────────────

export interface OrderOfferEntry {
  offer_id: string;
  name: string;
  kind: string | null;
  amount: number;
}

export interface OrderOfferFields {
  offers: OrderOfferEntry[];
  offer_selections: {
    manual_offer_ids: string[];
    suppressed_offer_ids: string[];
    coupon_codes: string[];
    /** The tender chosen for payment-method offers, or null. */
    payment_method: string | null;
  };
}

const EMPTY_OFFER_FIELDS: OrderOfferFields = {
  offers: [],
  offer_selections: {
    manual_offer_ids: [],
    suppressed_offer_ids: [],
    coupon_codes: [],
    payment_method: null,
  },
};

/** Each order's applied offers, with the saving on its active lines, and its staff selections. */
export function orderOfferFieldsFor(
  db: Database,
  orderIds: readonly (number | string)[],
): Map<number, OrderOfferFields> {
  const result = new Map<number, OrderOfferFields>();
  for (let offset = 0; offset < orderIds.length; offset += 400) {
    const chunk = orderIds.slice(offset, offset + 400);
    const placeholders = chunk.map(() => '?').join(',');
    let orders: { id: number; offers_snapshot_json: string | null }[];
    let allocations: { order_id: number; offer_id: string; offer_name: string; amount: number }[];
    try {
      orders = db
        .prepare(`SELECT id, offers_snapshot_json FROM orders WHERE id IN (${placeholders})`)
        .all(...chunk) as typeof orders;
      allocations = db
        .prepare(
          `SELECT o.order_id, o.offer_id, o.offer_name, SUM(o.amount) AS amount
           FROM order_item_offers o JOIN order_items oi ON oi.id = o.order_item_id
           WHERE o.order_id IN (${placeholders}) AND COALESCE(oi.status, '') NOT IN ('cancelled', 'voided', 'void_adjustment', 'refunded')
           GROUP BY o.order_id, o.offer_id, o.offer_name ORDER BY MIN(o.id)`,
        )
        .all(...chunk) as typeof allocations;
    } catch {
      return result;
    }
    for (const order of orders) {
      let snapshot: {
        offers?: Record<string, { name?: string; kind?: string }>;
        manual_offer_ids?: unknown;
        suppressed_offer_ids?: unknown;
        coupon_codes?: unknown;
        payment_method?: unknown;
      } = {};
      try {
        snapshot = order.offers_snapshot_json ? (JSON.parse(order.offers_snapshot_json) ?? {}) : {};
      } catch {
        snapshot = {};
      }
      const snapshotOffers = snapshot.offers ?? {};
      const entries: OrderOfferEntry[] = allocations
        .filter((row) => row.order_id === order.id)
        .map((row) => ({
          offer_id: row.offer_id,
          name: snapshotOffers[row.offer_id]?.name ?? row.offer_name,
          kind: snapshotOffers[row.offer_id]?.kind ?? null,
          amount: Number(Number(row.amount).toFixed(6)),
        }));
      for (const [offerId, definition] of Object.entries(snapshotOffers)) {
        if (entries.some((entry) => entry.offer_id === offerId)) continue;
        entries.push({
          offer_id: offerId,
          name: definition?.name ?? offerId,
          kind: definition?.kind ?? null,
          amount: 0,
        });
      }
      result.set(Number(order.id), {
        offers: entries,
        offer_selections: {
          manual_offer_ids: stringList(snapshot.manual_offer_ids),
          suppressed_offer_ids: stringList(snapshot.suppressed_offer_ids),
          coupon_codes: stringList(snapshot.coupon_codes),
          payment_method:
            typeof snapshot.payment_method === 'string' && snapshot.payment_method !== ''
              ? snapshot.payment_method
              : null,
        },
      });
    }
  }
  return result;
}

export function withOrderOffers<T extends { id: number | string }>(
  db: Database,
  order: T,
): T & OrderOfferFields {
  return {
    ...order,
    ...(orderOfferFieldsFor(db, [order.id]).get(Number(order.id)) ?? EMPTY_OFFER_FIELDS),
  };
}

export function orderOfferFieldsOrEmpty(
  fields: Map<number, OrderOfferFields>,
  orderId: number | string,
): OrderOfferFields {
  return fields.get(Number(orderId)) ?? EMPTY_OFFER_FIELDS;
}

export interface ItemOfferEntry {
  offer_id: string;
  name: string;
  amount: number;
  free_qty: number;
}

/** Adds each line's offer allocations as `offers`. */
export function attachItemOffers<T extends { id: number | string }>(
  db: Database,
  items: T[],
): (T & { offers: ItemOfferEntry[] })[] {
  const byItem = new Map<number, ItemOfferEntry[]>();
  const ids = items.map((item) => Number(item.id));
  try {
    for (let offset = 0; offset < ids.length; offset += 400) {
      const chunk = ids.slice(offset, offset + 400);
      const rows = db
        .prepare(
          `SELECT order_item_id, offer_id, offer_name, amount, free_qty FROM order_item_offers
           WHERE order_item_id IN (${chunk.map(() => '?').join(',')}) ORDER BY id`,
        )
        .all(...chunk) as {
        order_item_id: number;
        offer_id: string;
        offer_name: string;
        amount: number;
        free_qty: number | null;
      }[];
      for (const row of rows) {
        const list = byItem.get(row.order_item_id) ?? [];
        list.push({
          offer_id: row.offer_id,
          name: row.offer_name,
          amount: Number(row.amount),
          free_qty: Number(row.free_qty || 0),
        });
        byItem.set(row.order_item_id, list);
      }
    }
  } catch {
    // Schemas without order_item_offers carry no offers.
  }
  return items.map((item) => ({ ...item, offers: byItem.get(Number(item.id)) ?? [] }));
}

export interface OffersChangedLine {
  index: number;
  name: string;
  expected_offer: string | null;
  applied_offer: string | null;
}

/**
 * Lines whose applied offers differ from the ones the cart showed. `lineIds[i]` is the line the
 * request's item `i` became.
 */
export function offersChangedLines(
  db: Database,
  lineIds: readonly (number | bigint)[],
  shown: Map<number, string[]> | null,
): OffersChangedLine[] {
  if (!shown || lineIds.length === 0) return [];
  const shownIds = [...new Set([...shown.values()].flat())];
  const names = new Map<string, string>();
  if (shownIds.length > 0) {
    for (const row of db
      .prepare(`SELECT id, name FROM offers WHERE id IN (${shownIds.map(() => '?').join(',')})`)
      .all(...shownIds) as { id: string; name: string }[]) {
      names.set(row.id, row.name);
    }
  }
  const lines = attachItemOffers(
    db,
    lineIds.map((id) => ({ id: Number(id) })),
  );
  const changed: OffersChangedLine[] = [];
  lines.forEach((line, index) => {
    const expected = [...new Set(shown.get(index) ?? [])].sort();
    const applied = [...new Set(line.offers.map((offer) => offer.offer_id))].sort();
    if (expected.join('\u0000') === applied.join('\u0000')) return;
    for (const offer of line.offers) names.set(offer.offer_id, offer.name);
    const row = db.prepare('SELECT product_name FROM order_items WHERE id = ?').get(line.id) as
      | { product_name: string }
      | undefined;
    const label = (ids: string[]) =>
      ids.length > 0 ? ids.map((id) => names.get(id) ?? id).join(', ') : null;
    changed.push({
      index,
      name: row?.product_name ?? '',
      expected_offer: label(expected),
      applied_offer: label(applied),
    });
  });
  return changed;
}

/** Largest-remainder split of a whole number of minor units by weights. */
function splitMinor(total: number, weights: readonly number[]): number[] {
  const weightSum = weights.reduce((sum, weight) => sum + weight, 0);
  if (total <= 0 || weightSum <= 0) return weights.map(() => 0);
  const raw = weights.map((weight) => (total * weight) / weightSum);
  const shares = raw.map(Math.floor);
  let left = total - shares.reduce((sum, share) => sum + share, 0);
  const order = raw
    .map((value, index) => ({ index, remainder: value - Math.floor(value) }))
    .sort((a, b) => b.remainder - a.remainder || a.index - b.index);
  for (const entry of order) {
    if (left <= 0) break;
    shares[entry.index] += 1;
    left -= 1;
  }
  return shares;
}

/**
 * Writes `bills.offer_discount_amount`. A single bill carries every active line's saving; a split
 * check carries each line's saving per unit times the units allocated to it in `bill_items`. Only
 * bills that are still open are written unless the caller names the bills it is settling itself.
 */
export function syncBillOfferDiscounts(
  db: Database,
  orderId: number | string,
  billIds?: readonly (number | bigint)[],
): void {
  const bills = db
    .prepare(
      'SELECT id, split_group_id, payment_status, offer_discount_amount FROM bills WHERE order_id = ? ORDER BY id',
    )
    .all(orderId) as {
    id: number;
    split_group_id: string | null;
    payment_status: string;
    offer_discount_amount: number | null;
  }[];
  if (bills.length === 0) return;
  const decimals = offerCurrencyDecimals();
  const factor = Math.pow(10, decimals);
  const named = billIds ? new Set(billIds.map(Number)) : null;
  const writable = (bill: (typeof bills)[number]) =>
    named
      ? named.has(bill.id)
      : bill.split_group_id
        ? bill.payment_status === 'unpaid'
        : ['unpaid', 'partial', 'partially_paid'].includes(bill.payment_status);
  const lines = db
    .prepare(
      'SELECT id, status, quantity, offer_discount_amount FROM order_items WHERE order_id = ?',
    )
    .all(orderId) as {
    id: number;
    status: string | null;
    quantity: number;
    offer_discount_amount: number | null;
  }[];
  const amounts = new Map<number, number>();
  if (bills.some((bill) => bill.split_group_id)) {
    const allocations = db
      .prepare(
        `SELECT bi.bill_id, bi.order_item_id, bi.quantity FROM bill_items bi
         JOIN bills b ON b.id = bi.bill_id WHERE b.order_id = ? ORDER BY bi.bill_id`,
      )
      .all(orderId) as { bill_id: number; order_item_id: number; quantity: number }[];
    for (const line of lines) {
      const offerMinor = Math.round(Number(line.offer_discount_amount || 0) * factor);
      if (offerMinor <= 0 || isTerminalItemStatus(line.status)) continue;
      const shares = allocations.filter((entry) => entry.order_item_id === line.id);
      const allocatedQty = shares.reduce((sum, entry) => sum + Number(entry.quantity), 0);
      const lineQty = Math.max(Number(line.quantity) || 0, allocatedQty);
      const covered = Math.round((offerMinor * allocatedQty) / (lineQty || 1));
      splitMinor(
        covered,
        shares.map((entry) => Number(entry.quantity)),
      ).forEach((minor, index) => {
        const billId = shares[index].bill_id;
        amounts.set(billId, (amounts.get(billId) ?? 0) + minor);
      });
    }
  } else {
    const totalMinor = lines
      .filter((line) => !isTerminalItemStatus(line.status))
      .reduce((sum, line) => sum + Math.round(Number(line.offer_discount_amount || 0) * factor), 0);
    for (const bill of bills) amounts.set(bill.id, totalMinor);
  }
  const update = db.prepare('UPDATE bills SET offer_discount_amount = ? WHERE id = ?');
  for (const bill of bills) {
    if (!writable(bill)) continue;
    const amount = (amounts.get(bill.id) ?? 0) / factor;
    if (Number(bill.offer_discount_amount || 0) !== amount) update.run(amount, bill.id);
  }
}

export const MANUAL_DISCOUNT_BLOCKED = {
  error: 'Manual discounts are switched off where an offer applies',
  code: 'manual_discount_blocked',
};

/**
 * With offers on and `offers_allow_manual_discount` off, no manual discount stacks on an offer
 * saving.
 */
export function manualDiscountBlockedByOffers(
  db: Database,
  orderId: number | string,
  itemId?: number | string,
): boolean {
  const settings = readOffersSettings();
  if (!settings.offers_enabled || settings.offers_allow_manual_discount) return false;
  const row = (
    itemId !== undefined
      ? db
          .prepare('SELECT offer_discount_amount FROM order_items WHERE id = ? AND order_id = ?')
          .get(itemId, orderId)
      : db.prepare('SELECT offer_discount_amount FROM orders WHERE id = ?').get(orderId)
  ) as { offer_discount_amount: number | null } | undefined;
  return Number(row?.offer_discount_amount || 0) > 0;
}
