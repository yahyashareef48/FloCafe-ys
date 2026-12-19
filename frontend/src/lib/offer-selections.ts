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
