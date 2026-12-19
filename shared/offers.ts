// Offers engine: definitions plus a pure evaluator shared by the backend and the cart estimate.
// Money is integer minor units everywhere; every saving lands on a line as an allocation.

import { CHARGE_ID_PATTERN, MAX_CHARGE_ID_LENGTH, normalizeCurrencyDecimals } from './charges';
import type { ChargeOrderType } from './charges';
import {
  OfferValidationError,
  daysBetweenLocalDates,
  isScheduleActiveAt,
  normalizeLocalInstant,
  normalizeOfferSchedule,
} from './offer-schedule';
import type { OfferLocalInstant, OfferSchedule } from './offer-schedule';

export {
  OfferValidationError,
  isScheduleActiveAt,
  localInstantInTimezone,
  normalizeOfferSchedule,
} from './offer-schedule';
export type { OfferLocalInstant, OfferSchedule, OfferTimeWindow, Weekday } from './offer-schedule';

// ── Definitions ─────────────────────────────────────────────────────────────

export const OFFER_KINDS = [
  'item_discount',
  'buy_x_get_y',
  'multi_buy',
  'order_discount',
  'free_item',
  'charge_waiver',
  'combo',
  'cashback_boost',
] as const;
export type OfferKind = (typeof OFFER_KINDS)[number];

export const OFFER_ACTIVATIONS = ['auto', 'manual', 'coupon'] as const;
export type OfferActivation = (typeof OFFER_ACTIVATIONS)[number];

export const OFFER_ORDER_TYPES: readonly ChargeOrderType[] = [
  'dine_in',
  'takeaway',
  'delivery',
  'online',
];
export type OfferOrderType = ChargeOrderType;

export const OFFER_RESOLUTIONS = ['best_for_customer', 'priority'] as const;
export type OfferResolution = (typeof OFFER_RESOLUTIONS)[number];

export const OFFER_ID_PATTERN = /^[A-Za-z0-9_-]+$/;
export const MAX_OFFER_ID_LENGTH = 64;
export const MAX_OFFER_NAME_LENGTH = 80;
export const MAX_OFFER_LIST_ENTRIES = 500;
export const MAX_OFFER_LIST_ENTRY_LENGTH = 128;
export const MAX_OFFER_TIERS = 10;
export const MAX_COMBO_SLOTS = 8;
export const MAX_OFFER_GROUP_QTY = 1000;
export const MAX_OFFER_PRIORITY = 1000000;
export const MAX_OFFER_CHARGE_IDS = 20;
/** Upper bound for any money field, in major units of the tenant currency. */
export const MAX_OFFER_AMOUNT_MAJOR = 1000000000;

/** Which lines an offer looks at. Positive lists are a union; exclusions always win. */
export interface OfferTargets {
  productIds?: string[];
  variantIds?: string[];
  /** Matches a line whose `categoryPath` (own + ancestor ids) contains the id. */
  categoryIds?: string[];
  /** Lower-cased. */
  tags?: string[];
  excludeProductIds?: string[];
  excludeCategoryIds?: string[];
}

export interface OfferChannels {
  orderTypes?: OfferOrderType[];
  /** Lower-cased. Restricts which online-platform orders qualify. */
  onlinePlatforms?: string[];
  /** Orders that carry an online platform get no offer unless this is true. */
  includeOnlinePlatformOrders: boolean;
}

/** Every listed condition must hold. */
export interface OfferCustomerConditions {
  customerIds?: string[];
  /** Lower-cased; any one tag qualifies. */
  tags?: string[];
  firstOrder?: true;
  /** This order is visit number `paidVisitCount + 1`; qualifies when divisible by N. */
  everyNthVisit?: number;
  /** The line's local date is within N days either side of the birthday. */
  birthdayWithinDays?: number;
}

export interface OfferLimits {
  maxDiscountMinor?: number;
  /** Units for item_discount, groups for buy_x_get_y/multi_buy bundles/combo, else 1 per order. */
  maxApplicationsPerOrder?: number;
  /** Same unit as `maxApplicationsPerOrder`, across every order of one business day. */
  maxApplicationsPerDay?: number;
  minEligibleSubtotalMinor?: number;
}

export interface ItemDiscountParams {
  /** percent: value is a percentage; amount: minor units off per unit; fixed_price: minor-unit unit price. */
  mode: 'percent' | 'amount' | 'fixed_price';
  value: number;
  applyToAddons: boolean;
}

export type BuyXGetYReward =
  | { mode: 'free' }
  | { mode: 'percent'; value: number }
  | { mode: 'fixed_price'; value: number };

export interface BuyXGetYParams {
  buy: { targets: OfferTargets; qty: number };
  get: { targets: OfferTargets; qty: number; reward: BuyXGetYReward };
  maxApplications?: number;
}

/** bundle_price: `qty` units for `value` minor units, per group. percent: off every unit once `qty` are present. */
export interface MultiBuyTier {
  qty: number;
  mode: 'bundle_price' | 'percent';
  value: number;
}

export interface MultiBuyParams {
  targets: OfferTargets;
  /** Ascending by qty; every tier shares one mode. */
  tiers: MultiBuyTier[];
}

export interface OrderDiscountTier {
  minSubtotalMinor: number;
  value: number;
}

export interface OrderDiscountParams {
  mode: 'percent' | 'amount';
  /** Ascending by minSubtotalMinor. */
  tiers: OrderDiscountTier[];
  eligibleTargets?: OfferTargets;
  maxDiscountMinor?: number;
}

export interface FreeItemParams {
  minSubtotalMinor: number;
  reward: { targets: OfferTargets; qty: number };
}

export interface ChargeWaiverParams {
  chargeIds: string[];
  minSubtotalMinor?: number;
}

export interface ComboSlot {
  targets: OfferTargets;
  qty: number;
}

export interface ComboParams {
  slots: ComboSlot[];
  priceMinor: number;
}

export interface CashbackBoostParams {
  extraPercent: number;
}

export interface OfferParamsByKind {
  item_discount: ItemDiscountParams;
  buy_x_get_y: BuyXGetYParams;
  multi_buy: MultiBuyParams;
  order_discount: OrderDiscountParams;
  free_item: FreeItemParams;
  charge_waiver: ChargeWaiverParams;
  combo: ComboParams;
  cashback_boost: CashbackBoostParams;
}

export interface OfferCommon {
  id: string;
  revision: number;
  name: string;
  activation: OfferActivation;
  priority: number;
  combinable: boolean;
  schedule: OfferSchedule;
  /** Scope for every kind; kind-level targets narrow it further. Absent means every line. */
  targets?: OfferTargets;
  channels: OfferChannels;
  customer?: OfferCustomerConditions;
  /** Lower-cased payment method keys; compared with `context.paymentMethod`. */
  paymentMethods?: string[];
  limits: OfferLimits;
  /** Manual presets only: applying one needs a manager PIN. */
  requires_approval?: boolean;
}

export type OfferDefinition = {
  [K in OfferKind]: OfferCommon & { kind: K; params: OfferParamsByKind[K] };
}[OfferKind];

export type OfferDefinitionOf<K extends OfferKind> = Extract<OfferDefinition, { kind: K }>;

// ── Evaluation contracts ────────────────────────────────────────────────────

export interface OfferAllocation {
  offerId: string;
  revision: number;
  amountMinor: number;
  freeQty?: number;
}

export interface OfferLineInput {
  key: string;
  productId: string;
  variantId: string | null;
  categoryPath: string[];
  tags: string[];
  /** Fractional only for weighed lines. */
  qty: number;
  wholeUnits: boolean;
  unitGrossMinor: number;
  addonsGrossMinorPerUnit: number;
  priceOverridden: boolean;
  /** Floor for the line net, so a fixed inclusive levy never goes negative. */
  minNetMinor: number;
  /** The line's own pricing instant in store-local calendar time. */
  at: OfferLocalInstant;
  /** Present once the order has taken money: the line keeps these and gets no new offer. */
  frozenAllocations?: OfferAllocation[];
}

export interface OfferCustomer {
  id: string;
  tags: string[];
  paidVisitCount: number;
  /** `MM-DD`. */
  birthday?: string | null;
}

export interface OfferContext {
  orderType: string;
  onlinePlatform: string | null;
  customer: OfferCustomer | null;
  manualOfferIds: string[];
  couponOfferIds: string[];
  suppressedOfferIds: string[];
  paymentMethod?: string | null;
  /** Applications still allowed today per offer id; absent means unlimited. */
  usageRemaining?: Record<string, number>;
}

export interface EvaluateInput {
  definitions: OfferDefinition[];
  lines: OfferLineInput[];
  context: OfferContext;
  currencyDecimals: number;
  resolution: OfferResolution;
}

export interface EvaluatedOfferLine {
  key: string;
  offerDiscountMinor: number;
  allocations: OfferAllocation[];
}

export interface AppliedOffer {
  offerId: string;
  revision: number;
  name: string;
  kind: OfferKind;
  totalMinor: number;
  lineKeys: string[];
  /** Applications this evaluation claimed, in `maxApplicationsPerOrder` units; 0 when the offer
   *  is only carried on frozen lines. */
  applications: number;
}

export interface OfferWaivedCharge {
  chargeId: string;
  offerId: string;
}

export interface OfferCashbackBoost {
  lineKey: string;
  offerId: string;
  extraPercent: number;
}

export type OfferSuggestion =
  | { offerId: string; kind: 'add_qty'; needQty: number }
  | { offerId: string; kind: 'add_spend'; needAmountMinor: number }
  | { offerId: string; kind: 'make_combo'; needQty: number };

export type OfferNotAppliedReason =
  | 'not_selected'
  | 'suppressed'
  | 'order_type'
  | 'online_platform'
  | 'payment_method'
  | 'customer'
  | 'usage_exhausted'
  | 'order_frozen'
  | 'no_eligible_lines'
  | 'outside_schedule'
  | 'min_eligible_subtotal'
  | 'threshold_not_met'
  | 'no_saving'
  | 'superseded';

export interface EvaluateResult {
  lines: EvaluatedOfferLine[];
  applied: AppliedOffer[];
  offerWaivedChargeIds: OfferWaivedCharge[];
  cashbackBoosts: OfferCashbackBoost[];
  suggestions: OfferSuggestion[];
  notApplied: { offerId: string; reason: OfferNotAppliedReason }[];
}

// ── Validation ──────────────────────────────────────────────────────────────

