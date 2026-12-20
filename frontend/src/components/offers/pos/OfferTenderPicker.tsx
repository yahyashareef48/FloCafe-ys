'use client';

import { useId, useState, type ReactNode } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { cn } from '@/lib/utils';
import {
  TENDER_CHANGE_ERRORS,
  offeredTenders,
  tenderChangeError,
  tenderOffers,
  type TenderOption,
} from '@/lib/offer-tender';

export interface LiveTenderOffer {
  id: string;
  name: string;
  paymentMethods?: string[];
}

export function useTenderMessages() {
  const tOffers = useTranslations('offers');
  const tPos = useTranslations('pos');
  return {
    changeFailed(code: unknown): string {
      const known = tenderChangeError(code);
      if (!known) return tOffers('tenderChangeFailed');
      const [ns, key] = TENDER_CHANGE_ERRORS[known];
      return ns === 'pos'
        ? tPos(key as (typeof TENDER_CHANGE_ERRORS)['bill_refunded'][1])
        : tOffers(key as (typeof TENDER_CHANGE_ERRORS)['offers_disabled'][1]);
    },
  };
}

function useMethodList(options: readonly TenderOption[]) {
  const locale = useLocale();
  return (keys: readonly string[]) => {
    const labels = keys.map((key) => options.find((option) => option.key === key)?.label ?? key);
    try {
      return new Intl.ListFormat(locale, { type: 'disjunction' }).format(labels);
    } catch {
      return labels.join(', ');
    }
  };
}

/** Lets the cashier pick the tender first when a live offer is priced for one. */
export function OfferTenderPicker({
  offers,
  options,
  selected,
  busy = false,
  note,
  onSelect,
}: {
  offers: readonly LiveTenderOffer[];
  options: readonly TenderOption[];
  selected: string | null;
  busy?: boolean;
  note?: ReactNode;
  onSelect: (key: string | null) => void;
}) {
  const t = useTranslations('offers');
  const titleId = useId();
  const methodList = useMethodList(options);
  if (options.length === 0) return null;
  const chip = (key: string | null, label: string) => (
    <button
      key={key ?? ''}
      type="button"
      role="radio"
      aria-checked={selected === key}
      disabled={busy}
      onClick={() => onSelect(key)}
      className={cn(
        'touch-target rounded-full border px-4 text-sm font-medium transition-colors disabled:opacity-60',
        selected === key
          ? 'border-emerald-600 bg-emerald-600 text-white'
          : 'border-border bg-card text-foreground hover:bg-muted',
      )}
    >
      {label}
    </button>
  );
  return (
    <div
      data-testid="offer-tender-picker"
      className="space-y-2 rounded-xl border border-emerald-200 bg-emerald-50/60 p-3 dark:border-emerald-800/40 dark:bg-emerald-950/30"
    >
      <p id={titleId} className="text-sm font-semibold text-foreground">
        {t('tenderTitle')}
      </p>
      <ul className="space-y-0.5 text-xs text-emerald-800 dark:text-emerald-300">
        {offers.map((offer) => (
          <li key={offer.id}>
            {t('tenderOfferLine', {
              name: offer.name,
              methods: methodList(offer.paymentMethods ?? []),
            })}
          </li>
        ))}
      </ul>
      <div role="radiogroup" aria-labelledby={titleId} className="flex flex-wrap gap-2">
        {options.map((option) => chip(option.key, option.label))}
        {chip(null, t('tenderAny'))}
      </div>
      {note && <p className="text-xs text-muted-foreground">{note}</p>}
    </div>
  );
}

/** The tender choice before a prepaid order exists; the bill is priced for it once created. */
export function usePrepaidOfferTender(
  tenders: readonly TenderOption[],
  liveOffers: readonly LiveTenderOffer[] = [],
) {
  const t = useTranslations('offers');
  const offers = tenderOffers(liveOffers);
  const [selected, setSelected] = useState<string | null>(null);
  const options = offeredTenders(offers, tenders);
  const current = options.some((option) => option.key === selected) ? selected : null;
  return {
    selected: current,
    select: setSelected,
    picker: (onSelect: (key: string | null) => void) => (
      <OfferTenderPicker
        offers={offers}
        options={options}
        selected={current}
        note={current ? t('tenderPrepaidNote') : undefined}
        onSelect={(key) => {
          setSelected(key);
          onSelect(key);
        }}
      />
    ),
  };
}
