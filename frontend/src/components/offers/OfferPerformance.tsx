'use client';

import { useEffect, useState } from 'react';
import { Info } from 'lucide-react';
import { useLocale, useTranslations } from 'use-intl';
import { Button } from '@/components/ui/button';
import { useFormatCurrency } from '@/hooks/useFormatCurrency';
import api from '@/lib/api';
import { useAuthStore } from '@/store/auth';
import { businessDateForInstant } from '@shared/business-date';

/** One row of `GET /api/offers/stats`; `by_hour` is the discount per store-local hour. */
export interface OfferStatsRow {
  offer_id: string;
  name: string;
  applications: number;
  units: number;
  discount: number;
  net_sales: number;
  by_hour: number[];
}

type StatsResult = { key: string; rows: OfferStatsRow[] | null };

const INPUT_CLASS =
  'min-h-11 rounded-lg border border-border bg-card px-3 text-sm text-foreground [color-scheme:light] focus:outline-none focus:ring-2 focus:ring-brand dark:[color-scheme:dark]';

function hourLabel(hour: number, locale: string): string {
  return new Intl.DateTimeFormat(locale, { hour: 'numeric', timeZone: 'UTC' }).format(
    new Date(Date.UTC(2000, 0, 1, hour)),
  );
}

export function OfferPerformance() {
  const t = useTranslations('offers');
  const locale = useLocale();
  const fmt = useFormatCurrency();
  const tenant = useAuthStore((s) => s.currentTenant);
  const [today] = useState(() =>
    businessDateForInstant({
      instant: new Date(),
      timezone: tenant?.timezone || Intl.DateTimeFormat().resolvedOptions().timeZone,
      startTime: tenant?.business_day_start_time || '00:00',
    }),
  );
  const [from, setFrom] = useState(today);
  const [to, setTo] = useState(today);
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<StatsResult | null>(null);
  const requestKey = `${from}|${to}|${attempt}`;

  useEffect(() => {
    const controller = new AbortController();
    api
      .get('/offers/stats', { params: { from, to }, signal: controller.signal })
      .then(({ data }) =>
        setResult({
          key: requestKey,
          rows: Array.isArray(data?.offers) ? (data.offers as OfferStatsRow[]) : [],
        }),
      )
      .catch(() => {
        if (!controller.signal.aborted) setResult({ key: requestKey, rows: null });
      });
    return () => controller.abort();
  }, [from, to, requestKey]);

  const loading = result?.key !== requestKey;
  const rows = loading ? null : result?.rows;
  const failed = !loading && result?.rows === null;

  return (
    <div className="space-y-3" data-testid="offer-performance">
      <p className="flex items-start gap-2 rounded-lg border border-border bg-muted/40 p-3 text-sm text-muted-foreground">
        <Info size={16} className="mt-0.5 shrink-0" />
        <span>{t('perfRetention')}</span>
      </p>

      <div className="flex flex-wrap items-end gap-3">
        <label className="flex flex-col gap-1 text-xs font-medium text-muted-foreground">
          {t('startDate')}
          <input
            type="date"
            value={from}
            max={today}
            onChange={(event) => {
              const value = event.target.value;
              if (!value) return;
              setFrom(value);
              if (value > to) setTo(value);
            }}
            className={INPUT_CLASS}
            data-testid="offer-performance-from"
          />
        </label>
        <label className="flex flex-col gap-1 text-xs font-medium text-muted-foreground">
          {t('endDate')}
          <input
            type="date"
            value={to}
            min={from}
            max={today}
            onChange={(event) => {
              const value = event.target.value;
              if (!value) return;
              setTo(value);
              if (value < from) setFrom(value);
            }}
            className={INPUT_CLASS}
            data-testid="offer-performance-to"
          />
        </label>
      </div>

      {failed && (
        <div
          role="alert"
          className="flex items-center justify-between gap-3 rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900 dark:border-amber-500/40 dark:bg-amber-500/10 dark:text-amber-200"
        >
          <span>{t('perfLoadFailed')}</span>
          <Button
            size="sm"
            variant="outline"
            className="touch-target"
            onClick={() => setAttempt((value) => value + 1)}
          >
            {t('reload')}
          </Button>
        </div>
      )}

      {rows && rows.length === 0 && (
        <p className="py-12 text-center text-sm text-muted-foreground">{t('perfEmpty')}</p>
      )}

      {rows && rows.length > 0 && (
        <ul className="space-y-2">
          {rows.map((row) => (
            <OfferStatsCard
              key={row.offer_id}
              row={row}
              fmt={fmt}
              locale={locale}
              labels={{
                applications: t('perfApplications'),
                units: t('perfUnits'),
                discount: t('perfDiscount'),
                netSales: t('perfNetSales'),
                byHour: t('perfByHour'),
              }}
            />
          ))}
        </ul>
      )}
    </div>
  );
}

function OfferStatsCard({
  row,
  fmt,
  locale,
  labels,
}: {
  row: OfferStatsRow;
  fmt: (amount: number) => string;
  locale: string;
  labels: {
    applications: string;
    units: string;
    discount: string;
    netSales: string;
    byHour: string;
  };
}) {
  const hours = Array.from({ length: 24 }, (_, hour) => Number(row.by_hour?.[hour] ?? 0));
  const peak = Math.max(0, ...hours);
  const stats = [
    { label: labels.applications, value: row.applications.toLocaleString(locale) },
    {
      label: labels.units,
      value: row.units.toLocaleString(locale, { maximumFractionDigits: 3 }),
    },
    { label: labels.discount, value: fmt(row.discount) },
    { label: labels.netSales, value: fmt(row.net_sales) },
  ];
  return (
    <li className="rounded-xl border border-border bg-card p-3" data-testid="offer-performance-row">
      <p className="truncate font-semibold text-foreground">{row.name}</p>
      <dl className="mt-2 grid grid-cols-2 gap-2 sm:grid-cols-4">
        {stats.map((stat) => (
          <div key={stat.label}>
            <dt className="text-xs text-muted-foreground">{stat.label}</dt>
            <dd className="text-sm font-semibold tabular-nums text-foreground">{stat.value}</dd>
          </div>
        ))}
      </dl>
      <p className="mt-3 text-xs text-muted-foreground">{labels.byHour}</p>
      {/* A time axis reads left to right in every language. */}
      <div dir="ltr">
        <div className="mt-1 flex h-12 items-end gap-px" role="img" aria-label={labels.byHour}>
          {hours.map((amount, hour) => (
            <div
              key={hour}
              className="flex h-full flex-1 items-end rounded-sm bg-muted"
              title={`${hourLabel(hour, locale)} · ${fmt(amount)}`}
            >
              <div
                className="w-full rounded-sm bg-brand"
                style={{ height: peak > 0 ? `${Math.round((amount / peak) * 100)}%` : '0%' }}
              />
            </div>
          ))}
        </div>
        <div className="mt-1 flex justify-between text-[10px] text-muted-foreground">
          <span>{hourLabel(0, locale)}</span>
          <span>{hourLabel(12, locale)}</span>
          <span>{hourLabel(23, locale)}</span>
        </div>
      </div>
    </li>
  );
}