function fail(field: string, message: string): never {
  throw new OfferValidationError(field, message);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isAbsent(value: unknown): boolean {
  return value === undefined || value === null || value === '';
}

function numeric(raw: unknown): number | null {
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null;
  if (typeof raw === 'string' && raw.trim() !== '') {
    const parsed = Number(raw);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function readInt(raw: unknown, field: string, min: number, max: number): number {
  const value = numeric(raw);
  if (value === null || !Number.isInteger(value) || value < min || value > max) {
    fail(field, `must be a whole number from ${min} to ${max}`);
  }
  return value;
}

function readOptionalInt(
  raw: unknown,
  field: string,
  min: number,
  max: number,
): number | undefined {
  return isAbsent(raw) ? undefined : readInt(raw, field, min, max);
}

function readPercent(raw: unknown, field: string): number {
  const value = numeric(raw);
  if (value === null || value <= 0 || value > 100) {
    fail(field, 'must be a percentage above 0 and at most 100');
  }
  const scaled = value * 10000;
  if (Math.abs(scaled - Math.round(scaled)) > 1e-6) {
    fail(field, 'must have at most 4 decimal places');
  }
  return Math.round(scaled) / 10000;
}

function readBoolean(raw: unknown, field: string, fallback: boolean): boolean {
  if (raw === undefined || raw === null) return fallback;
  if (typeof raw !== 'boolean') fail(field, 'must be true or false');
  return raw;
}

function readText(raw: unknown, field: string, maxLength: number): string {
  if (typeof raw !== 'string' || !raw.trim()) fail(field, 'is required');
  const text = raw.trim();
  if (text.length > maxLength) fail(field, `must be at most ${maxLength} characters`);
  return text;
}

function readOneOf<T extends string>(raw: unknown, field: string, allowed: readonly T[]): T {
  if (typeof raw !== 'string' || !allowed.includes(raw as T)) {
    fail(field, `must be one of ${allowed.join(', ')}`);
  }
  return raw as T;
}

function readStringList(
  raw: unknown,
  field: string,
  lowercase = false,
  pattern?: RegExp,
): string[] | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw)) fail(field, 'must be an array');
  if (raw.length > MAX_OFFER_LIST_ENTRIES) {
    fail(field, `must have at most ${MAX_OFFER_LIST_ENTRIES} entries`);
  }
  const seen = new Set<string>();
  raw.forEach((entry, index) => {
    const text =
      typeof entry === 'string' ? entry.trim() : typeof entry === 'number' ? String(entry) : '';
    if (!text || text.length > MAX_OFFER_LIST_ENTRY_LENGTH) {
      fail(
        `${field}[${index}]`,
        `must be a non-empty string of at most ${MAX_OFFER_LIST_ENTRY_LENGTH} characters`,
      );
    }
    const value = lowercase ? text.toLowerCase() : text;
    if (pattern && !pattern.test(value)) fail(`${field}[${index}]`, `must match ${pattern.source}`);
    seen.add(value);
  });
  return seen.size > 0 ? [...seen] : undefined;
}

function readRecord(raw: unknown, field: string): Record<string, unknown> {
  if (!isRecord(raw)) fail(field, 'must be an object');
  return raw;
}

const TARGET_LISTS = [
  'productIds',
  'variantIds',
  'categoryIds',
  'tags',
  'excludeProductIds',
  'excludeCategoryIds',
] as const;

function normalizeTargets(raw: unknown, field: string): OfferTargets {
  if (raw === undefined || raw === null) return {};
  const record = readRecord(raw, field);
  const targets: OfferTargets = {};
  for (const list of TARGET_LISTS) {
    const values = readStringList(record[list], `${field}.${list}`, list === 'tags');
    if (values) targets[list] = values;
  }
  return targets;
}

function normalizeChannels(raw: unknown, field: string): OfferChannels {
  const record = raw === undefined || raw === null ? {} : readRecord(raw, field);
  const channels: OfferChannels = {
    includeOnlinePlatformOrders: readBoolean(
      record.includeOnlinePlatformOrders,
      `${field}.includeOnlinePlatformOrders`,
      false,
    ),
  };
  if (record.orderTypes !== undefined && record.orderTypes !== null) {
    if (!Array.isArray(record.orderTypes)) fail(`${field}.orderTypes`, 'must be an array');
    const seen = new Set<OfferOrderType>();
    record.orderTypes.forEach((entry, index) =>
      seen.add(readOneOf(entry, `${field}.orderTypes[${index}]`, OFFER_ORDER_TYPES)),
    );
    if (seen.size > 0) channels.orderTypes = OFFER_ORDER_TYPES.filter((type) => seen.has(type));
  }
  const platforms = readStringList(record.onlinePlatforms, `${field}.onlinePlatforms`, true);
  if (platforms) channels.onlinePlatforms = platforms;
  return channels;
}

function normalizeCustomerConditions(
  raw: unknown,
  field: string,
): OfferCustomerConditions | undefined {
  if (raw === undefined || raw === null) return undefined;
  const record = readRecord(raw, field);
  const conditions: OfferCustomerConditions = {};
  const ids = readStringList(record.customerIds, `${field}.customerIds`);
  if (ids) conditions.customerIds = ids;
  const tags = readStringList(record.tags, `${field}.tags`, true);
  if (tags) conditions.tags = tags;
  if (readBoolean(record.firstOrder, `${field}.firstOrder`, false)) conditions.firstOrder = true;
  const nth = readOptionalInt(record.everyNthVisit, `${field}.everyNthVisit`, 2, 1000);
  if (nth !== undefined) conditions.everyNthVisit = nth;
  const birthday = readOptionalInt(record.birthdayWithinDays, `${field}.birthdayWithinDays`, 0, 31);
  if (birthday !== undefined) conditions.birthdayWithinDays = birthday;
  return Object.keys(conditions).length > 0 ? conditions : undefined;
}

function normalizeLimits(raw: unknown, field: string, maxMinor: number): OfferLimits {
  const record = raw === undefined || raw === null ? {} : readRecord(raw, field);
  const limits: OfferLimits = {};
  const maxDiscount = readOptionalInt(
    record.maxDiscountMinor,
    `${field}.maxDiscountMinor`,
    1,
    maxMinor,
  );
  if (maxDiscount !== undefined) limits.maxDiscountMinor = maxDiscount;
  const maxApplications = readOptionalInt(
    record.maxApplicationsPerOrder,
    `${field}.maxApplicationsPerOrder`,
    1,
    Number.MAX_SAFE_INTEGER,
  );
  if (maxApplications !== undefined) limits.maxApplicationsPerOrder = maxApplications;
  const maxPerDay = readOptionalInt(
    record.maxApplicationsPerDay,
    `${field}.maxApplicationsPerDay`,
    1,
    Number.MAX_SAFE_INTEGER,
  );
  if (maxPerDay !== undefined) limits.maxApplicationsPerDay = maxPerDay;
  const minSubtotal = readOptionalInt(
    record.minEligibleSubtotalMinor,
    `${field}.minEligibleSubtotalMinor`,
    0,
    maxMinor,
  );
  if (minSubtotal !== undefined) limits.minEligibleSubtotalMinor = minSubtotal;
  return limits;
}

function readGroupQty(raw: unknown, field: string, min = 1): number {
  return readInt(raw, field, min, MAX_OFFER_GROUP_QTY);
}

function normalizeItemDiscount(raw: Record<string, unknown>, maxMinor: number): ItemDiscountParams {
  const mode = readOneOf(raw.mode, 'params.mode', ['percent', 'amount', 'fixed_price'] as const);
  const value =
    mode === 'percent'
      ? readPercent(raw.value, 'params.value')
      : readInt(raw.value, 'params.value', mode === 'amount' ? 1 : 0, maxMinor);
  return {
    mode,
    value,
    applyToAddons: readBoolean(raw.applyToAddons, 'params.applyToAddons', false),
  };
}

function normalizeBuyXGetY(raw: Record<string, unknown>, maxMinor: number): BuyXGetYParams {
  const buy = readRecord(raw.buy, 'params.buy');
  const get = readRecord(raw.get, 'params.get');
  const reward = readRecord(get.reward, 'params.get.reward');
  const mode = readOneOf(reward.mode, 'params.get.reward.mode', [
    'free',
    'percent',
    'fixed_price',
  ] as const);
  const normalizedReward: BuyXGetYReward =
    mode === 'free'
      ? { mode }
      : mode === 'percent'
        ? { mode, value: readPercent(reward.value, 'params.get.reward.value') }
        : { mode, value: readInt(reward.value, 'params.get.reward.value', 0, maxMinor) };
  const params: BuyXGetYParams = {
    buy: {
      targets: normalizeTargets(buy.targets, 'params.buy.targets'),
      qty: readGroupQty(buy.qty, 'params.buy.qty'),
    },
    get: {
      targets: normalizeTargets(get.targets, 'params.get.targets'),
      qty: readGroupQty(get.qty, 'params.get.qty'),
      reward: normalizedReward,
    },
  };
  const maxApplications = readOptionalInt(
    raw.maxApplications,
    'params.maxApplications',
    1,
    Number.MAX_SAFE_INTEGER,
  );
  if (maxApplications !== undefined) params.maxApplications = maxApplications;
  return params;
}

function readTierList(raw: unknown, field: string): unknown[] {
  if (!Array.isArray(raw) || raw.length === 0) fail(field, 'must list at least one tier');
  if (raw.length > MAX_OFFER_TIERS) fail(field, `must have at most ${MAX_OFFER_TIERS} tiers`);
  return raw;
}

function normalizeMultiBuy(raw: Record<string, unknown>, maxMinor: number): MultiBuyParams {
  const tiers = readTierList(raw.tiers, 'params.tiers').map((entry, index): MultiBuyTier => {
    const field = `params.tiers[${index}]`;
    const tier = readRecord(entry, field);
    const mode = readOneOf(tier.mode, `${field}.mode`, ['bundle_price', 'percent'] as const);
    return {
      qty: readGroupQty(tier.qty, `${field}.qty`, mode === 'bundle_price' ? 2 : 1),
      mode,
      value:
        mode === 'percent'
          ? readPercent(tier.value, `${field}.value`)
          : readInt(tier.value, `${field}.value`, 0, maxMinor),
    };
  });
  if (tiers.some((tier) => tier.mode !== tiers[0].mode)) {
    fail('params.tiers', 'must all use the same mode');
  }
  tiers.sort((a, b) => a.qty - b.qty);
  if (tiers.some((tier, index) => index > 0 && tier.qty === tiers[index - 1].qty)) {
    fail('params.tiers', 'must not repeat a quantity');
  }
  return { targets: normalizeTargets(raw.targets, 'params.targets'), tiers };
}

function normalizeOrderDiscount(
  raw: Record<string, unknown>,
  maxMinor: number,
): OrderDiscountParams {
  const mode = readOneOf(raw.mode, 'params.mode', ['percent', 'amount'] as const);
  const tiers = readTierList(raw.tiers, 'params.tiers').map((entry, index) => {
    const field = `params.tiers[${index}]`;
    const tier = readRecord(entry, field);
    return {
      minSubtotalMinor: readInt(tier.minSubtotalMinor, `${field}.minSubtotalMinor`, 0, maxMinor),
      value:
        mode === 'percent'
          ? readPercent(tier.value, `${field}.value`)
          : readInt(tier.value, `${field}.value`, 1, maxMinor),
    };
  });
  tiers.sort((a, b) => a.minSubtotalMinor - b.minSubtotalMinor);
  if (tiers.some((t, i) => i > 0 && t.minSubtotalMinor === tiers[i - 1].minSubtotalMinor)) {
    fail('params.tiers', 'must not repeat a minimum subtotal');
  }
  const params: OrderDiscountParams = { mode, tiers };
  if (!isAbsent(raw.eligibleTargets)) {
    params.eligibleTargets = normalizeTargets(raw.eligibleTargets, 'params.eligibleTargets');
  }
  const maxDiscount = readOptionalInt(raw.maxDiscountMinor, 'params.maxDiscountMinor', 1, maxMinor);
  if (maxDiscount !== undefined) params.maxDiscountMinor = maxDiscount;
  return params;
}

