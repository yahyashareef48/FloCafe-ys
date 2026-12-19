'use client';

import { BadgePercent } from 'lucide-react';
import { useTranslations } from 'use-intl';
import type { ProductOfferBadge as Badge } from '@/lib/cart-offers';

/** Grid badge: "−20% · until 18:00", the amount off, or the offer name for a fixed price. */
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
      title={badge.name}
      className="inline-flex max-w-full items-center gap-0.5 rounded-full bg-emerald-600 px-1.5 py-0.5 text-[10px] font-bold text-white shadow-sm"
    >
      <BadgePercent size={11} className="shrink-0" />
      <span className="truncate">
        {label}
        {badge.until ? ` · ${t('badgeUntil', { time: badge.until })}` : ''}
      </span>
    </span>
  );
}
