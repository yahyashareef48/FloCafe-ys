import { variantUnitPrice, type ProductVariant } from './product-variants';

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

export interface PriceLineInput {
  product: { name: string; price: number | string };
  variant: ProductVariant | null;
  isOnlineOrder: boolean;
  quantity: number;
  /** The price the line was sold at; quantity edits keep it instead of today's menu price. */
  soldUnitPrice?: number;
  /** An owner price override, already validated. */
  overridePrice?: number;
  addons?: readonly ({ price?: number | null; quantity?: number | null } | null | undefined)[] | null;
  manualDiscount?: number;
}

export interface PricedLine extends LineDiscount {
  menuUnitPrice: number;
  unitPrice: number;
  /** After every discount: the amount the line is taxed on. */
  subtotal: number;
}

/** Prices one order line before tax. */
export function priceLine(input: PriceLineInput): PricedLine {
  const menuUnitPrice =
    input.soldUnitPrice ??
    (input.variant
      ? variantUnitPrice(input.variant, input.isOnlineOrder)
      : parseFloat(String(input.product.price)));
  const unitPrice = input.overridePrice ?? menuUnitPrice;
  if (unitPrice < 0 || !Number.isFinite(unitPrice)) {
    throw Object.assign(
      new Error(`Invalid price for ${input.product.name}: must be a non-negative number`),
      { statusCode: 400 },
    );
  }
  let gross = unitPrice * input.quantity;
  for (const addon of input.addons || []) {
    if (!addon) continue;
    gross += (addon.price || 0) * (addon.quantity || 1) * input.quantity;
  }
  const discount = lineDiscount(input.manualDiscount ?? 0);
  return {
    menuUnitPrice,
    unitPrice,
    subtotal: Math.max(0, gross - discount.discount_amount),
    ...discount,
  };
}