function normalizeFreeItem(raw: Record<string, unknown>, maxMinor: number): FreeItemParams {
  const reward = readRecord(raw.reward, 'params.reward');
  return {
    minSubtotalMinor: readInt(raw.minSubtotalMinor, 'params.minSubtotalMinor', 0, maxMinor),
    reward: {
      targets: normalizeTargets(reward.targets, 'params.reward.targets'),
      qty: readGroupQty(reward.qty, 'params.reward.qty'),
    },
  };
}

function normalizeChargeWaiver(raw: Record<string, unknown>, maxMinor: number): ChargeWaiverParams {
  const chargeIds = readStringList(raw.chargeIds, 'params.chargeIds', true, CHARGE_ID_PATTERN);
  if (!chargeIds) fail('params.chargeIds', 'must list at least one charge');
  if (chargeIds.length > MAX_OFFER_CHARGE_IDS) {
    fail('params.chargeIds', `must have at most ${MAX_OFFER_CHARGE_IDS} entries`);
  }
  chargeIds.forEach((id, index) => {
    if (id.length > MAX_CHARGE_ID_LENGTH) {
      fail(`params.chargeIds[${index}]`, `must be at most ${MAX_CHARGE_ID_LENGTH} characters`);
    }
  });
  const params: ChargeWaiverParams = { chargeIds };
  const min = readOptionalInt(raw.minSubtotalMinor, 'params.minSubtotalMinor', 0, maxMinor);
  if (min !== undefined) params.minSubtotalMinor = min;
  return params;
}

function normalizeCombo(raw: Record<string, unknown>, maxMinor: number): ComboParams {
  if (!Array.isArray(raw.slots) || raw.slots.length === 0) {
    fail('params.slots', 'must list at least one slot');
  }
  if (raw.slots.length > MAX_COMBO_SLOTS) {
    fail('params.slots', `must have at most ${MAX_COMBO_SLOTS} slots`);
  }
  return {
    slots: raw.slots.map((entry, index) => {
      const field = `params.slots[${index}]`;
      const slot = readRecord(entry, field);
      return {
        targets: normalizeTargets(slot.targets, `${field}.targets`),
        qty: readGroupQty(slot.qty, `${field}.qty`),
      };
    }),
    priceMinor: readInt(raw.priceMinor, 'params.priceMinor', 0, maxMinor),
  };
}

function normalizeCashbackBoost(raw: Record<string, unknown>): CashbackBoostParams {
  return { extraPercent: readPercent(raw.extraPercent, 'params.extraPercent') };
}

function maxMinorUnits(currencyDecimals: number): number {
  return MAX_OFFER_AMOUNT_MAJOR * Math.pow(10, normalizeCurrencyDecimals(currencyDecimals));
}

/** Parses an untrusted definition (object or JSON); kind fields live under `params`, money in minor units.
 *  Throws `OfferValidationError` naming the offending field. */
export function normalizeOfferDefinition(raw: unknown, currencyDecimals: number): OfferDefinition {
  if (typeof raw === 'string') {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      fail('definition', 'must be valid JSON');
    }
    return normalizeOfferDefinition(parsed, currencyDecimals);
  }
  const record = readRecord(raw, 'definition');
  const maxMinor = maxMinorUnits(currencyDecimals);

  const id = readText(record.id, 'id', MAX_OFFER_ID_LENGTH);
  if (!OFFER_ID_PATTERN.test(id)) fail('id', `must match ${OFFER_ID_PATTERN.source}`);
  const kind = readOneOf(record.kind, 'kind', OFFER_KINDS);
  const common: OfferCommon = {
    id,
    revision: isAbsent(record.revision)
      ? 1
      : readInt(record.revision, 'revision', 1, Number.MAX_SAFE_INTEGER),
    name: readText(record.name, 'name', MAX_OFFER_NAME_LENGTH),
    activation: isAbsent(record.activation)
      ? 'auto'
      : readOneOf(record.activation, 'activation', OFFER_ACTIVATIONS),
    priority: isAbsent(record.priority)
      ? 0
      : readInt(record.priority, 'priority', -MAX_OFFER_PRIORITY, MAX_OFFER_PRIORITY),
    combinable: readBoolean(record.combinable, 'combinable', false),
    schedule: normalizeOfferSchedule(record.schedule, 'schedule'),
    channels: normalizeChannels(record.channels, 'channels'),
    limits: normalizeLimits(record.limits, 'limits', maxMinor),
  };
  if (!isAbsent(record.targets)) {
    const targets = normalizeTargets(record.targets, 'targets');
    if (Object.keys(targets).length > 0) common.targets = targets;
  }
  const customer = normalizeCustomerConditions(record.customer, 'customer');
  if (customer) common.customer = customer;
  const paymentMethods = readStringList(record.paymentMethods, 'paymentMethods', true);
  if (paymentMethods) common.paymentMethods = paymentMethods;
  if (
    readBoolean(record.requires_approval, 'requires_approval', false) &&
    common.activation === 'manual'
  ) {
    common.requires_approval = true;
  }

  const params = readRecord(record.params, 'params');
  switch (kind) {
    case 'item_discount':
      return { ...common, kind, params: normalizeItemDiscount(params, maxMinor) };
    case 'buy_x_get_y':
      return { ...common, kind, params: normalizeBuyXGetY(params, maxMinor) };
    case 'multi_buy':
      return { ...common, kind, params: normalizeMultiBuy(params, maxMinor) };
    case 'order_discount':
      return { ...common, kind, params: normalizeOrderDiscount(params, maxMinor) };
    case 'free_item':
      return { ...common, kind, params: normalizeFreeItem(params, maxMinor) };
    case 'charge_waiver':
      return { ...common, kind, params: normalizeChargeWaiver(params, maxMinor) };
    case 'combo':
      return { ...common, kind, params: normalizeCombo(params, maxMinor) };
    case 'cashback_boost':
      return { ...common, kind, params: normalizeCashbackBoost(params) };
  }
}

/** Reads a stored definition for evaluation; anything invalid reads as null. */
export function parseStoredOfferDefinition(
  raw: unknown,
  currencyDecimals: number,
): OfferDefinition | null {
  try {
    return normalizeOfferDefinition(raw, currencyDecimals);
  } catch {
    return null;
  }
}

// ── Integer arithmetic ──────────────────────────────────────────────────────

/** Exact floor quotient and remainder of a*b/c for non-negative integers. */
function mulDivMod(a: number, b: number, c: number): [number, number] {
  const product = a * b;
  if (Number.isSafeInteger(product)) {
    let quotient = Math.floor(product / c);
    let remainder = product - quotient * c;
    if (remainder < 0) {
      quotient -= 1;
      remainder += c;
    } else if (remainder >= c) {
      quotient += 1;
      remainder -= c;
    }
    return [quotient, remainder];
  }
  const big = BigInt(a) * BigInt(b);
  const divisor = BigInt(c);
  return [Number(big / divisor), Number(big % divisor)];
}

/** a*b/c rounded half up, for non-negative integers. */
function mulDivRound(a: number, b: number, c: number): number {
  const [quotient, remainder] = mulDivMod(a, b, c);
  return remainder * 2 >= c ? quotient + 1 : quotient;
}

function percentOf(amountMinor: number, percent: number): number {
  return mulDivRound(amountMinor, Math.round(percent * 10000), 1000000);
}

function sum(values: readonly number[]): number {
  let total = 0;
  for (const value of values) total += value;
  return total;
}

/** Splits `total` by `weights` without exceeding `caps`: largest remainder, ties to the earlier
 *  entry (entries arrive in line-key order). */
function allocate(total: number, weights: readonly number[], caps: readonly number[]): number[] {
  const result = weights.map(() => 0);
  let remaining = total;
  let active = weights
    .map((weight, index) => index)
    .filter((index) => weights[index] > 0 && caps[index] > 0);
  while (remaining > 0 && active.length > 0) {
    const weightSum = sum(active.map((index) => weights[index]));
    const shares = active.map((index) => mulDivMod(remaining, weights[index], weightSum));
    const saturated = active.filter((index, i) => shares[i][0] >= caps[index]);
    if (saturated.length > 0) {
      for (const index of saturated) {
        result[index] = caps[index];
        remaining -= caps[index];
      }
      active = active.filter((index) => !saturated.includes(index));
      continue;
    }
    let leftover = remaining;
    active.forEach((index, i) => {
      result[index] = shares[i][0];
      leftover -= shares[i][0];
    });
    const byRemainder = active
      .map((index, i) => ({ index, remainder: shares[i][1] }))
      .sort((a, b) => b.remainder - a.remainder || a.index - b.index);
    for (let i = 0; i < leftover; i++) result[byRemainder[i].index] += 1;
    break;
  }
  return result;
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function byPriority(a: OfferDefinition, b: OfferDefinition): number {
  return b.priority - a.priority || compareText(a.id, b.id);
}

// ── Working model ───────────────────────────────────────────────────────────

const QTY_SCALE = 10000;

interface WorkLine {
  input: OfferLineInput;
  key: string;
  /** Position in line-key order; every tie-break uses it. */
  order: number;
  whole: boolean;
  /** Whole units, or 1 for a weighed line. */
  pieces: number;
  /** Quantity per piece × QTY_SCALE. */
  measureScaled: number;
  pieceBase: number;
  pieceAddons: number;
  gross: number;
  capacity: number;
  frozen: boolean;
  offerable: boolean;
  categories: Set<string>;
  tags: Set<string>;
}

/** Line gross in minor units exactly as the engine prices it. */
export function offerLineGrossMinor(
  line: Pick<OfferLineInput, 'qty' | 'unitGrossMinor' | 'addonsGrossMinorPerUnit'>,
): number {
  const scaled = Math.round(line.qty * QTY_SCALE);
  return mulDivRound(line.unitGrossMinor + line.addonsGrossMinorPerUnit, scaled, QTY_SCALE);
}

function readMinor(raw: unknown, field: string): number {
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 0) {
    fail(field, 'must be a non-negative whole number of minor units');
  }
  return raw;
}

function readAllocations(raw: unknown, field: string): OfferAllocation[] {
  if (!Array.isArray(raw)) fail(field, 'must be an array');
  return raw.map((entry, index) => {
    const path = `${field}[${index}]`;
    const record = readRecord(entry, path);
    const allocation: OfferAllocation = {
      offerId: readText(record.offerId, `${path}.offerId`, MAX_OFFER_ID_LENGTH),
      revision: readInt(record.revision, `${path}.revision`, 1, Number.MAX_SAFE_INTEGER),
      amountMinor: readMinor(record.amountMinor, `${path}.amountMinor`),
    };
    if (!isAbsent(record.freeQty)) {
      allocation.freeQty = readInt(record.freeQty, `${path}.freeQty`, 0, Number.MAX_SAFE_INTEGER);
    }
    return allocation;
  });
}

