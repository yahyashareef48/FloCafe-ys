import { getSettingValue, type getDatabase } from '../db';
import { getCurrencyFractionDigits } from '../countries';
import { getTenantCurrency, syncUnpaidBillsForOrder } from '../routes/bills';
import type { AppliedCharge } from '../../shared/charges';
import { buildAppliedCharges, serializeAppliedCharges, type ResolvedOrderCharges } from './charges';
import { calculateOrderTotals, recomputeOrderTotals } from './orders';
import { applyOrderOffers, syncBillOfferDiscounts } from './order-offers';
import type { OfferWaivedCharge } from '../../shared/offers';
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

/** Resolves a line's add-ons against the catalog: price, availability, group rules and stock. */
export function resolveItemAddons(
  db: Database,
  productId: string,
  addons: any[] | null | undefined,
  itemQuantity: unknown,
): {
  id: string;
  name: string;
  price: number;
  quantity: number;
  inventory_deducted_quantity: number;
}[] {
  const addonInputs = Array.isArray(addons) ? addons : [];

  const product = db.prepare('SELECT category_id FROM products WHERE id = ?').get(productId) as
    | { category_id: string | null }
    | undefined;
  const productGroupIds = (
    db
      .prepare('SELECT addon_group_id FROM addon_group_product WHERE product_id = ?')
      .all(productId) as { addon_group_id: string }[]
  ).map((row) => row.addon_group_id);
  const categoryGroupIds = product?.category_id
    ? (
        db
          .prepare('SELECT addon_group_id FROM category_addon_groups WHERE category_id = ?')
          .all(product.category_id) as { addon_group_id: string }[]
      ).map((row) => row.addon_group_id)
    : [];
  const linkedGroupIds = new Set([...productGroupIds, ...categoryGroupIds]);

  const resolved: {
    id: string;
    name: string;
    price: number;
    quantity: number;
    inventory_deducted_quantity: number;
  }[] = [];
  const groupSelections = new Map<string, { totalQty: number; hasMultiQty: boolean }>();

  for (const addon of addonInputs) {
    if (!addon) continue;
    if (!addon.id || typeof addon.id !== 'string') {
      throw new Error('Each add-on must reference a valid catalog add-on ID');
    }
    const catalog = db
      .prepare(`
      SELECT addons.*, addon_groups.is_active AS addon_group_is_active
      FROM addons LEFT JOIN addon_groups ON addon_groups.id = addons.addon_group_id
      WHERE addons.id = ?
    `)
      .get(addon.id) as
      | {
          id: string;
          addon_group_id: string | null;
          name: string;
          price: number;
          is_active: number;
          addon_group_is_active: number | null;
          track_inventory: number | null;
          stock_quantity: number | null;
        }
      | undefined;
    if (!catalog) {
      throw new Error(`Add-on "${addon.id}" was not found`);
    }
    if (
      catalog.is_active !== 1 ||
      (catalog.addon_group_id !== null && catalog.addon_group_is_active !== 1)
    ) {
      throw new Error(`Add-on "${catalog.name}" is not available`);
    }
    const addonGroupId = catalog.addon_group_id;
    if (!addonGroupId || !linkedGroupIds.has(addonGroupId)) {
      throw new Error(`Add-on "${catalog.name}" is not available for this product`);
    }

    const quantity = addon.quantity ?? 1;
    if (typeof quantity !== 'number' || !Number.isInteger(quantity) || quantity <= 0) {
      throw new Error(`Invalid add-on quantity for "${catalog.name}": must be a positive integer`);
    }

    // One tracked add-on on a line consumes a whole item's worth: three burgers
    // with two extra bacon each take six, not two. An item quantity that is not
    // yet a positive number is refused by validateProductQuantity before the
    // order is written, so there is no requirement to check here.
    const unitCount = Number(itemQuantity);
    const requirement = Number.isFinite(unitCount) && unitCount > 0 ? unitCount * quantity : 0;
    let inventoryDeductedQuantity = 0;
    if (Number(catalog.track_inventory) === 1) {
      const available = Number(catalog.stock_quantity ?? 0);
      // Refusing is the point: a tracked add-on with nothing left must not be
      // silently substituted, so there is no variant-style fallback here.
      if (requirement - available > 1e-8) {
        throw new Error(
          `Add-on "${catalog.name}" is out of stock (requested ${requirement}, available ${available})`,
        );
      }
      inventoryDeductedQuantity = requirement;
    }

    resolved.push({
      id: catalog.id,
      name: catalog.name,
      price: Number(catalog.price) || 0,
      quantity,
      inventory_deducted_quantity: inventoryDeductedQuantity,
    });

    const qty = Math.max(1, Math.floor(quantity));
    const current = groupSelections.get(addonGroupId) || { totalQty: 0, hasMultiQty: false };
    groupSelections.set(addonGroupId, {
      totalQty: current.totalQty + qty,
      hasMultiQty: current.hasMultiQty || qty > 1,
    });
  }

  // Validate every group linked to the product, not just ones with a selection —
  // otherwise a required group (e.g. Size) can be silently skipped by omitting `addons`.
  for (const groupId of linkedGroupIds) {
    const group = db
      .prepare('SELECT * FROM addon_groups WHERE id = ? AND is_active = 1')
      .get(groupId) as any;
    if (!group) continue;
    const selection = groupSelections.get(groupId) || { totalQty: 0, hasMultiQty: false };

    if (!group.allow_multiple_quantities && selection.hasMultiQty) {
      throw new Error(`Add-on group "${group.name}" does not allow multiple quantities`);
    }

    if (
      group.max_selection !== null &&
      group.max_selection !== undefined &&
      selection.totalQty > group.max_selection
    ) {
      throw new Error(
        `Total add-on quantity for group "${group.name}" exceeds maximum allowed (${group.max_selection})`,
      );
    }

    const requiredMin = group.is_required
      ? Math.max(1, group.min_selection || 1)
      : group.min_selection || 0;
    if (requiredMin > 0 && selection.totalQty < requiredMin) {
      throw new Error(
        `Selection for group "${group.name}" requires at least ${requiredMin} item(s)`,
      );
    }
  }

  return resolved;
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
  /** This line's share of the order's offers, from the offers engine. */
  offerDiscount?: number;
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
  const discount = lineDiscount(input.manualDiscount ?? 0, input.offerDiscount ?? 0);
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
  offerWaivers: OfferWaivedCharge[] = [],
): OrderCharges {
  const resolved = buildAppliedCharges({
    currency: getTenantCurrency(),
    orderType: String(row.type || ''),
    subtotal,
    discountAmount,
    existingBreakdown: row.charges_breakdown,
    offerWaivedChargeIds: offerWaivers,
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
  /** The charges to apply; defaults to re-resolving the order's own. Offer waivers are passed on. */
  charges?: (
    order: PricedOrderRow,
    subtotal: number,
    discountAmount: number,
    offerWaivers: OfferWaivedCharge[],
  ) => OrderCharges;
  /** `always` rescales item tax even without a discount, as the bill discount does. */
  taxScaling?: 'when-discounted' | 'always';
  /** False when the caller settles the bill itself. */
  syncBills?: boolean;
  /** Lines this write inserted; once money is taken only these are priced again. */
  newLineIds?: readonly (number | bigint)[];
  /** `snapshot`: a paid-order edit, priced with the offers the order already locked in. */
  offerScope?: 'snapshot';
  /** Who the offer audit rows name; defaults to the order's creator. */
  actorUserId?: string;
  offerAuditDetails?: Record<string, unknown>;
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
    | (PricedOrderRow & {
        id: number;
        customer_id?: string | null;
        online_platform?: string | null;
        offers_snapshot_json?: string | null;
        user_id?: string | null;
      })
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
  const offers = applyOrderOffers(db, order, {
    tenantInfo,
    customer,
    at: ctx.at,
    newLineIds: ctx.newLineIds,
    snapshotOnly: ctx.offerScope === 'snapshot',
    actorUserId: ctx.actorUserId,
    auditDetails: ctx.offerAuditDetails,
  });
  if (offers) order.delivery_charge = offers.deliveryCharge;
  const totals = calculateOrderTotals(db, orderId);
  const discountAmount = ctx.orderDiscount
    ? ctx.orderDiscount(totals.subtotal, order)
    : resolveOrderLevelDiscountAmount(
        order,
        totals.subtotal,
        getCurrencyFractionDigits(tenantInfo.currency || ''),
      );
  const resolvedCharges = (ctx.charges ?? orderCharges)(
    order,
    totals.subtotal,
    discountAmount,
    offers?.waivers ?? [],
  );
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
  if (offers) syncBillOfferDiscounts(db, orderId);
  return repriced;
}
