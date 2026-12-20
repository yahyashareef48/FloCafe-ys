'use client';

import { BadgePercent } from 'lucide-react';
import { useTranslations } from 'use-intl';
import type { ProductOfferBadge as Badge } from '@/lib/cart-offers';

/**
 * Grid badge: "−20%", the amount off, or the offer name for a fixed price, then "until 18:00"
 * where the tile has room. On narrow tiles the end time, then the icon, wrap onto a clipped second
 * row, so the amount itself is never cut off.
 */
export function ProductOfferBadge({
  badge,
  formatPrice,
}: {
  badge: Badge;
  formatPrice: (amount: number) => string;
}) {
  const t = useTranslations('offers');
  const label =
    badge.mode === 'percent'
      ? `−${badge.value}%`
      : badge.mode === 'amount'
        ? `−${formatPrice(badge.value)}`
        : badge.name;
  return (
    <span
      data-testid="pos-product-offer-badge"
      title={badge.until ? `${badge.name} · ${t('badgeUntil', { time: badge.until })}` : badge.name}
      className="inline-flex h-[18px] max-w-full flex-wrap items-center gap-x-0.5 overflow-hidden text-[10px] font-bold leading-[18px]"
    >
      {/* Row-reverse wrap: on a tile too narrow for both, the icon drops out of sight first. */}
      <span
        data-testid="pos-product-offer-amount"
        className="inline-flex h-[18px] min-w-0 max-w-full flex-row-reverse flex-wrap items-center justify-end gap-x-0.5 overflow-hidden rounded-full bg-emerald-600 px-1.5 text-white shadow-sm"
      >
        <span className={badge.mode === 'fixed_price' ? 'min-w-0 truncate' : 'whitespace-nowrap'}>
          {label}
        </span>
        <BadgePercent size={11} className="shrink-0" />
      </span>
      {badge.until && (
        <span
          data-testid="pos-product-offer-until"
          className="h-[18px] whitespace-nowrap rounded-full bg-emerald-50 px-1.5 text-emerald-800 shadow-sm dark:bg-emerald-950 dark:text-emerald-200"
        >
          {t('badgeUntil', { time: badge.until })}
        </span>
      )}
    </span>
  );
}