function buildWorkLines(lines: readonly OfferLineInput[], maxMinor: number): WorkLine[] {
  if (!Array.isArray(lines)) fail('lines', 'must be an array');
  const seen = new Set<string>();
  const work = lines.map((input, index): WorkLine => {
    const field = `lines[${index}]`;
    const key = input.key;
    if (typeof key !== 'string' || key === '') fail(`${field}.key`, 'must be a non-empty string');
    if (seen.has(key)) fail(`${field}.key`, 'must be unique');
    seen.add(key);
    if (typeof input.productId !== 'string') fail(`${field}.productId`, 'must be a string');
    const qty = input.qty;
    if (typeof qty !== 'number' || !Number.isFinite(qty) || qty <= 0) {
      fail(`${field}.qty`, 'must be a positive number');
    }
    const scaled = Math.round(qty * QTY_SCALE);
    if (Math.abs(qty * QTY_SCALE - scaled) > 1e-6 || !Number.isSafeInteger(scaled)) {
      fail(`${field}.qty`, 'must have at most 4 decimal places');
    }
    const whole = input.wholeUnits === true;
    if (whole && !Number.isInteger(qty)) fail(`${field}.qty`, 'must be whole for wholeUnits lines');
    const unitGross = readMinor(input.unitGrossMinor, `${field}.unitGrossMinor`);
    const addons = readMinor(input.addonsGrossMinorPerUnit, `${field}.addonsGrossMinorPerUnit`);
    const minNet = readMinor(input.minNetMinor, `${field}.minNetMinor`);
    if (unitGross + addons > maxMinor) fail(`${field}.unitGrossMinor`, 'is out of range');
    normalizeLocalInstant(input.at, `${field}.at`);
    const gross = mulDivRound(unitGross + addons, scaled, QTY_SCALE);
    if (!Number.isSafeInteger(gross)) fail(`${field}.qty`, 'makes the line total out of range');
    const pieceBase = whole ? unitGross : mulDivRound(unitGross, scaled, QTY_SCALE);
    const frozen = input.frozenAllocations !== undefined && input.frozenAllocations !== null;
    if (frozen) readAllocations(input.frozenAllocations, `${field}.frozenAllocations`);
    return {
      input,
      key,
      order: 0,
      whole,
      pieces: whole ? qty : 1,
      measureScaled: whole ? QTY_SCALE : scaled,
      pieceBase,
      pieceAddons: whole ? addons : gross - pieceBase,
      gross,
      capacity: Math.max(0, gross - minNet),
      frozen,
      offerable: !frozen && input.priceOverridden !== true,
      categories: new Set<string>(Array.isArray(input.categoryPath) ? input.categoryPath : []),
      tags: new Set(
        (Array.isArray(input.tags) ? input.tags : []).map((tag: unknown) =>
          String(tag).trim().toLowerCase(),
        ),
      ),
    };
  });
  if (!Number.isSafeInteger(sum(work.map((line) => line.gross)))) {
    fail('lines', 'make the order total out of range');
  }
  work.sort((a, b) => compareText(a.key, b.key));
  work.forEach((line, index) => {
    line.order = index;
  });
  return work;
}

type LineMatcher = (line: Pick<WorkLine, 'input' | 'categories' | 'tags'>) => boolean;

function anyIn(values: Set<string>, wanted: Set<string>): boolean {
  for (const value of wanted) if (values.has(value)) return true;
  return false;
}

function toSet(values: string[] | undefined): Set<string> | null {
  return values && values.length > 0 ? new Set(values) : null;
}

function compileTargets(targets: OfferTargets | undefined): LineMatcher {
  if (!targets) return () => true;
  const products = toSet(targets.productIds);
  const variants = toSet(targets.variantIds);
  const categories = toSet(targets.categoryIds);
  const tags = toSet(targets.tags);
  const excludedProducts = toSet(targets.excludeProductIds);
  const excludedCategories = toSet(targets.excludeCategoryIds);
  const hasPositive = Boolean(products || variants || categories || tags);
  return (line) => {
    if (excludedProducts?.has(line.input.productId)) return false;
    if (excludedCategories && anyIn(line.categories, excludedCategories)) return false;
    if (!hasPositive) return true;
    return Boolean(
      products?.has(line.input.productId) ||
      (line.input.variantId !== null && variants?.has(line.input.variantId)) ||
      (categories && anyIn(line.categories, categories)) ||
      (tags && anyIn(line.tags, tags)),
    );
  };
}

function targetsSignature(targets: OfferTargets): string {
  return JSON.stringify(TARGET_LISTS.map((list) => [...(targets[list] ?? [])].sort()));
}

// Piece state: bitmask of stages whose combinable offers claimed it (0 = free), or LOCKED.
type Stage = 'item' | 'basket' | 'order';
const STAGE_BIT: Record<Stage, number> = { item: 1, basket: 2, order: 4 };
const LOCKED = 8;
const SHARED_MASKS = [0, 1, 2, 3, 4, 5, 6, 7];

/** Piece states an offer of this stage may claim. Basket offers never share units with each other. */
function claimableMasks(stage: Stage, combinable: boolean): number[] {
  if (!combinable) return [0];
  if (stage === 'order') return SHARED_MASKS;
  return SHARED_MASKS.filter((mask) => !hasStage(mask, stage));
}

function hasStage(mask: number, stage: Stage): boolean {
  return (mask & STAGE_BIT[stage]) !== 0;
}

function withStage(mask: number, stage: Stage): number {
  return hasStage(mask, stage) ? mask : mask + STAGE_BIT[stage];
}

interface LineAllocation {
  offer: OfferDefinition;
  amountMinor: number;
  freeQty: number;
}

interface State {
  count: number[][];
  disc: number[][];
  allocated: number[];
  allocations: Map<string, LineAllocation>[];
  applications: Map<string, number>;
  reasons: Map<string, OfferNotAppliedReason>;
  suggestions: Map<string, OfferSuggestion>;
}

function newState(lines: readonly WorkLine[]): State {
  return {
    count: lines.map((line) => {
      const counts = new Array<number>(LOCKED + 1).fill(0);
      counts[0] = line.offerable ? line.pieces : 0;
      return counts;
    }),
    disc: lines.map(() => new Array<number>(LOCKED + 1).fill(0)),
    allocated: lines.map(() => 0),
    allocations: lines.map(() => new Map<string, LineAllocation>()),
    applications: new Map(),
    reasons: new Map(),
    suggestions: new Map(),
  };
}

function countApplications(state: State, offerId: string, applications: number): void {
  state.applications.set(offerId, (state.applications.get(offerId) ?? 0) + applications);
}

function capacityLeft(state: State, line: WorkLine): number {
  return Math.max(0, line.capacity - state.allocated[line.order]);
}

/** Remaining value of the pieces in a state, without add-ons. */
function baseValue(state: State, line: WorkLine, mask: number): number {
  return Math.max(0, state.count[line.order][mask] * line.pieceBase - state.disc[line.order][mask]);
}

/** Remaining value of the pieces in a state, with add-ons. */
function grossValue(state: State, line: WorkLine, mask: number): number {
  const count = state.count[line.order][mask];
  return Math.max(0, count * (line.pieceBase + line.pieceAddons) - state.disc[line.order][mask]);
}

function unitBaseValue(state: State, line: WorkLine, mask: number): number {
  const count = state.count[line.order][mask];
  return count === 0 ? 0 : Math.floor(baseValue(state, line, mask) / count);
}

interface PieceTake {
  mask: number;
  count: number;
}

interface LineClaim {
  line: WorkLine;
  takes: PieceTake[];
  allocations: { offer: OfferDefinition; amountMinor: number; freeQty: number }[];
}

function commitClaim(state: State, claim: LineClaim, stage: Stage, combinable: boolean): void {
  const row = claim.line.order;
  const amount = sum(claim.allocations.map((allocation) => allocation.amountMinor));
  const pieces = sum(claim.takes.map((take) => take.count));
  let amountLeft = amount;
  claim.takes.forEach((take, index) => {
    const from = take.mask;
    const to = combinable ? withStage(from, stage) : LOCKED;
    const available = state.count[row][from];
    const moved =
      take.count >= available
        ? state.disc[row][from]
        : mulDivRound(state.disc[row][from], take.count, available);
    const share =
      index === claim.takes.length - 1 ? amountLeft : mulDivRound(amount, take.count, pieces);
    amountLeft -= share;
    state.count[row][from] -= take.count;
    state.disc[row][from] -= moved;
    state.count[row][to] += take.count;
    if (to !== LOCKED) state.disc[row][to] += moved + share;
  });
  state.allocated[row] += amount;
  for (const allocation of claim.allocations) {
    if (allocation.amountMinor <= 0) continue;
    const existing = state.allocations[row].get(allocation.offer.id);
    if (existing) {
      existing.amountMinor += allocation.amountMinor;
      existing.freeQty += allocation.freeQty;
    } else {
      state.allocations[row].set(allocation.offer.id, { ...allocation });
    }
  }
}

/** The first `count` pieces across `masks`, in mask order. */
function takeFirst(
  state: State,
  line: WorkLine,
  masks: readonly number[],
  count: number,
): PieceTake[] {
  const takes: PieceTake[] = [];
  let needed = count;
  for (const mask of masks) {
    if (needed <= 0) break;
    const take = Math.min(needed, state.count[line.order][mask]);
    if (take > 0) {
      takes.push({ mask, count: take });
      needed -= take;
    }
  }
  return takes;
}

function availablePieces(state: State, line: WorkLine, masks: readonly number[]): number {
  return sum(masks.map((mask) => state.count[line.order][mask]));
}

function takesBaseValue(state: State, line: WorkLine, takes: readonly PieceTake[]): number {
  let value = 0;
  for (const take of takes) {
    const available = state.count[line.order][take.mask];
    const full = baseValue(state, line, take.mask);
    value += take.count >= available ? full : mulDivMod(full, take.count, available)[0];
  }
  return value;
}

interface Engine {
  lines: WorkLine[];
  resolution: OfferResolution;
  /** Lines each offer may touch: offerable, in scope, in schedule, customer date rules. */
  eligible: Map<string, boolean[]>;
  usageCap(offer: OfferDefinition): number;
}

function offerLines(engine: Engine, offer: OfferDefinition): WorkLine[] {
  const eligible = engine.eligible.get(offer.id);
  return eligible ? engine.lines.filter((line) => eligible[line.order]) : [];
}

// ── Item stage ──────────────────────────────────────────────────────────────

type ItemOffer = OfferDefinitionOf<'item_discount'>;

function itemAmount(
  params: ItemDiscountParams,
  base: number,
  pieces: number,
  line: WorkLine,
): number {
  switch (params.mode) {
    case 'percent':
      return percentOf(base, params.value);
    case 'amount':
      return mulDivRound(params.value, line.measureScaled, QTY_SCALE) * pieces;
    case 'fixed_price':
      return Math.max(0, base - mulDivRound(params.value, line.measureScaled, QTY_SCALE) * pieces);
  }
}

interface ItemOption {
  offers: ItemOffer[];
  pieces: number[];
  amounts: number[];
  masks: number[];
  total: number;
}

