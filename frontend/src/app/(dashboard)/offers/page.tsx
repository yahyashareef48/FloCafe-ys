'use client';

import { useEffect, useMemo, useState } from 'react';
import { Archive, Copy, Pause, Play, Plus, Search, Tag } from 'lucide-react';
import { useTranslations } from 'use-intl';
import toast from 'react-hot-toast';
import { Button } from '@/components/ui/button';
import { useConfirm } from '@/hooks/use-confirm';
import api from '@/lib/api';
import { tenantCan } from '@/lib/permissions';
import { cn } from '@/lib/utils';
import type { Category, Product } from '@/lib/types';
import type { CustomPaymentMethod } from '@/lib/payment-methods';
import type { OfferRow, OfferState } from '@/lib/offers';
import { useAuthStore } from '@/store/auth';
import { useChargesStore } from '@/store/charges';
import { useOffersStore, type OfferAction } from '@/store/offers';
import {
  OFFER_ACTIVATION_LABEL_KEYS,
  OFFER_KIND_LABEL_KEYS,
  OfferEditor,
} from '@/components/offers/OfferEditor';
import { OfferCatalogContext, type OfferCatalog } from '@/components/offers/TargetsPicker';
import { OfferPerformance } from '@/components/offers/OfferPerformance';
import { useScheduleSummary } from '@/components/offers/ScheduleBuilder';

type StateFilter = 'all' | OfferState;

const STATE_LABEL_KEYS = {
  live: 'stateLive',
  scheduled: 'stateScheduled',
  paused: 'statePaused',
  ended: 'stateEnded',
  archived: 'stateArchived',
} as const satisfies Record<OfferState, string>;

const STATE_STYLES: Record<OfferState, string> = {
  live: 'bg-emerald-100 text-emerald-800 dark:bg-emerald-500/15 dark:text-emerald-300',
  scheduled: 'bg-sky-100 text-sky-800 dark:bg-sky-500/15 dark:text-sky-300',
  paused: 'bg-amber-100 text-amber-800 dark:bg-amber-500/15 dark:text-amber-300',
  ended: 'bg-muted text-muted-foreground',
  archived: 'bg-muted text-muted-foreground',
};

const FILTERS: StateFilter[] = ['all', 'live', 'scheduled', 'paused', 'ended', 'archived'];

