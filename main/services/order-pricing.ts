import { getSettingValue, type getDatabase } from '../db';
import { getCurrencyFractionDigits } from '../countries';
import { getTenantCurrency, syncUnpaidBillsForOrder } from '../routes/bills';
import type { AppliedCharge } from '../../shared/charges';
import { buildAppliedCharges, serializeAppliedCharges, type ResolvedOrderCharges } from './charges';
import { calculateOrderTotals, recomputeOrderTotals } from './orders';
import { variantUnitPrice, type ProductVariant } from './product-variants';
import type { ChargeTaxContext, Customer, TaxRollup, TenantInfo } from './tax';

type Database = ReturnType<typeof getDatabase>;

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
  addons?:
    | readonly ({ price?: number | null; quantity?: number | null } | null | undefined)[]
    | null;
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

/** The order columns repricing reads. */
export interface PricedOrderRow extends ChargeTaxContext {
  type?: string | null;
  subtotal?: number | null;
  discount_amount?: number | null;
  discount_type?: string | null;
  discount_value?: number | null;
  charges_breakdown?: string | null;
}

/** The charges one repricing applies and the amounts it writes to the order's charge columns. */
export interface OrderCharges {
  /** null when the merchant configured nothing for the order: the row keeps its own amounts. */
  applied: AppliedCharge[] | null;
  ownsServiceCharge: boolean;
  ownsPackagingCharge: boolean;
  serviceCharge: number;
  packagingCharge: number;
  chargesJson: string | null;
}

/** An order that owes no charge at all. */
export const NO_ORDER_CHARGES: OrderCharges = {
  applied: [],
  ownsServiceCharge: true,
  ownsPackagingCharge: true,
  serviceCharge: 0,
  packagingCharge: 0,
  chargesJson: '[]',
};

export function toOrderCharges(resolved: ResolvedOrderCharges, row: PricedOrderRow): OrderCharges {
  return {
    applied: resolved.charges,
    ownsServiceCharge: resolved.ownsServiceChargeColumn,
    ownsPackagingCharge: resolved.ownsPackagingChargeColumn,
    // Unmatched legacy amounts stay on the row.
    serviceCharge: resolved.ownsServiceChargeColumn
      ? resolved.columns.service_charge
      : Number(row.service_charge || 0),
    packagingCharge: resolved.ownsPackagingChargeColumn
      ? resolved.columns.packaging_charge
      : Number(row.packaging_charge || 0),
    chargesJson: serializeAppliedCharges(resolved.charges),
  };
}

/** Re-resolves a row's charges, carrying its waivers forward so a recompute never un-waives a fee. */
export function orderCharges(
  row: PricedOrderRow,
  subtotal: number,
  discountAmount: number,
): OrderCharges {
  const resolved = buildAppliedCharges({
    currency: getTenantCurrency(),
    orderType: String(row.type || ''),
    subtotal,
    discountAmount,
    existingBreakdown: row.charges_breakdown,
  });
  if (
    !resolved.configured &&
    !resolved.ownsServiceChargeColumn &&
    !resolved.ownsPackagingChargeColumn
  ) {
    return {
      applied: null,
      ownsServiceCharge: false,
      ownsPackagingCharge: false,
      serviceCharge: Number(row.service_charge || 0),
      packagingCharge: Number(row.packaging_charge || 0),
      chargesJson: row.charges_breakdown ?? null,
    };
  }
  return toOrderCharges(resolved, row);
}

/** Engine charges stop applying to an order with no active line; legacy amounts stay. */
function withoutEngineCharges(charges: OrderCharges): OrderCharges {
  if (charges.applied === null) return charges;
  return {
    ...charges,
    applied: [],
    serviceCharge: charges.ownsServiceCharge ? 0 : charges.serviceCharge,
    packagingCharge: charges.ownsPackagingCharge ? 0 : charges.packagingCharge,
    chargesJson: '[]',
  };
}

/** The stored manual order discount, rescaled to a new subtotal. */
export function resolveOrderLevelDiscountAmount(
  order: Pick<PricedOrderRow, 'subtotal' | 'discount_amount' | 'discount_type' | 'discount_value'>,
  subtotal: number,
  decimals: number,
): number {
  if (subtotal <= 0) return 0;
  const existingDiscountAmount = Number(order.discount_amount || 0);
  const configuredValue = Number(order.discount_value || 0);
  if (order.discount_type === 'percentage') {
    if (configuredValue > 0) {
      return Math.min(subtotal, Number(((subtotal * configuredValue) / 100).toFixed(decimals)));
    }
    const previousSubtotal = Number(order.subtotal || 0);
    if (existingDiscountAmount > 0 && previousSubtotal > 0) {
      return Math.min(
        subtotal,
        Number((existingDiscountAmount * (subtotal / previousSubtotal)).toFixed(decimals)),
      );
    }
    return 0;
  }
  const flatDiscount =
    order.discount_type === 'amount' && configuredValue > 0
      ? configuredValue
      : existingDiscountAmount;
  if (flatDiscount <= 0) return 0;
  return Math.min(subtotal, Number(flatDiscount.toFixed(decimals)));
}