/** Stacked offers apply in turn, each to what the earlier ones left. */
function itemOption(
  state: State,
  line: WorkLine,
  offers: ItemOffer[],
  pieces: number[],
  masks: number[],
): ItemOption {
  const amounts: number[] = [];
  offers.forEach((offer, i) => {
    const count = pieces[i];
    if (count <= 0) {
      amounts.push(0);
      return;
    }
    const takes = takeFirst(state, line, masks, count);
    let base = takesBaseValue(state, line, takes);
    if (offer.params.applyToAddons) base += line.pieceAddons * count;
    for (let j = 0; j < i; j++) {
      if (pieces[j] > 0) base -= mulDivRound(amounts[j], Math.min(pieces[j], count), pieces[j]);
    }
    base = Math.max(0, base);
    amounts.push(Math.min(base, itemAmount(offer.params, base, count, line)));
  });
  let excess = sum(amounts) - capacityLeft(state, line);
  for (let i = amounts.length - 1; i >= 0 && excess > 0; i--) {
    const cut = Math.min(amounts[i], excess);
    amounts[i] -= cut;
    excess -= cut;
  }
  return { offers, pieces, amounts, masks, total: sum(amounts) };
}

function chooseItemOption(
  singles: ItemOption[],
  stack: ItemOption | null,
  resolution: OfferResolution,
): ItemOption | null {
  const positive = singles.filter((option) => option.total > 0);
  if (positive.length === 0 && !(stack && stack.total > 0)) return null;
  if (resolution === 'priority') {
    positive.sort((a, b) => byPriority(a.offers[0], b.offers[0]));
    const top = positive[0];
    if (!top) return stack;
    return top.offers[0].combinable && stack && stack.total > 0 ? stack : top;
  }
  const options = stack && stack.total > 0 ? [...positive, stack] : positive;
  options.sort(
    (a, b) =>
      b.total - a.total ||
      byPriority(a.offers[0], b.offers[0]) ||
      a.offers.length - b.offers.length,
  );
  return options[0];
}

function runItemStage(engine: Engine, state: State, offers: ItemOffer[]): void {
  if (offers.length === 0) return;
  const budgets = new Map(offers.map((offer) => [offer.id, engine.usageCap(offer)]));
  const everPositive = new Set<string>();
  const blocked = new Set<string>();
  const ordered = engine.lines
    .filter((line) => line.offerable)
    .sort(
      (a, b) => b.pieceBase + b.pieceAddons - (a.pieceBase + a.pieceAddons) || a.order - b.order,
    );
  const decisions: { line: WorkLine; option: ItemOption }[] = [];
  const exclusiveMasks = claimableMasks('item', false);
  const sharedMasks = claimableMasks('item', true);

  for (const line of ordered) {
    const candidates = offers.filter(
      (offer) => engine.eligible.get(offer.id)?.[line.order] && (budgets.get(offer.id) ?? 0) > 0,
    );
    if (candidates.length === 0) continue;
    const sharedAvailable = availablePieces(state, line, sharedMasks);
    const piecesFor = (offer: ItemOffer, available: number) =>
      Math.min(available, budgets.get(offer.id) ?? 0);
    const singles = candidates.map((offer) => {
      const masks = offer.combinable ? sharedMasks : exclusiveMasks;
      const available = availablePieces(state, line, masks);
      if (available < line.pieces) blocked.add(offer.id);
      return itemOption(state, line, [offer], [piecesFor(offer, available)], masks);
    });
    singles.forEach((option) => {
      if (option.total > 0) everPositive.add(option.offers[0].id);
    });
    const combinable = candidates.filter((offer) => offer.combinable).sort(byPriority);
    const stack =
      combinable.length >= 2
        ? itemOption(
            state,
            line,
            combinable,
            combinable.map((offer) => piecesFor(offer, sharedAvailable)),
            sharedMasks,
          )
        : null;
    const chosen = chooseItemOption(singles, stack, engine.resolution);
    if (!chosen) continue;
    decisions.push({ line, option: chosen });
    chosen.offers.forEach((offer, i) => {
      if (chosen.amounts[i] > 0)
        budgets.set(offer.id, (budgets.get(offer.id) ?? 0) - chosen.pieces[i]);
    });
  }

  decisions.sort((a, b) => a.line.order - b.line.order);
  for (const offer of offers) {
    const cap = offer.limits.maxDiscountMinor;
    if (cap === undefined) continue;
    const entries = decisions
      .map((decision) => ({ decision, index: decision.option.offers.indexOf(offer) }))
      .filter((entry) => entry.index >= 0);
    const amounts = entries.map((entry) => entry.decision.option.amounts[entry.index]);
    if (sum(amounts) <= cap) continue;
    const capped = allocate(cap, amounts, amounts);
    entries.forEach((entry, i) => {
      entry.decision.option.amounts[entry.index] = capped[i];
    });
  }

  const applied = new Set<string>();
  for (const { line, option } of decisions) {
    const live = option.offers
      .map((offer, i) => ({ offer, pieces: option.pieces[i], amountMinor: option.amounts[i] }))
      .filter((entry) => entry.amountMinor > 0);
    if (live.length === 0) continue;
    const pieces = Math.max(...live.map((entry) => entry.pieces));
    commitClaim(
      state,
      {
        line,
        takes: takeFirst(state, line, option.masks, pieces),
        allocations: live.map((entry) => ({
          offer: entry.offer,
          amountMinor: entry.amountMinor,
          freeQty: 0,
        })),
      },
      'item',
      live.every((entry) => entry.offer.combinable),
    );
    live.forEach((entry) => {
      applied.add(entry.offer.id);
      countApplications(state, entry.offer.id, entry.pieces);
    });
  }
  for (const offer of offers) {
    if (!applied.has(offer.id)) {
      const lost = everPositive.has(offer.id) || blocked.has(offer.id);
      state.reasons.set(offer.id, lost ? 'superseded' : 'no_saving');
    }
  }
}

// ── Basket and order stages ─────────────────────────────────────────────────

interface Plan {
  offer: OfferDefinition;
  saving: number;
  applications: number;
  claims: LineClaim[];
  suggestion?: OfferSuggestion;
  reason?: OfferNotAppliedReason;
}

interface Lot {
  line: WorkLine;
  mask: number;
  count: number;
  unitValue: number;
}

function wholeLots(
  engine: Engine,
  state: State,
  offer: OfferDefinition,
  masks: readonly number[],
  match: LineMatcher,
): Lot[] {
  const lots: Lot[] = [];
  for (const line of offerLines(engine, offer)) {
    if (!line.whole || !match(line)) continue;
    for (const mask of masks) {
      const count = state.count[line.order][mask];
      if (count > 0) lots.push({ line, mask, count, unitValue: unitBaseValue(state, line, mask) });
    }
  }
  return lots;
}

function emptyPlan(
  offer: OfferDefinition,
  reason: OfferNotAppliedReason,
  suggestion?: OfferSuggestion,
): Plan {
  return { offer, saving: 0, applications: 0, claims: [], reason, suggestion };
}

function cappedSaving(offer: OfferDefinition, saving: number, extraCap?: number): number {
  let capped = saving;
  if (offer.limits.maxDiscountMinor !== undefined) {
    capped = Math.min(capped, offer.limits.maxDiscountMinor);
  }
  if (extraCap !== undefined) capped = Math.min(capped, extraCap);
  return capped;
}

/** Spreads a basket saving across every participating line, by the value each contributed. */
function spreadPlan(
  state: State,
  offer: OfferDefinition,
  takes: { lot: Lot; count: number; free: number }[],
  saving: number,
  applications: number,
  suggestion?: OfferSuggestion,
): Plan {
  const byLine = new Map<
    number,
    { line: WorkLine; takes: PieceTake[]; weight: number; free: number }
  >();
  for (const take of takes) {
    if (take.count <= 0) continue;
    const entry = byLine.get(take.lot.line.order) ?? {
      line: take.lot.line,
      takes: [],
      weight: 0,
      free: 0,
    };
    entry.takes.push({ mask: take.lot.mask, count: take.count });
    entry.weight += take.lot.unitValue * take.count;
    entry.free += take.free;
    byLine.set(take.lot.line.order, entry);
  }
  const entries = [...byLine.values()].sort((a, b) => a.line.order - b.line.order);
  const amounts = allocate(
    cappedSaving(offer, saving),
    entries.map((entry) => entry.weight),
    entries.map((entry) => capacityLeft(state, entry.line)),
  );
  const total = sum(amounts);
  if (total <= 0) return emptyPlan(offer, 'no_saving', suggestion);
  return {
    offer,
    saving: total,
    applications,
    suggestion,
    claims: entries.map((entry, i) => ({
      line: entry.line,
      takes: entry.takes,
      allocations: [{ offer, amountMinor: amounts[i], freeQty: entry.free }],
    })),
  };
}

function planBuyXGetY(engine: Engine, state: State, offer: OfferDefinitionOf<'buy_x_get_y'>): Plan {
  const { buy, get } = offer.params;
  const inBuy = compileTargets(buy.targets);
  const inGet = compileTargets(get.targets);
  const lots = wholeLots(
    engine,
    state,
    offer,
    claimableMasks('basket', offer.combinable),
    (line) => inBuy(line) || inGet(line),
  ).map((lot) => ({ ...lot, buy: inBuy(lot.line), get: inGet(lot.line), used: 0 }));
  let onlyBuy = 0;
  let onlyGet = 0;
  let both = 0;
  for (const lot of lots) {
    if (lot.buy && lot.get) both += lot.count;
    else if (lot.buy) onlyBuy += lot.count;
    else onlyGet += lot.count;
  }
  const X = buy.qty;
  const Y = get.qty;
  const maxGroups = (a: number, b: number, c: number) =>
    Math.min(Math.floor((a + c) / X), Math.floor((b + c) / Y), Math.floor((a + b + c) / (X + Y)));
  const cap = Math.min(engine.usageCap(offer), offer.params.maxApplications ?? Infinity);
  const groups = Math.min(maxGroups(onlyBuy, onlyGet, both), cap);

  let suggestion: OfferSuggestion | undefined;
  if (groups < cap) {
    const sameSets = targetsSignature(buy.targets) === targetsSignature(get.targets);
    const bumps = sameSets
      ? [[0, 0, 1]]
      : both > 0
        ? [
            [1, 0, 0],
            [0, 1, 0],
            [0, 0, 1],
          ]
        : [
            [1, 0, 0],
            [0, 1, 0],
          ];
    const unlocks = bumps.some(
      ([a, b, c]) => maxGroups(onlyBuy + a, onlyGet + b, both + c) > groups,
    );
    if (unlocks) suggestion = { offerId: offer.id, kind: 'add_qty', needQty: 1 };
  }
  if (groups === 0) return emptyPlan(offer, 'threshold_not_met', suggestion);

  // Cheapest eligible units are rewarded first, leaving enough units to qualify.
  const takes: { lot: Lot; count: number; free: number }[] = [];
  const reward = get.reward;
  let rewardNeeded = groups * Y;
  let sharedForRewards = onlyBuy + both - groups * X;
  let saving = 0;
  const rewardLots = lots
    .filter((lot) => lot.get)
    .sort((a, b) => a.unitValue - b.unitValue || a.line.order - b.line.order || a.mask - b.mask);
  for (const lot of rewardLots) {
    if (rewardNeeded === 0) break;
    let take = Math.min(lot.count, rewardNeeded);
    if (lot.buy) {
      take = Math.min(take, sharedForRewards);
      sharedForRewards -= take;
    }
    if (take <= 0) continue;
    lot.used += take;
    rewardNeeded -= take;
    const value = lot.unitValue * take;
    saving +=
      reward.mode === 'free'
        ? value
        : reward.mode === 'percent'
          ? percentOf(value, reward.value)
          : Math.max(0, lot.unitValue - reward.value) * take;
    takes.push({ lot, count: take, free: reward.mode === 'free' ? take : 0 });
  }
  let qualifyNeeded = groups * X;
  const qualifyLots = lots
    .filter((lot) => lot.buy)
    .sort((a, b) => b.unitValue - a.unitValue || a.line.order - b.line.order || a.mask - b.mask);
  for (const lot of qualifyLots) {
    if (qualifyNeeded === 0) break;
    const take = Math.min(lot.count - lot.used, qualifyNeeded);
    if (take <= 0) continue;
    lot.used += take;
    qualifyNeeded -= take;
    takes.push({ lot, count: take, free: 0 });
  }
  return spreadPlan(state, offer, takes, saving, groups, suggestion);
}

