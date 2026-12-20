/**
 * Offers as the cart sees them: the selections a cashier makes, the request the quote endpoint
 * takes, the instant local estimate from the shared engine, and the view every screen renders.
 * Amounts in the view are stored currency units, like every other cart amount.
 */
import type { CartOrderType } from '@/store/cart';
import { offerSelectionsPayload, type OfferSelections } from '@/lib/offer-selections';
import type { Category, Product } from '@/lib/types';
import { cartItemToOrderItem, type OrderItemSource } from '@/lib/cart-order-item';
import { cartLineUnitPrice } from '@/lib/cart-price';
import { isTerminalItemStatus } from '../../../shared/order-item-status';
import {
  evaluateOffers,
  isScheduleActiveAt,
  offerCurrencyDecimals,
  offerLineGrossMinor,
  parseStoredOfferDefinition,
  type ActiveOffersResponse,
  type OfferDefinition,
  type OfferKind,
  type OfferLineInput,
  type OfferLocalInstant,
} from '@/lib/offers';

// ── Quote (POST /api/offers/quote) ──────────────────────────────────────────

export interface OfferQuoteLine {
  index: number;
  gross: number;
  offer_discount: number;
  net: number;
  offers: { offer_id: string; name: string; amount: number }[];
}

export type OfferSuggestionKind = 'add_qty' | 'add_spend' | 'make_combo';

export interface OfferQuote {
  lines: OfferQuoteLine[];
  applied: { offer_id: string; name: string; kind: OfferKind; amount: number }[];
  suggestions: {
    offer_id: string;
    name: string;
    kind: OfferSuggestionKind;
    need_qty: number;
    need_amount: number;
  }[];
  rejected_coupons: { code: string; reason: string }[];
  subtotal: number;
  offer_discount: number;
  tax: number;
  total: number;
  order_total_before_manual_minor: number;
  server_now: string;
}

export interface OfferCartInput {
  items: readonly OrderItemSource[];
  orderType: CartOrderType;
  onlinePlatform: string;
  customerId: number | string | null;
  /** A reserved dine-in table prices for its guest when no customer is picked. */
  tableId?: number | string | null;
  waivedChargeIds: readonly string[];
  optedInChargeIds: readonly string[];
  selections: OfferSelections;
}

function onlinePlatformOf(orderType: CartOrderType, onlinePlatform: string): string | null {
  const trimmed = onlinePlatform.trim();
  return orderType === 'online' && trimmed ? trimmed : null;
}

/** The quote body: the same item shape as `POST /api/orders`, plus offer selections. */
export function buildQuoteRequest(input: OfferCartInput) {
  return {
    type: input.orderType,
    online_platform: onlinePlatformOf(input.orderType, input.onlinePlatform),
    customer_id: input.customerId ?? null,
    ...(input.tableId ? { table_id: input.tableId } : {}),
    items: input.items.map(cartItemToOrderItem),
    waived_charge_ids: [...input.waivedChargeIds],
    opted_in_charge_ids: [...input.optedInChargeIds],
    offer_selections: offerSelectionsPayload(input.selections),
  };
}

// ── The view every screen renders ───────────────────────────────────────────

export interface LineOfferView {
  offerId: string;
  name: string;
  amount: number;
}

export interface CartLineOffers {
  gross: number;
  discount: number;
  offers: LineOfferView[];
}

export interface AppliedOfferView {
  offerId: string;
  name: string;
  kind: OfferKind;
  amount: number;
}

export interface OfferSuggestionView {
  offerId: string;
  name: string;
  kind: OfferSuggestionKind;
  needQty: number;
  needAmount: number;
}

export interface CartOffersResult {
  source: 'estimate' | 'quote';
  /** One entry per cart line, in cart order. */
  lines: CartLineOffers[];
  applied: AppliedOfferView[];
  offerDiscount: number;
  suggestions: OfferSuggestionView[];
  rejectedCoupons: { code: string; reason: string }[];
  /** The prepaid guard value; only a quote carries it. */
  orderTotalBeforeManualMinor: number | null;
}