/** A manual order discount entered now, on this subtotal. */
export function manualOrderDiscount(
  type: string,
  value: number,
  subtotal: number,
  decimals: number,
): number {
  if (!(value > 0)) return 0;
  const amount = type === 'percentage' ? (subtotal * value) / 100 : Math.min(value, subtotal);
  return Number(amount.toFixed(decimals));
}

export interface RepriceOrderContext {
  /** Stamped on the order row; the price itself never depends on the clock. */
  at: string;
  /** The customer tax is worked out for; defaults to the order's. */
  customer?: Customer | null;
  /** The manual order discount for this subtotal; defaults to rescaling the stored one. */
  orderDiscount?: (subtotal: number, order: PricedOrderRow) => number;
  /** The charges to apply; defaults to re-resolving the order's own. */
  charges?: (order: PricedOrderRow, subtotal: number, discountAmount: number) => OrderCharges;
  /** `always` rescales item tax even without a discount, as the bill discount does. */
  taxScaling?: 'when-discounted' | 'always';
  /** False when the caller settles the bill itself. */
  syncBills?: boolean;
}

export interface RepricedOrder {
  subtotal: number;
  discountAmount: number;
  taxRollup: TaxRollup;
  /** Exact, before any payable rounding. */
  total: number;
  serviceCharge: number;
  packagingCharge: number;
  deliveryCharge: number;
  chargesJson: string | null;
  activeLineCount: number;
}

/**
 * Recomputes an order's money from its active lines and writes it to the order and its unpaid
 * bills. Runs inside the caller's transaction.
 */
export function repriceOrder(
  db: Database,
  orderId: number | string,
  ctx: RepriceOrderContext,
): RepricedOrder {
  const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(orderId) as
    | (PricedOrderRow & { customer_id?: string | null })
    | undefined;
  if (!order) throw Object.assign(new Error('Order not found'), { statusCode: 404 });
  const tenantInfo: TenantInfo = {
    country: getSettingValue('country') || '',
    business_type: getSettingValue('business_type') || 'restaurant',
    state_code: getSettingValue('state_code') || '',
    currency: getTenantCurrency(),
    taxes_enabled: getSettingValue('taxes_enabled') === 'true',
  };
  const customer =
    ctx.customer !== undefined
      ? ctx.customer
      : order.customer_id
        ? ((db.prepare('SELECT * FROM customers WHERE id = ?').get(order.customer_id) as
            | Customer
            | undefined) ?? null)
        : null;
  const totals = calculateOrderTotals(db, orderId);
  const discountAmount = ctx.orderDiscount
    ? ctx.orderDiscount(totals.subtotal, order)
    : resolveOrderLevelDiscountAmount(
        order,
        totals.subtotal,
        getCurrencyFractionDigits(tenantInfo.currency || ''),
      );
  const resolvedCharges = (ctx.charges ?? orderCharges)(order, totals.subtotal, discountAmount);
  const charges =
    totals.activeItems.length === 0 ? withoutEngineCharges(resolvedCharges) : resolvedCharges;
  const { taxRollup, total, roundOff } = recomputeOrderTotals({
    tenantInfo,
    chargeContext: {
      ...order,
      service_charge: charges.serviceCharge,
      packaging_charge: charges.packagingCharge,
    },
    customer,
    totals,
    discountAmount,
    taxScaling: ctx.taxScaling ?? 'when-discounted',
    appliedCharges: charges.applied,
  });
  const taxBreakdown = JSON.stringify(taxRollup.breakdowns);
  db.prepare(`
    UPDATE orders SET subtotal = ?, tax_amount = ?, tax_breakdown = ?, tax_snapshot = ?, discount_amount = ?,
      total = ?, service_charge = ?, packaging_charge = ?, charges_breakdown = ?, round_off = ?, updated_at = ?
    WHERE id = ?
  `).run(
    totals.subtotal,
    taxRollup.taxAmount,
    taxBreakdown,
    taxRollup.snapshotJson,
    discountAmount,
    total,
    charges.serviceCharge,
    charges.packagingCharge,
    charges.chargesJson,
    roundOff,
    ctx.at,
    orderId,
  );
  const repriced: RepricedOrder = {
    subtotal: totals.subtotal,
    discountAmount,
    taxRollup,
    total,
    serviceCharge: charges.serviceCharge,
    packagingCharge: charges.packagingCharge,
    deliveryCharge: Number(order.delivery_charge || 0),
    chargesJson: charges.chargesJson,
    activeLineCount: totals.activeItems.length,
  };
  if (ctx.syncBills !== false) {
    syncUnpaidBillsForOrder(
      db,
      orderId,
      {
        subtotal: repriced.subtotal,
        taxAmount: taxRollup.taxAmount,
        taxBreakdown,
        taxSnapshot: taxRollup.snapshotJson,
        discountAmount,
        deliveryCharge: repriced.deliveryCharge,
        packagingCharge: repriced.packagingCharge,
        serviceCharge: repriced.serviceCharge,
        chargesBreakdown: repriced.chargesJson,
        total,
      },
      tenantInfo.country,
    );
  }
  return repriced;
}