interface SlotLot extends Lot {
  slots: boolean[];
  membership: number;
}

interface SlotSearch {
  lots: SlotLot[];
  qtys: number[];
  /** Slot processing order: most constrained first. */
  slotOrder: number[];
  /** Per slot, eligible lot indices by preference: fewest other slots, then most valuable. */
  preference: number[][];
}

function slotSearch(lots: SlotLot[], qtys: number[]): SlotSearch {
  const eligibleUnits = qtys.map((_, s) =>
    sum(lots.filter((lot) => lot.slots[s]).map((lot) => lot.count)),
  );
  return {
    lots,
    qtys,
    slotOrder: qtys.map((_, s) => s).sort((a, b) => eligibleUnits[a] - eligibleUnits[b] || a - b),
    preference: qtys.map((_, s) =>
      lots
        .map((lot, index) => index)
        .filter((index) => lots[index].slots[s])
        .sort(
          (a, b) =>
            lots[a].membership - lots[b].membership ||
            lots[b].unitValue - lots[a].unitValue ||
            lots[a].line.order - lots[b].line.order ||
            lots[a].mask - lots[b].mask,
        ),
    ),
  };
}

/** Units per lot used by `groups` groups, or null when they do not fit. */
function assignSlots(search: SlotSearch, available: number[], groups: number): number[] | null {
  const remaining = available.slice();
  const used = available.map(() => 0);
  for (const slot of search.slotOrder) {
    let needed = groups * search.qtys[slot];
    for (const index of search.preference[slot]) {
      if (needed === 0) break;
      const take = Math.min(remaining[index], needed);
      remaining[index] -= take;
      used[index] += take;
      needed -= take;
    }
    if (needed > 0) return null;
  }
  return used;
}

function usedValue(search: SlotSearch, used: number[]): number {
  return sum(used.map((count, index) => count * search.lots[index].unitValue));
}

/** Most groups worth forming at `price` each; binary searches keep it independent of quantity. */
function bestGroupCount(
  search: SlotSearch,
  available: number[],
  price: number,
  cap: number,
): { groups: number; used: number[]; feasible: number } {
  const upper = Math.min(
    cap,
    ...search.qtys.map((qty, s) =>
      Math.floor(sum(search.lots.map((lot, index) => (lot.slots[s] ? available[index] : 0))) / qty),
    ),
  );
  let lo = 0;
  let hi = Math.max(0, upper);
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (assignSlots(search, available, mid)) lo = mid;
    else hi = mid - 1;
  }
  const feasible = lo;
  const saving = (groups: number) => {
    if (groups === 0) return 0;
    const used = assignSlots(search, available, groups);
    return used ? usedValue(search, used) - groups * price : -Infinity;
  };
  lo = 0;
  hi = feasible;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (saving(mid) - saving(mid - 1) > 0) lo = mid;
    else hi = mid - 1;
  }
  return {
    groups: lo,
    used:
      lo > 0
        ? (assignSlots(search, available, lo) ?? available.map(() => 0))
        : available.map(() => 0),
    feasible,
  };
}

function slotLots(lots: Lot[], matchers: LineMatcher[]): SlotLot[] {
  return lots.map((lot) => {
    const slots = matchers.map((match) => match(lot.line));
    return { ...lot, slots, membership: slots.filter(Boolean).length };
  });
}

function planMultiBuy(engine: Engine, state: State, offer: OfferDefinitionOf<'multi_buy'>): Plan {
  const { targets, tiers } = offer.params;
  const lots = wholeLots(
    engine,
    state,
    offer,
    claimableMasks('basket', offer.combinable),
    compileTargets(targets),
  );
  const units = sum(lots.map((lot) => lot.count));
  const cap = engine.usageCap(offer);
  const addOne: OfferSuggestion = { offerId: offer.id, kind: 'add_qty', needQty: 1 };

  if (tiers[0].mode === 'percent') {
    const reached = tiers.filter((tier) => tier.qty <= units);
    const tier = reached[reached.length - 1];
    const next = tiers.find((tier) => tier.qty > units);
    const suggestion = units > 0 && next && next.qty - units === 1 ? addOne : undefined;
    if (!tier) return emptyPlan(offer, 'threshold_not_met', suggestion);
    const value = sum(lots.map((lot) => lot.unitValue * lot.count));
    return spreadPlan(
      state,
      offer,
      lots.map((lot) => ({ lot, count: lot.count, free: 0 })),
      percentOf(value, tier.value),
      1,
      suggestion,
    );
  }

  const search = slotSearch(slotLots(lots, [() => true]), [0]);
  let available = lots.map((lot) => lot.count);
  const taken = lots.map(() => 0);
  let groupsTotal = 0;
  let saving = 0;
  for (const tier of [...tiers].reverse()) {
    search.qtys[0] = tier.qty;
    const best = bestGroupCount(search, available, tier.value, cap - groupsTotal);
    if (best.groups === 0) continue;
    groupsTotal += best.groups;
    saving += usedValue(search, best.used) - best.groups * tier.value;
    best.used.forEach((count, index) => {
      taken[index] += count;
    });
    available = available.map((count, index) => count - best.used[index]);
  }
  const bundled = (count: number) => {
    let left = count;
    let inBundles = 0;
    for (const tier of [...tiers].reverse()) {
      const groups = Math.floor(left / tier.qty);
      inBundles += groups * tier.qty;
      left -= groups * tier.qty;
    }
    return inBundles;
  };
  const suggestion =
    units > 0 && groupsTotal < cap && bundled(units + 1) > bundled(units) ? addOne : undefined;
  if (groupsTotal === 0) {
    return emptyPlan(offer, units >= tiers[0].qty ? 'no_saving' : 'threshold_not_met', suggestion);
  }
  return spreadPlan(
    state,
    offer,
    lots.map((lot, index) => ({ lot, count: taken[index], free: 0 })),
    saving,
    groupsTotal,
    suggestion,
  );
}

function planCombo(engine: Engine, state: State, offer: OfferDefinitionOf<'combo'>): Plan {
  const { slots, priceMinor } = offer.params;
  const matchers = slots.map((slot) => compileTargets(slot.targets));
  const lots = slotLots(
    wholeLots(engine, state, offer, claimableMasks('basket', offer.combinable), (line) =>
      matchers.some((match) => match(line)),
    ),
    matchers,
  );
  const search = slotSearch(
    lots,
    slots.map((slot) => slot.qty),
  );
  const available = lots.map((lot) => lot.count);
  const cap = engine.usageCap(offer);
  const best = bestGroupCount(search, available, priceMinor, cap);

  let suggestion: OfferSuggestion | undefined;
  const leftover = available.map((count, index) => count - best.used[index]);
  if (best.groups < cap && sum(leftover) > 0) {
    const shortBy = slots.map((slot, s) =>
      Math.max(0, slot.qty - sum(lots.map((lot, index) => (lot.slots[s] ? leftover[index] : 0)))),
    );
    const short = shortBy.filter((need) => need > 0);
    if (short.length === 1) {
      suggestion =
        slots.length > 1
          ? { offerId: offer.id, kind: 'make_combo', needQty: short[0] }
          : short[0] === 1
            ? { offerId: offer.id, kind: 'add_qty', needQty: 1 }
            : undefined;
    }
  }
  if (best.groups === 0) {
    return emptyPlan(offer, best.feasible > 0 ? 'no_saving' : 'threshold_not_met', suggestion);
  }
  return spreadPlan(
    state,
    offer,
    lots.map((lot, index) => ({ lot, count: best.used[index], free: 0 })),
    usedValue(search, best.used) - best.groups * priceMinor,
    best.groups,
    suggestion,
  );
}

interface OrderBase {
  line: WorkLine;
  masks: number[];
  value: number;
}

function orderBases(
  engine: Engine,
  state: State,
  offer: OfferDefinition,
  match: LineMatcher,
): OrderBase[] {
  const masks = claimableMasks('order', offer.combinable);
  return offerLines(engine, offer)
    .filter(match)
    .map((line) => ({
      line,
      masks: masks.filter((mask) => state.count[line.order][mask] > 0),
      value: sum(masks.map((mask) => grossValue(state, line, mask))),
    }))
    .filter((base) => base.masks.length > 0);
}

function spendSuggestion(
  offer: OfferDefinition,
  subtotal: number,
  threshold: number | undefined,
): OfferSuggestion | undefined {
  return subtotal > 0 && threshold !== undefined && threshold > subtotal
    ? { offerId: offer.id, kind: 'add_spend', needAmountMinor: threshold - subtotal }
    : undefined;
}

function proRataPlan(
  state: State,
  offer: OfferDefinition,
  bases: OrderBase[],
  discount: number,
  freeQty: Map<number, number>,
  suggestion?: OfferSuggestion,
): Plan {
  const amounts = allocate(
    discount,
    bases.map((base) => base.value),
    bases.map((base) => Math.min(base.value, capacityLeft(state, base.line))),
  );
  const total = sum(amounts);
  if (total <= 0) return emptyPlan(offer, 'no_saving', suggestion);
  return {
    offer,
    saving: total,
    applications: 1,
    suggestion,
    claims: bases.map((base, i) => ({
      line: base.line,
      takes: base.masks.map((mask) => ({ mask, count: state.count[base.line.order][mask] })),
      allocations: [{ offer, amountMinor: amounts[i], freeQty: freeQty.get(base.line.order) ?? 0 }],
    })),
  };
}

function planOrderDiscount(
  engine: Engine,
  state: State,
  offer: OfferDefinitionOf<'order_discount'>,
): Plan {
  const { params } = offer;
  const bases = orderBases(engine, state, offer, compileTargets(params.eligibleTargets));
  const subtotal = sum(bases.map((base) => base.value));
  const minimum = offer.limits.minEligibleSubtotalMinor ?? 0;
  const reached =
    subtotal >= minimum ? params.tiers.filter((t) => t.minSubtotalMinor <= subtotal) : [];
  const tier = reached[reached.length - 1];
  const nextThreshold =
    subtotal < minimum
      ? Math.max(minimum, params.tiers[0].minSubtotalMinor)
      : params.tiers.find((t) => t.minSubtotalMinor > subtotal)?.minSubtotalMinor;
  const suggestion = spendSuggestion(offer, subtotal, nextThreshold);
  if (!tier) return emptyPlan(offer, 'threshold_not_met', suggestion);
  const discount =
    params.mode === 'percent' ? percentOf(subtotal, tier.value) : Math.min(tier.value, subtotal);
  return proRataPlan(
    state,
    offer,
    bases,
    cappedSaving(offer, discount, params.maxDiscountMinor),
    new Map(),
    suggestion,
  );
}

