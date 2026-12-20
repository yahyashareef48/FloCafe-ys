import {
  OfferValidationError,
  normalizeOfferDefinition,
  type OfferActivation,
  type OfferChannels,
  type OfferCustomerConditions,
  type OfferDefinition,
  type OfferKind,
  type OfferLimits,
  type OfferParamsByKind,
  type OfferSchedule,
  type OfferTargets,
} from '@/lib/offers';

/** Numbers may be blank while the manager is typing; the engine reports them as field errors. */
type Loose<T> = T extends number
  ? number | undefined
  : T extends readonly (infer U)[]
    ? Loose<U>[]
    : T extends object
      ? { [K in keyof T]: Loose<T[K]> }
      : T;

export type ParamsDrafts = { [K in OfferKind]: Loose<OfferParamsByKind[K]> };

export interface OfferDraft {
  id: string;
  revision: number;
  name: string;
  kind: OfferKind;
  activation: OfferActivation;
  /** Manual presets only: applying one needs a manager PIN. */
  requiresApproval: boolean;
  priority: number | undefined;
  combinable: boolean;
  schedule: OfferSchedule;
  targets: OfferTargets;
  channels: OfferChannels;
  customer: Loose<OfferCustomerConditions>;
  paymentMethods: string[];
  limits: Loose<OfferLimits>;
  params: ParamsDrafts;
}

/** Placeholder id for a definition the server has not stored yet; POST ignores it. */
export const NEW_OFFER_ID = 'new';

function defaultParams(): ParamsDrafts {
  return {
    item_discount: { mode: 'percent', value: undefined, applyToAddons: false },
    buy_x_get_y: {
      buy: { targets: {}, qty: 1 },
      get: { targets: {}, qty: 1, reward: { mode: 'free' } },
    },
    multi_buy: { targets: {}, tiers: [{ qty: 3, mode: 'bundle_price', value: undefined }] },
    order_discount: { mode: 'percent', tiers: [{ minSubtotalMinor: undefined, value: undefined }] },
    free_item: { minSubtotalMinor: undefined, reward: { targets: {}, qty: 1 } },
    charge_waiver: { chargeIds: [] },
    combo: {
      slots: [
        { targets: {}, qty: 1 },
        { targets: {}, qty: 1 },
      ],
      priceMinor: undefined,
    },
    cashback_boost: { extraPercent: undefined },
  };
}

export function emptyDraft(): OfferDraft {
  return {
    id: NEW_OFFER_ID,
    revision: 1,
    name: '',
    kind: 'item_discount',
    activation: 'auto',
    requiresApproval: false,
    priority: 0,
    combinable: false,
    schedule: { windows: [] },
    targets: {},
    channels: { includeOnlinePlatformOrders: false },
    customer: {},
    paymentMethods: [],
    limits: {},
    params: defaultParams(),
  };
}

export function draftFromDefinition(definition: OfferDefinition): OfferDraft {
  const copy = JSON.parse(JSON.stringify(definition)) as OfferDefinition;
  const params = defaultParams();
  (params as Record<OfferKind, unknown>)[copy.kind] = copy.params;
  return {
    id: copy.id,
    revision: copy.revision,
    name: copy.name,
    kind: copy.kind,
    activation: copy.activation,
    requiresApproval: (copy as { requires_approval?: unknown }).requires_approval === true,
    priority: copy.priority,
    combinable: copy.combinable,
    schedule: { ...copy.schedule, windows: copy.schedule.windows ?? [] },
    targets: copy.targets ?? {},
    channels: copy.channels ?? { includeOnlinePlatformOrders: false },
    customer: copy.customer ?? {},
    paymentMethods: copy.paymentMethods ?? [],
    limits: copy.limits ?? {},
    params,
  };
}

function rawDefinition(draft: OfferDraft): Record<string, unknown> {
  return {
    id: draft.id,
    revision: draft.revision,
    name: draft.name,
    kind: draft.kind,
    activation: draft.activation,
    priority: draft.priority ?? null,
    combinable: draft.combinable,
    schedule: draft.schedule,
    targets: draft.targets,
    channels: draft.channels,
    customer: draft.customer,
    paymentMethods: draft.paymentMethods,
    limits: draft.limits,
    params: draft.params[draft.kind],
  };
}

export type DraftValidation =
  | { ok: true; definition: OfferDefinition }
  | { ok: false; field: string };

/** Runs the engine's own validation so the editor and the server agree on every rule. */
export function validateDraft(draft: OfferDraft, currencyDecimals: number): DraftValidation {
  try {
    // JSON round trip turns blank numbers into absent fields, as the server receives them.
    const raw = JSON.parse(JSON.stringify(rawDefinition(draft)));
    const definition = normalizeOfferDefinition(raw, currencyDecimals);
    // Kept after normalizing so the flag survives an engine that does not know it yet.
    if (draft.activation === 'manual' && draft.requiresApproval) {
      return { ok: true, definition: Object.assign({}, definition, { requires_approval: true }) };
    }
    return { ok: true, definition };
  } catch (error) {
    if (error instanceof OfferValidationError) return { ok: false, field: error.field };
    return { ok: false, field: 'definition' };
  }
}

export interface PaymentMethodChoice {
  key: string;
  label: string;
}

/** Stored tenders the catalog no longer lists (renamed or turned off) stay visible so they can be removed. */
export function paymentMethodChoices(
  options: PaymentMethodChoice[],
  stored: readonly string[],
): PaymentMethodChoice[] {
  const known = new Set(options.map((option) => option.key));
  const unlisted = [...new Set(stored)].filter((key) => !known.has(key));
  return [...options, ...unlisted.map((key) => ({ key, label: key }))];
}