export function quoteToCartOffers(quote: OfferQuote, lineCount: number): CartOffersResult {
  const lines: CartLineOffers[] = Array.from({ length: lineCount }, () => ({
    gross: 0,
    discount: 0,
    offers: [],
  }));
  for (const line of quote.lines ?? []) {
    if (!Number.isInteger(line.index) || line.index < 0 || line.index >= lineCount) continue;
    lines[line.index] = {
      gross: Number(line.gross) || 0,
      discount: Number(line.offer_discount) || 0,
      offers: (line.offers ?? []).map((offer) => ({
        offerId: offer.offer_id,
        name: offer.name,
        amount: Number(offer.amount) || 0,
      })),
    };
  }
  return {
    source: 'quote',
    lines,
    applied: (quote.applied ?? []).map((offer) => ({
      offerId: offer.offer_id,
      name: offer.name,
      kind: offer.kind,
      amount: Number(offer.amount) || 0,
    })),
    offerDiscount: Number(quote.offer_discount) || 0,
    suggestions: (quote.suggestions ?? []).map((suggestion) => ({
      offerId: suggestion.offer_id,
      name: suggestion.name,
      kind: suggestion.kind,
      needQty: Number(suggestion.need_qty) || 0,
      needAmount: Number(suggestion.need_amount) || 0,
    })),
    rejectedCoupons: quote.rejected_coupons ?? [],
    orderTotalBeforeManualMinor: Number.isFinite(quote.order_total_before_manual_minor)
      ? quote.order_total_before_manual_minor
      : null,
  };
}

/** The offers each line showed when the order was sent, for `shown_offer_ids_by_line`. */
export function shownOfferIdsByLine(result: CartOffersResult | null): string[][] {
  return result ? result.lines.map((line) => line.offers.map((offer) => offer.offerId)) : [];
}

// ── Local estimate from the shared engine ───────────────────────────────────

const normalizedCache = new WeakMap<object, Map<number, OfferDefinition[]>>();

/** The cached definitions, normalized for the engine; an invalid one is dropped. */
export function normalizedActiveDefinitions(
  active: Pick<ActiveOffersResponse, 'definitions'>,
  decimals: number,
): OfferDefinition[] {
  let byDecimals = normalizedCache.get(active.definitions);
  if (!byDecimals) {
    byDecimals = new Map();
    normalizedCache.set(active.definitions, byDecimals);
  }
  let definitions = byDecimals.get(decimals);
  if (!definitions) {
    definitions = active.definitions
      .map((definition) => parseStoredOfferDefinition(definition, decimals))
      .filter((definition): definition is OfferDefinition => definition !== null);
    byDecimals.set(decimals, definitions);
  }
  return definitions;
}

/** Own category id followed by its ancestors, as the engine's `categoryPath` expects. */
export function categoryPathOf(categoryId: string | null, categories: readonly Category[]) {
  const parents = new Map(categories.map((category) => [category.id, category.parent_id]));
  const path: string[] = [];
  let current = categoryId;
  while (current && !path.includes(current)) {
    path.push(current);
    current = parents.get(current) ?? null;
  }
  return path;
}

function toMinor(amount: number, decimals: number): number {
  const minor = Math.round((Number(amount) || 0) * Math.pow(10, decimals));
  return Math.max(0, minor);
}

function fromMinor(minor: number, decimals: number): number {
  return minor / Math.pow(10, decimals);
}

interface EngineLineSource {
  product: Pick<Product, 'id' | 'category_id' | 'tags' | 'allow_fractional_quantity' | 'price'>;
  variant?: OrderItemSource['variant'];
  quantity: number;
  addons: OrderItemSource['addons'];
  price_override?: OrderItemSource['price_override'];
}

function engineLine(
  source: EngineLineSource,
  key: string,
  options: {
    categories: readonly Category[];
    decimals: number;
    at: OfferLocalInstant;
    onlinePlatformSelected: boolean;
  },
): OfferLineInput {
  const qty = Math.round((Number(source.quantity) || 0) * 10000) / 10000;
  const addonsPerUnit = (source.addons || []).reduce(
    (sum, addon) => sum + (Number(addon.price) || 0) * (Number(addon.quantity) || 1),
    0,
  );
  return {
    key,
    productId: String(source.product.id),
    variantId: source.variant?.id ? String(source.variant.id) : null,
    categoryPath: categoryPathOf(source.product.category_id, options.categories),
    tags: (source.product.tags ?? []).map((tag) => String(tag).toLowerCase()),
    qty,
    wholeUnits: !source.product.allow_fractional_quantity && Number.isInteger(qty),
    unitGrossMinor: toMinor(
      cartLineUnitPrice(source, options.onlinePlatformSelected),
      options.decimals,
    ),
    addonsGrossMinorPerUnit: toMinor(addonsPerUnit, options.decimals),
    priceOverridden: Boolean(source.price_override),
    minNetMinor: 0,
    at: options.at,
  };
}

export interface EstimateContext {
  active: ActiveOffersResponse;
  categories: readonly Category[];
  currency: string;
  at: OfferLocalInstant;
}

