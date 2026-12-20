'use client';

import { useState } from 'react';
import { BadgePercent, ChevronDown, Ticket, X } from 'lucide-react';
import { useTranslations, type AppConfig } from 'use-intl';
import { useFormatCurrency } from '@/hooks/useFormatCurrency';
import type { AppliedOfferView, CartOffersResult } from '@/lib/cart-offers';
import { rejectedCoupons } from '@/lib/offer-selections';

type OffersKey = keyof AppConfig['Messages']['offers'];

const COUPON_REASON_KEYS: Record<string, OffersKey> = {
  unknown: 'couponUnknown',
  inactive: 'couponInactive',
  expired: 'couponExpired',
  used_up: 'couponUsedUp',
  conditions_not_met: 'couponNotMet',
};

export function couponReasonKey(reason: string): OffersKey {
  return COUPON_REASON_KEYS[reason] ?? 'couponUnknown';
}

/** The codes an order create or add-items left off (`rejected_coupons`), with why. */
export function rejectedCouponNotices(data: unknown): { code: string; reasonKey: OffersKey }[] {
  return rejectedCoupons(data).map(({ code, reason }) => ({
    code,
    reasonKey: couponReasonKey(reason),
  }));
}

interface Props {
  view: CartOffersResult | null;
  estimating: boolean;
  removed: readonly { offerId: string; name: string }[];
  couponCodes: readonly string[];
  /** Null hides the remove buttons. */
  onRemove: ((offer: AppliedOfferView) => void) | null;
  onRestore: (offerId: string) => void;
  onRemoveCode: (code: string) => void;
}

/**
 * The cart footer's one "Offers −X" row. It opens to list each offer with its remove button,
 * offers the cashier removed, and the coupon codes on the cart.
 */
export function CartOffersSummary({
  view,
  estimating,
  removed,
  couponCodes,
  onRemove,
  onRestore,
  onRemoveCode,
}: Props) {
  const t = useTranslations('offers');
  const fmt = useFormatCurrency();
  const [open, setOpen] = useState(false);
  const saving = view?.offerDiscount ?? 0;
  const applied = view?.applied.filter((offer) => offer.amount > 0) ?? [];
  const rejected = new Map(
    (view?.rejectedCoupons ?? []).map((entry) => [entry.code, entry.reason]),
  );
  if (saving <= 0 && removed.length === 0 && couponCodes.length === 0) return null;

  return (
    <div
      data-testid="cart-offers"
      className="mb-3 rounded-lg border border-emerald-200 dark:border-emerald-900/60"
    >
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        aria-expanded={open}
        className="flex min-h-11 w-full items-center gap-2 px-3 text-sm"
      >
        <BadgePercent size={15} className="shrink-0 text-emerald-600" />
        <span className="font-medium text-foreground">{t('cartOffers')}</span>
        {estimating && (
          <span
            data-testid="cart-offers-estimate"
            className="rounded bg-muted px-1.5 py-0.5 text-[10px] font-medium uppercase text-muted-foreground"
          >
            {t('estimate')}
          </span>
        )}
        <span
          data-testid="cart-offers-total"
          className="ms-auto font-semibold tabular-nums text-emerald-600 dark:text-emerald-400"
        >
          − {fmt(saving)}
        </span>
        <ChevronDown
          size={15}
          className={`shrink-0 text-muted-foreground transition-transform ${open ? 'rotate-180' : ''}`}
        />
      </button>
      {open && (
        <ul className="space-y-1 border-t border-emerald-100 px-3 py-2 text-sm dark:border-emerald-900/60">
          {applied.map((offer) => (
            <li key={offer.offerId} className="flex items-center gap-2">
              <span className="min-w-0 flex-1 truncate text-muted-foreground">{offer.name}</span>
              <span className="tabular-nums text-emerald-600 dark:text-emerald-400">
                − {fmt(offer.amount)}
              </span>
              {onRemove && (
                <button
                  type="button"
                  onClick={() => onRemove(offer)}
                  className="touch-target -me-2 rounded-full text-muted-foreground hover:bg-muted hover:text-foreground"
                  aria-label={t('removeOffer')}
                  title={t('removeOffer')}
                >
                  <X size={14} />
                </button>
              )}
            </li>
          ))}
          {removed.map((offer) => (
            <li key={offer.offerId} className="flex items-center gap-2">
              <span className="min-w-0 flex-1 truncate text-muted-foreground line-through">
                {offer.name}
              </span>
              <button
                type="button"
                onClick={() => onRestore(offer.offerId)}
                className="touch-target -me-2 rounded-md px-2 text-xs font-medium text-brand hover:bg-muted"
              >
                {t('putBack')}
              </button>
            </li>
          ))}
          {couponCodes.map((code) => {
            const reason = rejected.get(code);
            return (
              <li key={code} className="flex items-center gap-2">
                <Ticket size={13} className="shrink-0 text-muted-foreground" />
                <span className="min-w-0 flex-1">
                  <span className="font-mono text-xs">{code}</span>
                  {reason && (
                    <span className="block text-xs text-red-600 dark:text-red-400">
                      {t(couponReasonKey(reason))}
                    </span>
                  )}
                </span>
                <button
                  type="button"
                  onClick={() => onRemoveCode(code)}
                  className="touch-target -me-2 rounded-full text-muted-foreground hover:bg-muted hover:text-foreground"
                  aria-label={t('removeCode')}
                  title={t('removeCode')}
                >
                  <X size={14} />
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
