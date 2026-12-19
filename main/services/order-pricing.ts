/** The discount columns of an order line. */
export interface LineDiscount {
  /** What tax, refunds, splits and exports read: always the offer part plus the manual part. */
  discount_amount: number;
  offer_discount_amount: number;
  manual_discount_amount: number;
}

export function lineDiscount(manual: number, offer = 0): LineDiscount {
  return {
    discount_amount: offer + manual,
    offer_discount_amount: offer,
    manual_discount_amount: manual,
  };
}