function planFreeItem(engine: Engine, state: State, offer: OfferDefinitionOf<'free_item'>): Plan {
  const { params } = offer;
  const bases = orderBases(engine, state, offer, () => true);
  const rewardLots = wholeLots(
    engine,
    state,
    offer,
    claimableMasks('order', offer.combinable),
    compileTargets(params.reward.targets),
  ).sort((a, b) => a.unitValue - b.unitValue || a.line.order - b.line.order || a.mask - b.mask);
  let rewardNeeded = params.reward.qty;
  let rewardValue = 0;
  let rewardGross = 0;
  const freeQty = new Map<number, number>();
  for (const lot of rewardLots) {
    if (rewardNeeded === 0) break;
    const take = Math.min(lot.count, rewardNeeded);
    rewardNeeded -= take;
    rewardValue += lot.unitValue * take;
    rewardGross += (lot.unitValue + lot.line.pieceAddons) * take;
    freeQty.set(lot.line.order, (freeQty.get(lot.line.order) ?? 0) + take);
  }
  const subtotal = Math.max(0, sum(bases.map((base) => base.value)) - rewardGross);
  const minimum = Math.max(params.minSubtotalMinor, offer.limits.minEligibleSubtotalMinor ?? 0);
  if (subtotal < minimum) {
    return emptyPlan(offer, 'threshold_not_met', spendSuggestion(offer, subtotal, minimum));
  }
  const missing = params.reward.qty - sum([...freeQty.values()]);
  const suggestion: OfferSuggestion | undefined =
    missing > 0 ? { offerId: offer.id, kind: 'add_qty', needQty: missing } : undefined;
  if (rewardValue === 0) return emptyPlan(offer, 'threshold_not_met', suggestion);
  return proRataPlan(state, offer, bases, cappedSaving(offer, rewardValue), freeQty, suggestion);
}

type GreedyKind = 'buy_x_get_y' | 'multi_buy' | 'combo' | 'order_discount' | 'free_item';

const PLANNERS: {
  [K in GreedyKind]: (engine: Engine, state: State, offer: OfferDefinitionOf<K>) => Plan;
} = {
  buy_x_get_y: planBuyXGetY,
  multi_buy: planMultiBuy,
  combo: planCombo,
  order_discount: planOrderDiscount,
  free_item: planFreeItem,
};

type GreedyOffer = OfferDefinitionOf<GreedyKind>;

function planOffer(engine: Engine, state: State, offer: GreedyOffer): Plan {
  const planner = PLANNERS[offer.kind] as (e: Engine, s: State, o: GreedyOffer) => Plan;
  return planner(engine, state, offer);
}

/** Greedy: the best plan claims its units first, then the rest re-plan on what is left. */
function runGreedyStage(engine: Engine, state: State, offers: GreedyOffer[], stage: Stage): void {
  let remaining = offers.slice();
  const initiallyUseful = new Set<string>();
  let first = true;
  const latest = new Map<string, Plan>();
  while (remaining.length > 0) {
    const plans = remaining.map((offer) => planOffer(engine, state, offer));
    plans.forEach((plan) => {
      latest.set(plan.offer.id, plan);
      if (first && plan.saving > 0) initiallyUseful.add(plan.offer.id);
    });
    first = false;
    const useful = plans.filter((plan) => plan.saving > 0);
    if (useful.length === 0) break;
    useful.sort((a, b) =>
      engine.resolution === 'priority'
        ? byPriority(a.offer, b.offer) || b.saving - a.saving
        : b.saving - a.saving || byPriority(a.offer, b.offer),
    );
    const chosen = useful[0];
    for (const claim of chosen.claims) commitClaim(state, claim, stage, chosen.offer.combinable);
    countApplications(state, chosen.offer.id, chosen.applications);
    if (chosen.suggestion) state.suggestions.set(chosen.offer.id, chosen.suggestion);
    remaining = remaining.filter((offer) => offer.id !== chosen.offer.id);
  }
  for (const offer of remaining) {
    const plan = latest.get(offer.id);
    if (plan?.suggestion) state.suggestions.set(offer.id, plan.suggestion);
    const reason = plan?.reason ?? 'threshold_not_met';
    const lost =
      initiallyUseful.has(offer.id) ||
      (reason === 'threshold_not_met' && unitsClaimedElsewhere(engine, state, offer, stage));
    state.reasons.set(offer.id, lost ? 'superseded' : reason);
  }
}

function unitsClaimedElsewhere(
  engine: Engine,
  state: State,
  offer: OfferDefinition,
  stage: Stage,
): boolean {
  const masks = claimableMasks(stage, offer.combinable);
  return offerLines(engine, offer).some(
    (line) =>
      (line.whole || stage === 'order') && availablePieces(state, line, masks) < line.pieces,
  );
}

// ── Eligibility ─────────────────────────────────────────────────────────────

type StageGroup = 'item' | 'basket' | 'order' | 'charge' | 'cashback';

const STAGE_OF_KIND: Record<OfferKind, StageGroup> = {
  item_discount: 'item',
  buy_x_get_y: 'basket',
  multi_buy: 'basket',
  combo: 'basket',
  order_discount: 'order',
  free_item: 'order',
  charge_waiver: 'charge',
  cashback_boost: 'cashback',
};