/** The engine's answer for this cart right now; null when there is nothing it can estimate. */
export function estimateCartOffers(
  input: Pick<OfferCartInput, 'items' | 'orderType' | 'onlinePlatform' | 'selections'>,
  context: EstimateContext,
): CartOffersResult | null {
  if (!context.active.enabled) return null;
  const decimals = offerCurrencyDecimals(context.currency);
  const definitions = normalizedActiveDefinitions(context.active, decimals);
  const platform = onlinePlatformOf(input.orderType, input.onlinePlatform);
  const lineOptions = {
    categories: context.categories,
    decimals,
    at: context.at,
    onlinePlatformSelected: platform !== null,
  };
  const lines = input.items.map((item, index) => engineLine(item, String(index), lineOptions));
  try {
    const result = evaluateOffers({
      definitions,
      lines,
      context: {
        orderType: input.orderType,
        onlinePlatform: platform ? platform.toLowerCase() : null,
        customer: null,
        manualOfferIds: input.selections.manualOfferIds,
        couponOfferIds: [],
        suppressedOfferIds: input.selections.suppressedOfferIds,
      },
      currencyDecimals: decimals,
      resolution: context.active.resolution,
    });
    const names = new Map(definitions.map((definition) => [definition.id, definition.name]));
    return {
      source: 'estimate',
      lines: result.lines.map((line, index) => ({
        gross: fromMinor(offerLineGrossMinor(lines[index]), decimals),
        discount: fromMinor(line.offerDiscountMinor, decimals),
        offers: line.allocations.map((allocation) => ({
          offerId: allocation.offerId,
          name: names.get(allocation.offerId) ?? '',
          amount: fromMinor(allocation.amountMinor, decimals),
        })),
      })),
      applied: result.applied
        .filter((offer) => offer.totalMinor > 0)
        .map((offer) => ({
          offerId: offer.offerId,
          name: offer.name,
          kind: offer.kind,
          amount: fromMinor(offer.totalMinor, decimals),
        })),
      offerDiscount: fromMinor(
        result.lines.reduce((sum, line) => sum + line.offerDiscountMinor, 0),
        decimals,
      ),
      suggestions: result.suggestions.map((suggestion) => ({
        offerId: suggestion.offerId,
        name: names.get(suggestion.offerId) ?? '',
        kind: suggestion.kind,
        needQty: 'needQty' in suggestion ? suggestion.needQty : 0,
        needAmount:
          'needAmountMinor' in suggestion ? fromMinor(suggestion.needAmountMinor, decimals) : 0,
      })),
      rejectedCoupons: [],
      orderTotalBeforeManualMinor: null,
    };
  } catch {
    // The quote still answers; an engine refusal only costs the instant estimate.
    return null;
  }
}

// ── Grid badges ─────────────────────────────────────────────────────────────

export interface ProductOfferBadge {
  offerId: string;
  name: string;
  mode: 'percent' | 'amount' | 'fixed_price';
  /** Percent for `percent`, stored amount off for `amount`, unused for `fixed_price`. */
  value: number;
  /** One unit's price after the offer, in stored units. */
  offerPrice: number;
  /** `HH:MM` the current window closes, when it has one. */
  until: string | null;
}

function windowEnd(definition: OfferDefinition, at: OfferLocalInstant): string | null {
  for (const window of definition.schedule.windows) {
    if (isScheduleActiveAt({ ...definition.schedule, windows: [window] }, at)) return window.end;
  }
  return null;
}

/**
 * Automatic item offers live for each product right now, priced on one unit at the product price.
 * Per-order limits are dropped so every card is judged on its own.
 */
export function productOfferBadges(
  products: readonly Product[],
  context: EstimateContext & { orderType: CartOrderType; onlinePlatform: string },
): Map<string, ProductOfferBadge> {
  const badges = new Map<string, ProductOfferBadge>();
  if (!context.active.enabled || products.length === 0) return badges;
  const decimals = offerCurrencyDecimals(context.currency);
  const itemOffers = normalizedActiveDefinitions(context.active, decimals)
    .filter((definition) => definition.kind === 'item_discount' && definition.activation === 'auto')
    .map((definition) => ({ ...definition, limits: {} }));
  if (itemOffers.length === 0) return badges;
  const platform = onlinePlatformOf(context.orderType, context.onlinePlatform);
  const lineOptions = {
    categories: context.categories,
    decimals,
    at: context.at,
    onlinePlatformSelected: platform !== null,
  };
  const lines = products.map((product) =>
    engineLine({ product, quantity: 1, addons: [] }, String(product.id), lineOptions),
  );
  try {
    const result = evaluateOffers({
      definitions: itemOffers,
      lines,
      context: {
        orderType: context.orderType,
        onlinePlatform: platform ? platform.toLowerCase() : null,
        customer: null,
        manualOfferIds: [],
        couponOfferIds: [],
        suppressedOfferIds: [],
      },
      currencyDecimals: decimals,
      resolution: context.active.resolution,
    });
    const byId = new Map(itemOffers.map((definition) => [definition.id, definition]));
    result.lines.forEach((line, index) => {
      if (line.offerDiscountMinor <= 0) return;
      const best = [...line.allocations].sort((a, b) => b.amountMinor - a.amountMinor)[0];
      const definition = best ? byId.get(best.offerId) : undefined;
      if (!definition || definition.kind !== 'item_discount') return;
      const { mode, value } = definition.params;
      badges.set(line.key, {
        offerId: definition.id,
        name: definition.name,
        mode,
        value: mode === 'amount' ? fromMinor(value, decimals) : value,
        offerPrice: fromMinor(lines[index].unitGrossMinor - line.offerDiscountMinor, decimals),
        until: windowEnd(definition, context.at),
      });
    });
  } catch {
    return badges;
  }
  return badges;
}

