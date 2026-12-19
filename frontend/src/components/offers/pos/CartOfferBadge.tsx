'use client';

import { BadgePercent } from 'lucide-react';
import { useFormatCurrency } from '@/hooks/useFormatCurrency';

/** The offer chip under a cart or order line: the biggest offer's name and the line's saving. */
export function CartOfferBadge({
  offers,
  saving,
  testId = 'cart-item-offer',
}: {
  offers: readonly { name: string; amount: number }[] | null | undefined;
  saving: number | null | undefined;
  testId?: string;
}) {
  const fmt = useFormatCurrency();
  const value = Number(saving) || 0;
  if (value <= 0 || !offers || offers.length === 0) return null;
  const main = [...offers].sort((a, b) => Number(b.amount) - Number(a.amount))[0];
  return (
    <span
      data-testid={testId}
      className="inline-flex max-w-full items-center gap-1 rounded-full bg-emerald-50 px-2 py-0.5 text-xs font-medium text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-300"
    >
      <BadgePercent size={12} className="shrink-0" />
      <span className="truncate">{main.name}</span>
      {offers.length > 1 && <span className="shrink-0">+{offers.length - 1}</span>}
      <span className="shrink-0 tabular-nums">− {fmt(value)}</span>
    </span>
  );
}