function lowerTrim(value: unknown): string {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

function customerQualifies(
  conditions: OfferCustomerConditions | undefined,
  customer: OfferCustomer | null,
): boolean {
  if (!conditions) return true;
  if (!customer) return false;
  if (conditions.customerIds && !conditions.customerIds.includes(customer.id)) return false;
  if (conditions.tags) {
    const tags = new Set(customer.tags.map(lowerTrim));
    if (!conditions.tags.some((tag) => tags.has(tag))) return false;
  }
  if (conditions.firstOrder && customer.paidVisitCount !== 0) return false;
  if (conditions.everyNthVisit && (customer.paidVisitCount + 1) % conditions.everyNthVisit !== 0) {
    return false;
  }
  if (conditions.birthdayWithinDays !== undefined && !customer.birthday) return false;
  return true;
}

const BIRTHDAY_RE = /^(\d{2})-(\d{2})$/;

function birthdayDistance(birthday: string, localDate: string): number {
  const match = BIRTHDAY_RE.exec(birthday);
  if (!match) return Infinity;
  const month = Number(match[1]);
  const day = Number(match[2]);
  const year = Number(localDate.slice(0, 4));
  let best = Infinity;
  for (const candidateYear of [year - 1, year, year + 1]) {
    const leap = new Date(Date.UTC(candidateYear, 1, 29)).getUTCMonth() === 1;
    const effectiveDay = month === 2 && day === 29 && !leap ? 28 : day;
    const date = `${candidateYear}-${String(month).padStart(2, '0')}-${String(effectiveDay).padStart(2, '0')}`;
    try {
      best = Math.min(best, Math.abs(daysBetweenLocalDates(localDate, date)));
    } catch {
      return Infinity;
    }
  }
  return best;
}

function onDateForCustomer(
  conditions: OfferCustomerConditions | undefined,
  customer: OfferCustomer | null,
  at: OfferLocalInstant,
): boolean {
  if (!conditions || conditions.birthdayWithinDays === undefined) return true;
  if (!customer?.birthday) return false;
  return birthdayDistance(customer.birthday, at.localDate) <= conditions.birthdayWithinDays;
}

function gateReason(
  offer: OfferDefinition,
  context: OfferContext,
  sets: { manual: Set<string>; coupon: Set<string>; suppressed: Set<string> },
  usageCap: number,
  frozenOrder: boolean,
): OfferNotAppliedReason | null {
  if (offer.activation === 'manual' && !sets.manual.has(offer.id)) return 'not_selected';
  if (offer.activation === 'coupon' && !sets.coupon.has(offer.id)) return 'not_selected';
  if (sets.suppressed.has(offer.id)) return 'suppressed';
  const { channels } = offer;
  if (channels.orderTypes && !channels.orderTypes.includes(context.orderType as OfferOrderType)) {
    return 'order_type';
  }
  const platform = lowerTrim(context.onlinePlatform);
  if (platform) {
    if (!channels.includeOnlinePlatformOrders) return 'online_platform';
    if (channels.onlinePlatforms && !channels.onlinePlatforms.includes(platform)) {
      return 'online_platform';
    }
  }
  if (offer.paymentMethods) {
    const method = lowerTrim(context.paymentMethod);
    if (!method || !offer.paymentMethods.includes(method)) return 'payment_method';
  }
  if (!customerQualifies(offer.customer, context.customer)) return 'customer';
  if (usageCap <= 0) return 'usage_exhausted';
  const stage = STAGE_OF_KIND[offer.kind];
  if (frozenOrder && (stage === 'basket' || stage === 'order')) return 'order_frozen';
  return null;
}

/** Ids of the offers whose targets, schedule and birthday window cover a line at `at`. Line
 *  eligibility is the only place the engine reads the pricing instant, so a line priced at either
 *  of two instants with the same set gets the same result. */
export function offerIdsTimedForLine(
  definitions: readonly OfferDefinition[],
  line: Pick<OfferLineInput, 'productId' | 'variantId' | 'categoryPath' | 'tags'>,
  at: OfferLocalInstant,
  customer: OfferCustomer | null = null,
): string[] {
  const subject = {
    input: line as OfferLineInput,
    categories: new Set(line.categoryPath),
    tags: new Set(line.tags.map((tag) => String(tag).trim().toLowerCase())),
  };
  return definitions
    .filter(
      (offer) =>
        compileTargets(offer.targets)(subject) &&
        isScheduleActiveAt(offer.schedule, at) &&
        onDateForCustomer(offer.customer, customer, at),
    )
    .map((offer) => offer.id)
    .sort(compareText);
}

/** Line eligibility and, when nothing qualifies, the most specific reason. */
function lineEligibility(
  offer: OfferDefinition,
  lines: readonly WorkLine[],
  context: OfferContext,
  includeFrozen: boolean,
): { eligible: boolean[]; reason: OfferNotAppliedReason | null } {
  const inScope = compileTargets(offer.targets);
  let scoped = false;
  let timed = false;
  const eligible = lines.map((line) => {
    const usable = line.offerable || (includeFrozen && line.frozen && !line.input.priceOverridden);
    if (!usable || !inScope(line)) return false;
    scoped = true;
    if (!isScheduleActiveAt(offer.schedule, line.input.at)) return false;
    timed = true;
    return onDateForCustomer(offer.customer, context.customer, line.input.at);
  });
  if (eligible.some(Boolean)) return { eligible, reason: null };
  return {
    eligible,
    reason: !scoped ? 'no_eligible_lines' : !timed ? 'outside_schedule' : 'customer',
  };
}

function readContextIds(raw: unknown, field: string): Set<string> {
  if (raw === undefined || raw === null) return new Set();
  if (!Array.isArray(raw)) fail(field, 'must be an array');
  return new Set(raw.map((id) => String(id)));
}

function validateContext(context: OfferContext): void {
  readRecord(context, 'context');
  if (typeof context.orderType !== 'string') fail('context.orderType', 'must be a string');
  if (context.customer !== null && context.customer !== undefined) {
    const customer = readRecord(context.customer, 'context.customer');
    if (typeof customer.id !== 'string') fail('context.customer.id', 'must be a string');
    if (!Array.isArray(customer.tags)) fail('context.customer.tags', 'must be an array');
    readInt(customer.paidVisitCount, 'context.customer.paidVisitCount', 0, Number.MAX_SAFE_INTEGER);
    if (!isAbsent(customer.birthday)) {
      const match = BIRTHDAY_RE.exec(String(customer.birthday));
      const month = match ? Number(match[1]) : 0;
      const day = match ? Number(match[2]) : 0;
      const maxDay = new Date(Date.UTC(2024, month, 0)).getUTCDate();
      if (!match || month < 1 || month > 12 || day < 1 || day > maxDay) {
        fail('context.customer.birthday', 'must be MM-DD');
      }
    }
  }
  if (context.usageRemaining !== undefined && context.usageRemaining !== null) {
    const usage = readRecord(context.usageRemaining, 'context.usageRemaining');
    for (const [id, value] of Object.entries(usage)) {
      readInt(value, `context.usageRemaining.${id}`, 0, Number.MAX_SAFE_INTEGER);
    }
  }
}

// ── Charge waivers and cashback ─────────────────────────────────────────────

function lineNetAfterOffers(state: State, line: WorkLine): number {
  if (line.frozen) {
    return line.gross - sum((line.input.frozenAllocations ?? []).map((a) => a.amountMinor));
  }
  return line.gross - state.allocated[line.order];
}

function chooseCashback(
  candidates: OfferDefinitionOf<'cashback_boost'>[],
  resolution: OfferResolution,
): OfferDefinitionOf<'cashback_boost'>[] {
  const combinable = candidates.filter((offer) => offer.combinable).sort(byPriority);
  if (resolution === 'priority') {
    const top = [...candidates].sort(byPriority)[0];
    return top.combinable ? combinable : [top];
  }
  const best = [...candidates].sort(
    (a, b) => b.params.extraPercent - a.params.extraPercent || byPriority(a, b),
  )[0];
  const stackTotal = sum(combinable.map((offer) => offer.params.extraPercent));
  return combinable.length >= 2 && stackTotal > best.params.extraPercent ? combinable : [best];
}

// ── Evaluation ──────────────────────────────────────────────────────────────

function totalSaving(state: State): number {
  return sum(state.allocated);
}

/** Applies offers to order lines; the same input gives the same output whatever the input order.
 *  Stages: eligibility, item, basket (both orders tried for best_for_customer), order, charges, cashback. */
export function evaluateOffers(input: EvaluateInput): EvaluateResult {
  const maxMinor = maxMinorUnits(input.currencyDecimals);
  const resolution = readOneOf(input.resolution, 'resolution', OFFER_RESOLUTIONS);
  validateContext(input.context);
  const context = input.context;
  const lines = buildWorkLines(input.lines, maxMinor);
  if (!Array.isArray(input.definitions)) fail('definitions', 'must be an array');
  const definitions = [...input.definitions].sort(byPriority);
  const byId = new Map<string, OfferDefinition>();
  definitions.forEach((offer, index) => {
    if (byId.has(offer.id)) fail(`definitions[${index}].id`, `duplicate offer id ${offer.id}`);
    byId.set(offer.id, offer);
  });
  input.lines.forEach((line, index) => {
    (line.frozenAllocations ?? []).forEach((allocation, j) => {
      if (!byId.has(allocation.offerId)) {
        fail(`lines[${index}].frozenAllocations[${j}].offerId`, 'has no matching definition');
      }
    });
  });

  const sets = {
    manual: readContextIds(context.manualOfferIds, 'context.manualOfferIds'),
    coupon: readContextIds(context.couponOfferIds, 'context.couponOfferIds'),
    suppressed: readContextIds(context.suppressedOfferIds, 'context.suppressedOfferIds'),
  };
  const usageCap = (offer: OfferDefinition) =>
    Math.min(
      offer.limits.maxApplicationsPerOrder ?? Infinity,
      context.usageRemaining?.[offer.id] ?? Infinity,
    );
  const frozenOrder = lines.some((line) => line.frozen);
  const gateReasons = new Map<string, OfferNotAppliedReason>();
  const suggestions = new Map<string, OfferSuggestion>();
  const eligible = new Map<string, boolean[]>();
  const live: Record<StageGroup, OfferDefinition[]> = {
    item: [],
    basket: [],
    order: [],
    charge: [],
    cashback: [],
  };

  for (const offer of definitions) {
    const gate = gateReason(offer, context, sets, usageCap(offer), frozenOrder);
    if (gate) {
      gateReasons.set(offer.id, gate);
      continue;
    }
    const stage = STAGE_OF_KIND[offer.kind];
    const lineCheck = lineEligibility(offer, lines, context, stage === 'charge');
    if (lineCheck.reason) {
      gateReasons.set(offer.id, lineCheck.reason);
      continue;
    }
    const minimum = offer.limits.minEligibleSubtotalMinor;
    if (minimum !== undefined && (stage === 'item' || stage === 'basket' || stage === 'cashback')) {
      const gross = sum(lines.filter((line) => lineCheck.eligible[line.order]).map((l) => l.gross));
      if (gross < minimum) {
        gateReasons.set(offer.id, 'min_eligible_subtotal');
        const hint = spendSuggestion(offer, gross, minimum);
        if (hint) suggestions.set(offer.id, hint);
        continue;
      }
    }
    eligible.set(offer.id, lineCheck.eligible);
    live[stage].push(offer);
  }

  const engine: Engine = { lines, resolution, eligible, usageCap };
  const itemOffers = live.item as ItemOffer[];
  const basketOffers = live.basket as GreedyOffer[];
  const orderOffers = live.order as GreedyOffer[];
  const runScenario = (basketFirst: boolean): State => {
    const state = newState(lines);
    if (basketFirst) runGreedyStage(engine, state, basketOffers, 'basket');
    runItemStage(engine, state, itemOffers);
    if (!basketFirst) runGreedyStage(engine, state, basketOffers, 'basket');
    runGreedyStage(engine, state, orderOffers, 'order');
    return state;
  };
  let state = runScenario(false);
  if (itemOffers.length > 0 && basketOffers.length > 0) {
    if (resolution === 'best_for_customer') {
      const basketFirst = runScenario(true);
      if (totalSaving(basketFirst) > totalSaving(state)) state = basketFirst;
    } else if (basketOffers[0].priority > itemOffers[0].priority) {
      state = runScenario(true);
    }
  }

  const offerWaivedChargeIds: OfferWaivedCharge[] = [];
  const waiverOffers = new Set<string>();
  for (const offer of live.charge as OfferDefinitionOf<'charge_waiver'>[]) {
    const eligibleLines = lines.filter((line) => eligible.get(offer.id)?.[line.order]);
    const subtotal = sum(eligibleLines.map((line) => lineNetAfterOffers(state, line)));
    const minimum = Math.max(
      offer.params.minSubtotalMinor ?? 0,
      offer.limits.minEligibleSubtotalMinor ?? 0,
    );
    if (subtotal < minimum) {
      state.reasons.set(offer.id, 'threshold_not_met');
      const hint = spendSuggestion(offer, subtotal, minimum);
      if (hint) suggestions.set(offer.id, hint);
      continue;
    }
    const fresh = offer.params.chargeIds.filter(
      (chargeId) => !offerWaivedChargeIds.some((waived) => waived.chargeId === chargeId),
    );
    if (fresh.length === 0) {
      state.reasons.set(offer.id, 'superseded');
      continue;
    }
    fresh.forEach((chargeId) => offerWaivedChargeIds.push({ chargeId, offerId: offer.id }));
    waiverOffers.add(offer.id);
  }

  const cashbackBoosts: OfferCashbackBoost[] = [];
  const boostLines = new Map<string, Set<number>>();
  const cashbackOffers = live.cashback as OfferDefinitionOf<'cashback_boost'>[];
  for (const line of lines) {
    const candidates = cashbackOffers.filter((offer) => eligible.get(offer.id)?.[line.order]);
    if (candidates.length === 0) continue;
    for (const offer of chooseCashback(candidates, resolution)) {
      cashbackBoosts.push({
        lineKey: line.key,
        offerId: offer.id,
        extraPercent: offer.params.extraPercent,
      });
      const keys = boostLines.get(offer.id) ?? new Set<number>();
      keys.add(line.order);
      boostLines.set(offer.id, keys);
    }
  }
  for (const offer of cashbackOffers) {
    if (!boostLines.has(offer.id)) state.reasons.set(offer.id, 'superseded');
  }

  const appliedTotals = new Map<string, { total: number; lines: Set<number> }>();
  const credit = (offerId: string, line: WorkLine, amount: number) => {
    const entry = appliedTotals.get(offerId) ?? { total: 0, lines: new Set<number>() };
    entry.total += amount;
    entry.lines.add(line.order);
    appliedTotals.set(offerId, entry);
  };
  const lineResults = new Map<string, EvaluatedOfferLine>();
  for (const line of lines) {
    let allocations: OfferAllocation[];
    if (line.frozen) {
      allocations = (line.input.frozenAllocations ?? []).map((allocation) => ({ ...allocation }));
    } else {
      allocations = [...state.allocations[line.order].values()]
        .filter((allocation) => allocation.amountMinor > 0)
        .map((allocation) => {
          const result: OfferAllocation = {
            offerId: allocation.offer.id,
            revision: allocation.offer.revision,
            amountMinor: allocation.amountMinor,
          };
          if (allocation.freeQty > 0) result.freeQty = allocation.freeQty;
          return result;
        });
    }
    allocations.forEach((allocation) => credit(allocation.offerId, line, allocation.amountMinor));
    lineResults.set(line.key, {
      key: line.key,
      offerDiscountMinor: sum(allocations.map((allocation) => allocation.amountMinor)),
      allocations,
    });
  }

  const applied: AppliedOffer[] = [];
  const notApplied: EvaluateResult['notApplied'] = [];
  for (const offer of definitions) {
    const totals = appliedTotals.get(offer.id);
    const boosted = boostLines.get(offer.id);
    if (totals || boosted || waiverOffers.has(offer.id)) {
      const orders = [...(totals?.lines ?? []), ...(boosted ?? [])];
      applied.push({
        offerId: offer.id,
        revision: offer.revision,
        name: offer.name,
        kind: offer.kind,
        totalMinor: totals?.total ?? 0,
        lineKeys: [...new Set(orders)].sort((a, b) => a - b).map((order) => lines[order].key),
        applications:
          boosted || waiverOffers.has(offer.id) ? 1 : (state.applications.get(offer.id) ?? 0),
      });
    } else {
      notApplied.push({
        offerId: offer.id,
        reason: gateReasons.get(offer.id) ?? state.reasons.get(offer.id) ?? 'superseded',
      });
    }
  }
  for (const [offerId, suggestion] of state.suggestions) {
    if (!suggestions.has(offerId)) suggestions.set(offerId, suggestion);
  }

  return {
    lines: input.lines.map((line) => lineResults.get(line.key) as EvaluatedOfferLine),
    applied,
    offerWaivedChargeIds,
    cashbackBoosts,
    suggestions: definitions
      .filter((offer) => suggestions.has(offer.id))
      .map((offer) => suggestions.get(offer.id) as OfferSuggestion),
    notApplied,
  };
}