// ── Presets and coupons ─────────────────────────────────────────────────────

export interface ManualPreset {
  id: string;
  name: string;
  requiresApproval: boolean;
}

/** `requires_approval` rides on the stored definition; the local normalizer does not keep it. */
function requiresApprovalOf(definition: unknown): boolean {
  return (
    !!definition &&
    typeof definition === 'object' &&
    (definition as { requires_approval?: unknown }).requires_approval === true
  );
}

/** Manual presets whose schedule covers `at`. */
export function livePresets(
  active: ActiveOffersResponse,
  currency: string,
  at: OfferLocalInstant,
): ManualPreset[] {
  if (!active.enabled) return [];
  const raw = new Map(
    active.definitions.map((definition) => [(definition as { id?: string }).id, definition]),
  );
  return normalizedActiveDefinitions(active, offerCurrencyDecimals(currency))
    .filter(
      (definition) =>
        definition.activation === 'manual' && isScheduleActiveAt(definition.schedule, at),
    )
    .map((definition) => ({
      id: definition.id,
      name: definition.name,
      requiresApproval: requiresApprovalOf(raw.get(definition.id)),
    }));
}

export function hasCouponOffers(active: ActiveOffersResponse | null): boolean {
  return (
    !!active?.enabled &&
    active.definitions.some(
      (definition) => (definition as { activation?: string }).activation === 'coupon',
    )
  );
}

/** Offer names by id, for offers the cart lists without an amount (removed ones). */
export function offerNamesById(active: ActiveOffersResponse | null): Map<string, string> {
  const names = new Map<string, string>();
  for (const definition of active?.definitions ?? []) {
    const { id, name } = definition as { id?: unknown; name?: unknown };
    if (typeof id === 'string' && typeof name === 'string') names.set(id, name);
  }
  return names;
}

/** Manual item discounts on the order's live lines; "You saved" counts them with the rest. */
export function manualItemDiscounts(
  items:
    | readonly { status?: string | null; manual_discount_amount?: number | null }[]
    | null
    | undefined,
): number {
  return (items ?? []).reduce(
    (sum, item) =>
      isTerminalItemStatus(item.status)
        ? sum
        : sum + Math.max(0, Number(item.manual_discount_amount) || 0),
    0,
  );
}

/**
 * The cart line's per-unit price before and after its offer. Add-ons count on both sides, because
 * the line's saving can include their share.
 */
export function cartLineOfferUnitPrices(
  unitPrice: number,
  quantity: number,
  offers: Pick<CartLineOffers, 'gross' | 'discount'> | undefined,
): { before: number; after: number } | null {
  const saving = offers?.discount ?? 0;
  if (saving <= 0) return null;
  const qty = Number(quantity) || 1;
  const before = offers && offers.gross > 0 ? offers.gross / qty : unitPrice;
  return { before, after: Math.max(0, before - saving / qty) };
}

// ── Order responses ─────────────────────────────────────────────────────────

/** The fresh quote in a `409 { code: 'offers_changed', quote }`; null for any other failure. */
export function offersChangedQuote(error: unknown): OfferQuote | null {
  const response = (error as { response?: { status?: unknown; data?: unknown } } | null)?.response;
  const data = response?.data as { code?: unknown; quote?: unknown } | undefined;
  if (response?.status !== 409 || data?.code !== 'offers_changed') return null;
  return data.quote && typeof data.quote === 'object' ? (data.quote as OfferQuote) : null;
}

/** Names of the lines whose offer changed between the cart and the send (`offers_changed_lines`). */
