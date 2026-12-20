'use client';

import { useMemo, useState } from 'react';
import { BadgePercent, Loader2, Ticket, X } from 'lucide-react';
import toast from 'react-hot-toast';
import { useTranslations } from 'use-intl';
import api, { createOperationReference, operationHeaders } from '@/lib/api';
import { useAuthStore } from '@/store/auth';
import { storeLocalNow, useOffersStore } from '@/store/offers';
import { tenantCan } from '@/lib/permissions';
import { hasCouponOffers, livePresets } from '@/lib/cart-offers';
import { classifyOrderOfferFailure } from '@/lib/order-attempt';
import { offerRemovalMode, type OfferApproval } from '@/lib/offer-selections';
import type { Order, OrderAppliedOffer } from '@/lib/types';
import { useFormatCurrency } from '@/hooks/useFormatCurrency';
import { couponReasonKey } from './CartOffersSummary';
import { RemoveOfferDialog } from './RemoveOfferDialog';
import { ManualOffersSheet } from './ManualOffersSheet';
import { CouponCodeDialog } from './CouponCodeDialog';

function approvalBody(approval: OfferApproval | null) {
  return approval ? { override_pin: approval.overridePin, approver_id: approval.approverId } : {};
}

/** Offers on an open order: remove one, apply a staff preset, or add and remove coupon codes. */
export function OrderOffersActions({
  order,
  onChanged,
}: {
  order: Order;
  /** Reloads the order after the server repriced it. */
  onChanged: (orderId: number) => unknown;
}) {
  const t = useTranslations('offers');
  const fmt = useFormatCurrency();
  const { currentTenant } = useAuthStore();
  const active = useOffersStore((s) => s.active);
  const [removing, setRemoving] = useState<OrderAppliedOffer | null>(null);
  const [presetsOpen, setPresetsOpen] = useState(false);
  const [codeOpen, setCodeOpen] = useState(false);
  const [removingCode, setRemovingCode] = useState<string | null>(null);

  const currency = currentTenant?.currency || '';
  const presets = useMemo(
    () => (active?.enabled ? livePresets(active, currency, storeLocalNow(active)) : []),
    [active, currency],
  );
  if (!active?.enabled) return null;

  const locked =
    order.bill?.payment_status === 'paid' || ['completed', 'cancelled'].includes(order.status);
  const applied = (order.offers ?? []).filter((offer) => Number(offer.amount) > 0);
  const codes = order.offer_selections?.coupon_codes ?? [];
  const canPickPreset =
    !locked && presets.length > 0 && tenantCan(currentTenant, 'orders.offer.apply');
  const canCode =
    !locked && hasCouponOffers(active) && tenantCan(currentTenant, 'orders.coupon.apply');
  const removal = locked
    ? null
    : offerRemovalMode(active, {
        remove: tenantCan(currentTenant, 'orders.offer.remove'),
        create: tenantCan(currentTenant, 'orders.create'),
      });
  if (applied.length === 0 && codes.length === 0 && !canPickPreset && !canCode) return null;

  const run = async (
    request: (headers: Record<string, string>) => Promise<unknown>,
    success: string,
  ): Promise<boolean> => {
    const operationId = createOperationReference();
    try {
      await request(operationHeaders(operationId));
      toast.success(success);
      await onChanged(order.id);
      return true;
    } catch (error) {
      const failure = classifyOrderOfferFailure(error, operationId);
      toast.error(failure.couponReason ? t(couponReasonKey(failure.couponReason)) : t(failure.key));
      if (failure.changed) void onChanged(order.id);
      return false;
    }
  };

  return (
    <div data-testid="order-offers" className="space-y-1.5 text-xs">
      {applied.map((offer) => (
        <div
          key={offer.offer_id}
          className="flex items-center justify-between gap-2 text-emerald-700 dark:text-emerald-300"
        >
          <span className="inline-flex min-w-0 items-center gap-1">
            <BadgePercent size={12} className="shrink-0" />
            <span className="truncate">{offer.name}</span>
          </span>
          <span className="flex shrink-0 items-center gap-1">
            <span className="tabular-nums">− {fmt(Number(offer.amount))}</span>
            {removal && (
              <button
                type="button"
                onClick={() => setRemoving(offer)}
                aria-label={t('removeOffer')}
                title={t('removeOffer')}
                data-testid={`order-offer-remove-${offer.offer_id}`}
                className="touch-target rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
              >
                <X size={14} />
              </button>
            )}
          </span>
        </div>
      ))}
      {codes.map((code) => (
        <div key={code} className="flex items-center justify-between gap-2 text-muted-foreground">
          <span className="inline-flex min-w-0 items-center gap-1">
            <Ticket size={12} className="shrink-0" />
            <span className="truncate font-mono">{code}</span>
          </span>
          {canCode && (
            <button
              type="button"
              disabled={removingCode !== null}
              onClick={async () => {
                setRemovingCode(code);
                await run(
                  (headers) =>
                    api.delete(`/orders/${order.id}/coupons/${encodeURIComponent(code)}`, {
                      headers,
                    }),
                  t('codeRemoved'),
                );
                setRemovingCode(null);
              }}
              aria-label={t('removeCode')}
              title={t('removeCode')}
              className="touch-target rounded-md hover:bg-muted hover:text-foreground disabled:opacity-50"
            >
              {removingCode === code ? (
                <Loader2 size={14} className="animate-spin" />
              ) : (
                <X size={14} />
              )}
            </button>
          )}
        </div>
      ))}
      {(canPickPreset || canCode) && (
        <div className="flex gap-2 pt-1">
          {canPickPreset && (
            <button
              type="button"
              onClick={() => setPresetsOpen(true)}
              data-testid="order-add-offer"
              className="touch-target flex-1 gap-1.5 rounded-lg border border-border px-2 font-medium text-muted-foreground hover:bg-muted hover:text-foreground"
            >
              <BadgePercent size={14} />
              {t('addOffer')}
            </button>
          )}
          {canCode && (
            <button
              type="button"
              onClick={() => setCodeOpen(true)}
              data-testid="order-add-code"
              className="touch-target flex-1 gap-1.5 rounded-lg border border-border px-2 font-medium text-muted-foreground hover:bg-muted hover:text-foreground"
            >
              <Ticket size={14} />
              {t('addCode')}
            </button>
          )}
        </div>
      )}
      {removing && (
        <RemoveOfferDialog
          offerName={removing.name}
          requiresPin={removal === 'pin'}
          onConfirm={(approval) =>
            run(
              (headers) =>
                api.delete(`/orders/${order.id}/offers/${encodeURIComponent(removing.offer_id)}`, {
                  headers,
                  data: approvalBody(approval),
                }),
              t('offerRemoved'),
            )
          }
          onClose={() => setRemoving(null)}
        />
      )}
      {presetsOpen && (
        <ManualOffersSheet
          presets={presets}
          selectedIds={order.offer_selections?.manual_offer_ids ?? []}
          onApply={(preset, approval) =>
            run(
              (headers) =>
                api.post(
                  `/orders/${order.id}/offers`,
                  { offer_id: preset.id, ...approvalBody(approval) },
                  { headers },
                ),
              t('offerApplied'),
            )
          }
          onClose={() => setPresetsOpen(false)}
        />
      )}
      {codeOpen && (
        <CouponCodeDialog
          onSubmit={(code) =>
            run(
              (headers) => api.post(`/orders/${order.id}/coupons`, { code }, { headers }),
              t('codeApplied'),
            )
          }
          onClose={() => setCodeOpen(false)}
        />
      )}
    </div>
  );
}