export default function OffersPage() {
  const t = useTranslations('offers');
  const tNav = useTranslations('nav');
  const tCommon = useTranslations('common');
  const currentTenant = useAuthStore((s) => s.currentTenant);
  const canManage = tenantCan(currentTenant, 'offers.manage');
  const canViewStats = tenantCan(currentTenant, 'reports.view');
  const { confirm, ConfirmDialog } = useConfirm();
  const summary = useScheduleSummary();

  const offers = useOffersStore((s) => s.offers);
  const loading = useOffersStore((s) => s.loading);
  const error = useOffersStore((s) => s.error);
  const loadOffers = useOffersStore((s) => s.loadOffers);
  const runAction = useOffersStore((s) => s.runAction);
  const charges = useChargesStore((s) => s.charges);
  const loadCharges = useChargesStore((s) => s.load);

  const [view, setView] = useState<'list' | 'performance'>('list');
  const showPerformance = view === 'performance' && canViewStats;
  const [filter, setFilter] = useState<StateFilter>('all');
  const [query, setQuery] = useState('');
  const [editor, setEditor] = useState<{ offer: OfferRow | null } | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [catalog, setCatalog] = useState<Omit<OfferCatalog, 'charges'>>({
    products: [],
    categories: [],
    paymentMethods: [],
  });

  useEffect(() => {
    void loadOffers();
  }, [loadOffers]);

  useEffect(() => {
    if (!canManage) return;
    const controller = new AbortController();
    const signal = controller.signal;
    void loadCharges();
    void Promise.all([
      api.get('/products', { signal }).catch(() => ({ data: {} })),
      api.get('/categories', { signal }).catch(() => ({ data: {} })),
      api.get('/payment-methods', { signal }).catch(() => ({ data: {} })),
    ]).then(([productsRes, categoriesRes, methodsRes]) => {
      if (signal.aborted) return;
      setCatalog({
        products: (productsRes.data?.products as Product[]) ?? [],
        categories: (categoriesRes.data?.categories as Category[]) ?? [],
        paymentMethods: (methodsRes.data?.payment_methods as CustomPaymentMethod[]) ?? [],
      });
    });
    return () => controller.abort();
  }, [canManage, loadCharges]);

  const catalogValue = useMemo(() => ({ ...catalog, charges }), [catalog, charges]);

  const counts = useMemo(() => {
    const result: Record<StateFilter, number> = {
      all: 0,
      live: 0,
      scheduled: 0,
      paused: 0,
      ended: 0,
      archived: 0,
    };
    for (const offer of offers) {
      result[offer.state] += 1;
      if (offer.state !== 'archived') result.all += 1;
    }
    return result;
  }, [offers]);

  const needle = query.trim().toLowerCase();
  const visible = offers.filter((offer) => {
    if (filter === 'all' ? offer.state === 'archived' : offer.state !== filter) return false;
    return !needle || offer.name.toLowerCase().includes(needle);
  });

  const act = async (offer: OfferRow, action: OfferAction) => {
    if (action === 'archive') {
      const ok = await confirm(t('archiveConfirm', { name: offer.name }), {
        destructive: true,
        confirmLabel: t('archive'),
      });
      if (!ok) return;
    }
    setBusyId(offer.id);
    try {
      const row = await runAction(offer.id, action);
      if (action === 'duplicate') setEditor({ offer: row });
    } catch {
      toast.error(t('actionFailed'));
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="dashboard-scroll-shell flex h-full min-h-0 flex-col" data-testid="offers-page">
      <div className="mb-4 flex shrink-0 items-center justify-between gap-3">
        <h1 className="text-2xl font-bold text-foreground">{tNav('offers')}</h1>
        {canManage && (
          <Button
            className="touch-target"
            onClick={() => setEditor({ offer: null })}
            data-testid="offer-new"
          >
            <Plus size={16} className="me-1" /> {t('newOffer')}
          </Button>
        )}
      </div>

      {canViewStats && (
        <div role="tablist" className="mb-3 flex shrink-0 gap-1 border-b border-border">
          {(['list', 'performance'] as const).map((value) => (
            <button
              key={value}
              type="button"
              role="tab"
              aria-selected={view === value}
              onClick={() => setView(value)}
              className={cn(
                'touch-target -mb-px border-b-2 px-4 text-sm font-medium transition-colors',
                view === value
                  ? 'border-brand text-foreground'
                  : 'border-transparent text-muted-foreground hover:text-foreground',
              )}
              data-testid={`offers-tab-${value}`}
            >
              {t(value === 'list' ? 'tabList' : 'tabPerformance')}
            </button>
          ))}
        </div>
      )}

      {showPerformance && (
        <div className="min-h-0 flex-1 overflow-y-auto">
          <OfferPerformance />
        </div>
      )}

      <div
        className={cn(
          'mb-3 flex shrink-0 flex-wrap items-center gap-2',
          showPerformance && 'hidden',
        )}
      >
        {FILTERS.map((value) => (
          <button
            key={value}
            type="button"
            aria-pressed={filter === value}
            onClick={() => setFilter(value)}
            className={cn(
              'touch-target gap-1.5 rounded-full border px-4 text-sm font-medium transition-colors',
              filter === value
                ? 'border-brand bg-brand text-white'
                : 'border-border bg-card text-foreground hover:bg-muted',
            )}
          >
            {value === 'all' ? t('filterAll') : t(STATE_LABEL_KEYS[value])}
            <span className="tabular-nums opacity-70">{counts[value]}</span>
          </button>
        ))}
        <div className="relative ms-auto w-full sm:w-64">
          <Search
            size={16}
            className="absolute start-3 top-1/2 -translate-y-1/2 text-muted-foreground"
          />
          <input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={tCommon('search')}
            className="w-full min-h-11 rounded-lg border border-border bg-card ps-9 pe-3 text-sm outline-none focus:ring-2 focus:ring-brand"
          />
        </div>
      </div>

      {error && !showPerformance && (
        <div
          role="alert"
          className="mb-3 flex items-center justify-between gap-3 rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900 dark:border-amber-500/40 dark:bg-amber-500/10 dark:text-amber-200"
        >
          <span>{t('loadFailed')}</span>
          <Button
            size="sm"
            variant="outline"
            className="touch-target"
            onClick={() => void loadOffers()}
          >
            {t('reload')}
          </Button>
        </div>
      )}

      <div className={cn('min-h-0 flex-1 overflow-y-auto', showPerformance && 'hidden')}>
        {!loading && !error && visible.length === 0 && (
          <div className="flex flex-col items-center justify-center gap-2 py-16 text-muted-foreground">
            <Tag size={32} />
            <p className="text-sm">{offers.length === 0 ? t('empty') : tCommon('noResults')}</p>
          </div>
        )}
        <ul className="space-y-2">
          {visible.map((offer) => {
            const busy = busyId === offer.id;
            return (
              <li
                key={offer.id}
                className="flex flex-wrap items-center gap-3 rounded-xl border border-border bg-card p-3"
                data-testid="offer-row"
              >
                <button
                  type="button"
                  onClick={() => setEditor({ offer })}
                  className="min-h-11 min-w-0 flex-1 text-start"
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="truncate font-semibold text-foreground">{offer.name}</span>
                    <span
                      className={cn(
                        'rounded-full px-2 py-0.5 text-xs font-medium',
                        STATE_STYLES[offer.state],
                      )}
                    >
                      {t(STATE_LABEL_KEYS[offer.state])}
                    </span>
                  </div>
                  <p className="mt-0.5 text-xs text-muted-foreground">
                    {t(OFFER_KIND_LABEL_KEYS[offer.kind])}
                    {' · '}
                    {t(OFFER_ACTIVATION_LABEL_KEYS[offer.activation])}
                    {' · '}
                    {summary(offer.definition.schedule)}
                  </p>
                </button>
                {canManage && (
                  <div className="flex shrink-0 items-center gap-1">
                    {offer.status === 'active' && (
                      <RowAction
                        label={t('pause')}
                        disabled={busy}
                        onClick={() => void act(offer, 'pause')}
                      >
                        <Pause size={16} />
                      </RowAction>
                    )}
                    {offer.status === 'paused' && (
                      <RowAction
                        label={t('resume')}
                        disabled={busy}
                        onClick={() => void act(offer, 'resume')}
                      >
                        <Play size={16} />
                      </RowAction>
                    )}
                    <RowAction
                      label={t('duplicate')}
                      disabled={busy}
                      onClick={() => void act(offer, 'duplicate')}
                    >
                      <Copy size={16} />
                    </RowAction>
                    {offer.status !== 'archived' && (
                      <RowAction
                        label={t('archive')}
                        disabled={busy}
                        onClick={() => void act(offer, 'archive')}
                      >
                        <Archive size={16} />
                      </RowAction>
                    )}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      </div>

      <OfferCatalogContext.Provider value={catalogValue}>
        <OfferEditor
          open={editor !== null}
          offer={editor?.offer ?? null}
          canManage={canManage && editor?.offer?.status !== 'archived'}
          onClose={() => setEditor(null)}
        />
      </OfferCatalogContext.Provider>
      {ConfirmDialog}
    </div>
  );
}

function RowAction({
  label,
  disabled,
  onClick,
  children,
}: {
  label: string;
  disabled: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <Button
      type="button"
      variant="ghost"
      className="touch-target"
      aria-label={label}
      title={label}
      disabled={disabled}
      onClick={onClick}
    >
      {children}
    </Button>
  );
}
