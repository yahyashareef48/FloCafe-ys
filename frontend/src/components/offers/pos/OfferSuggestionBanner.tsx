'use client';

import { Sparkles } from 'lucide-react';
import { useTranslations } from 'use-intl';
import { useFormatCurrency } from '@/hooks/useFormatCurrency';
import type { OfferSuggestionView } from '@/lib/cart-offers';

/** "Add 1 more Burger for Buy 1 Get 1": nudges the engine or the quote found for this cart. */
export function OfferSuggestionBanner({
  suggestions,
}: {
  suggestions: readonly OfferSuggestionView[];
}) {
  const t = useTranslations('offers');
  const fmt = useFormatCurrency();
  const shown = suggestions.filter((suggestion) => suggestion.name).slice(0, 2);
  if (shown.length === 0) return null;
  return (
    <div data-testid="offer-suggestions" className="mb-3 space-y-1">
      {shown.map((suggestion) => (
        <p
          key={suggestion.offerId}
          className="flex items-start gap-1.5 rounded-lg bg-amber-50 px-2.5 py-1.5 text-xs font-medium text-amber-800 dark:bg-amber-950/40 dark:text-amber-200"
        >
          <Sparkles size={13} className="mt-0.5 shrink-0" />
          <span>
            {suggestion.kind === 'add_spend'
              ? t('suggestAddSpend', { amount: fmt(suggestion.needAmount), name: suggestion.name })
              : suggestion.kind === 'make_combo'
                ? t('suggestCombo', { count: suggestion.needQty, name: suggestion.name })
                : t('suggestAddQty', { count: suggestion.needQty, name: suggestion.name })}
          </span>
        </p>
      ))}
    </div>
  );
}
