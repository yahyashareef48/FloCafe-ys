/**
 * Payment-method ("tender") offers at checkout. Offer `paymentMethods` hold lower-cased keys: a
 * built-in method (`cash`, `card`, `wallet`) or a custom method's name.
 */

export interface TenderOption {
  key: string;
  label: string;
}

/** A chosen tender and the payment line that pays in it. */
export interface OfferTender extends TenderOption {
  method: string;
  payment_method_id?: number;
}

export interface TenderPaymentLine {
  method: string;
  payment_method_id?: number;
  amount: number;
  transaction_id?: string;
}

export function tenderKey(name: string): string {
  return name.trim().toLowerCase();
}

/** Live offers that are priced for a payment method. */
export function tenderOffers<T extends { paymentMethods?: string[] }>(offers: readonly T[]): T[] {
  return offers.filter((offer) => (offer.paymentMethods?.length ?? 0) > 0);
}

/**
 * The tenders a cashier can pick: those the offers ask for that this checkout takes, in checkout
 * order, plus a tender already chosen for the bill so it can be changed back.
 */
export function offeredTenders(
  offers: readonly { paymentMethods?: string[] }[],
  tenders: readonly TenderOption[],
  selected: string | null = null,
): TenderOption[] {
  const wanted = new Set(offers.flatMap((offer) => offer.paymentMethods ?? []));
  if (selected) wanted.add(selected);
  return tenders.filter((tender) => wanted.has(tender.key));
}

/** `PUT /api/bills/:id/payment-method` refusals, by `code`, to translation keys. */
export const TENDER_CHANGE_ERRORS = {
  offers_disabled: ['offers', 'tenderOffersOff'],
  split_check: ['offers', 'tenderSplitCheck'],
  below_collected_funds: ['offers', 'tenderAfterPayment'],
  order_locked: ['offers', 'orderLocked'],
  bill_already_paid: ['pos', 'paymentBillAlreadyPaid'],
  bill_refunded: ['pos', 'paymentBillRefunded'],
  payment_method_unavailable: ['pos', 'paymentMethodUnavailable'],
} as const satisfies Record<string, readonly ['offers' | 'pos', string]>;

export type TenderChangeError = keyof typeof TENDER_CHANGE_ERRORS;

export function tenderChangeError(code: unknown): TenderChangeError | null {
  return typeof code === 'string' &&
    Object.prototype.hasOwnProperty.call(TENDER_CHANGE_ERRORS, code)
    ? (code as TenderChangeError)
    : null;
}

/**
 * The payment request once the bill is priced for `tender`: one line in that tender for the amount
 * due. Cash keeps a larger amount handed over, for change; a card slip number is kept.
 */
export function tenderPaymentLines(
  lines: readonly TenderPaymentLine[],
  tender: OfferTender,
  due: number,
  minorFactor: number,
): TenderPaymentLine[] {
  const toMinor = (amount: number) => Math.round(amount * minorFactor);
  const own = lines.filter((line) =>
    tender.payment_method_id !== undefined
      ? line.payment_method_id === tender.payment_method_id
      : line.method === tender.method && line.payment_method_id === undefined,
  );
  const dueMinor = Math.max(0, toMinor(due));
  const handed = own.reduce((sum, line) => sum + toMinor(line.amount), 0);
  const amountMinor = tender.method === 'cash' ? Math.max(handed, dueMinor) : dueMinor;
  const transactionId = own.find((line) => line.transaction_id)?.transaction_id;
  return [
    {
      method: tender.method,
      ...(tender.payment_method_id !== undefined
        ? { payment_method_id: tender.payment_method_id }
        : {}),
      amount: amountMinor / minorFactor,
      ...(transactionId ? { transaction_id: transactionId } : {}),
    },
  ];
}
