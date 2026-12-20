/**
 * The offer choices a cashier makes on a cart. Dependency-free so the cart and held-order stores
 * stay loadable in the backend test harness.
 */

export interface OfferSelections {
  manualOfferIds: string[];
  suppressedOfferIds: string[];
  couponCodes: string[];
}

export const EMPTY_OFFER_SELECTIONS: OfferSelections = {
  manualOfferIds: [],
  suppressedOfferIds: [],
  couponCodes: [],
};

/** Manager approval for PIN-gated cart choices (removing an offer, a preset that needs a PIN). */
export interface OfferApproval {
  approverId: string;
  overridePin: string;
}

export interface OfferSelectionsPayload {
  manual_offer_ids: string[];
  suppressed_offer_ids: string[];
  coupon_codes: string[];
  shown_offer_ids_by_line?: string[][];
  approver_id?: string;
  override_pin?: string;
}

export function hasOfferSelections(selections: OfferSelections): boolean {
  return (
    selections.manualOfferIds.length > 0 ||
    selections.suppressedOfferIds.length > 0 ||
    selections.couponCodes.length > 0
  );
}

/** Reads selections saved with a held cart; anything malformed reads as empty. */
export function parseOfferSelections(raw: unknown): OfferSelections {
  if (!raw || typeof raw !== 'object') return { ...EMPTY_OFFER_SELECTIONS };
  const record = raw as Record<string, unknown>;
  const list = (value: unknown) =>
    Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : [];
  return {
    manualOfferIds: list(record.manualOfferIds),
    suppressedOfferIds: list(record.suppressedOfferIds),
    couponCodes: list(record.couponCodes),
  };
}

export function offerSelectionsPayload(
  selections: OfferSelections,
  extra: { shownOfferIdsByLine?: string[][]; approval?: OfferApproval | null } = {},
): OfferSelectionsPayload {
  return {
    manual_offer_ids: [...selections.manualOfferIds],
    suppressed_offer_ids: [...selections.suppressedOfferIds],
    coupon_codes: [...selections.couponCodes],
    ...(extra.shownOfferIdsByLine ? { shown_offer_ids_by_line: extra.shownOfferIdsByLine } : {}),
    ...(extra.approval
      ? { approver_id: extra.approval.approverId, override_pin: extra.approval.overridePin }
      : {}),
  };
}

export function normalizeCouponCode(raw: string): string {
  return raw.trim().toUpperCase();
}

/** Names of the lines whose offer changed between the cart and the saved order. */
export function offersChangedLineNames(data: unknown): string[] {
  const lines = (data as { offers_changed_lines?: unknown } | null)?.offers_changed_lines;
  if (!Array.isArray(lines)) return [];
  return lines
    .map((line) => (line && typeof line === 'object' ? (line as { name?: unknown }).name : null))
    .filter((name): name is string => typeof name === 'string' && name.length > 0);
}

/** The owner's offer settings `/api/offers/active` carries for staff. */
export interface OfferStaffRules {
  enabled: boolean;
  allow_manual_discount?: boolean;
  remove_requires_pin?: boolean;
}

/** Whether a manual discount may be entered where `offerSaving` already applies. */
export function manualDiscountAllowed(
  rules: OfferStaffRules | null | undefined,
  offerSaving: number,
): boolean {
  return !rules?.enabled || rules.allow_manual_discount !== false || !(offerSaving > 0);
}

/** How this user removes an applied offer: directly, with a manager PIN, or not at all. */
export function offerRemovalMode(
  rules: OfferStaffRules | null | undefined,
  can: { remove: boolean; create: boolean },
): 'direct' | 'pin' | null {
  if (can.remove) return 'direct';
  return can.create && rules?.remove_requires_pin !== false ? 'pin' : null;
}

/** `409 manual_discount_blocked`: the owner keeps manual discounts off where an offer applies. */
export function isManualDiscountBlocked(error: unknown): boolean {
  const response = (error as { response?: { status?: number; data?: { code?: unknown } } } | null)
    ?.response;
  return response?.status === 409 && response.data?.code === 'manual_discount_blocked';
}

export interface RejectedCoupon {
  code: string;
  reason: string;
}

/** Codes an order create or add-items left off the order (`rejected_coupons`). */
export function rejectedCoupons(data: unknown): RejectedCoupon[] {
  const list = (data as { rejected_coupons?: unknown } | null)?.rejected_coupons;
  if (!Array.isArray(list)) return [];
  return list.flatMap((entry) => {
    const { code, reason } = (entry ?? {}) as { code?: unknown; reason?: unknown };
    return typeof code === 'string' && code
      ? [{ code, reason: typeof reason === 'string' ? reason : 'unknown' }]
      : [];
  });
}
