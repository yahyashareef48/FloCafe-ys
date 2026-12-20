'use client';

import { useTranslations } from 'use-intl';
import { useFormatCurrency } from '@/hooks/useFormatCurrency';

/** Pre-offer item subtotal: stored order and bill subtotals are the sum of net (post-offer) lines. */
export function grossSubtotal(subtotal: number | null | undefined, offerDiscount?: number | null) {
  return (Number(subtotal) || 0) + Math.max(0, Number(offerDiscount) || 0);
}

/** "Offers −X", with each offer's name below it when known. Renders nothing without a saving. */
export function OffersDiscountRow({
  amount,
  offers,
  inverse = false,
  className = '',
}: {
  amount: number | null | undefined;
  offers?: readonly { name: string; amount: number }[] | null;
  /** Light text for dark summary cards. */
  inverse?: boolean;
  className?: string;
}) {
  const t = useTranslations('offers');
  const fmt = useFormatCurrency();
  const value = Number(amount) || 0;
  if (value <= 0) return null;
  const named = (offers ?? []).filter((offer) => offer.name && Number(offer.amount) > 0);
  const nameTone = inverse ? 'text-emerald-300/80' : 'text-emerald-700/80 dark:text-emerald-300/80';
  return (
    <div data-testid="offers-discount-row" className={className}>
      <div
        className={`flex justify-between font-medium ${inverse ? 'text-emerald-400' : 'text-emerald-600 dark:text-emerald-400'}`}
      >
        <span>{t('cartOffers')}</span>
        <span>− {fmt(value)}</span>
      </div>
      {named.length > 1 &&
        named.map((offer, index) => (
          <div
            key={`${offer.name}-${index}`}
            className={`flex justify-between ps-3 text-xs ${nameTone}`}
          >
            <span className="truncate">{offer.name}</span>
            <span>− {fmt(Number(offer.amount))}</span>
          </div>
        ))}
      {named.length === 1 && <p className={`ps-3 text-xs truncate ${nameTone}`}>{named[0].name}</p>}
    </div>
  );
}

/** "You saved X": offers plus the order and item discounts. Shown only when an offer saved something. */
export function YouSavedRow({
  offerDiscount,
  otherDiscount = 0,
  inverse = false,
  className = '',
}: {
  offerDiscount: number | null | undefined;
  otherDiscount?: number | null;
  inverse?: boolean;
  className?: string;
}) {
  const t = useTranslations('offers');
  const fmt = useFormatCurrency();
  const offers = Number(offerDiscount) || 0;
  if (offers <= 0) return null;
  const tone = inverse
    ? 'bg-emerald-500/15 text-emerald-300'
    : 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-300';
  return (
    <div
      data-testid="offers-you-saved"
      className={`flex justify-between rounded-md px-2 py-1 text-sm font-semibold ${tone} ${className}`}
    >
      <span>{t('youSaved')}</span>
      <span>{fmt(offers + Math.max(0, Number(otherDiscount) || 0))}</span>
    </div>
  );
}
