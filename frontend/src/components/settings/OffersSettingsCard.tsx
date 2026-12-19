'use client';

import { useEffect, useState } from 'react';
import { Tag } from 'lucide-react';
import { useTranslations } from 'use-intl';
import toast from 'react-hot-toast';
import { Button } from '@/components/ui/button';
import { Toggle } from '@/components/settings/Toggle';
import type { OfferResolution, OffersSettings } from '@/lib/offers';
import { useOffersStore } from '@/store/offers';

type BooleanSetting = Exclude<keyof OffersSettings, 'offers_resolution'>;

export function OffersSettingsCard({ canManage }: { canManage: boolean }) {
  const t = useTranslations('offers');
  const tNav = useTranslations('nav');
  const tCommon = useTranslations('common');
  const settings = useOffersStore((s) => s.settings);
  const loading = useOffersStore((s) => s.settingsLoading);
  const loadError = useOffersStore((s) => s.settingsError);
  const load = useOffersStore((s) => s.loadSettings);
  const save = useOffersStore((s) => s.saveSettings);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    void load();
  }, [load]);

  const persist = async (patch: Partial<OffersSettings>) => {
    if (!canManage || saving || !settings) return;
    setSaving(true);
    try {
      await save(patch);
      toast.success(t('saved'));
    } catch {
      toast.error(tCommon('failedToSave'));
    } finally {
      setSaving(false);
    }
  };

  const disabled = !canManage || saving || loading || !settings;
  const row = (key: BooleanSetting, label: string, hint?: string) => (
    <div className="flex items-center justify-between gap-4">
      <div className="min-w-0 flex-1">
        <p className="font-medium text-foreground">{label}</p>
        {hint && <p className="text-sm text-muted-foreground">{hint}</p>}
      </div>
      <div className="touch-target shrink-0">
        <Toggle
          value={!!settings?.[key]}
          label={label}
          disabled={disabled}
          onChange={(value) => void persist({ [key]: value })}
        />
      </div>
    </div>
  );

  return (
    <div className="rounded-xl border border-border bg-card p-6" data-testid="offers-settings">
      <div className="mb-4 flex items-center gap-2">
        <Tag size={20} className="text-muted-foreground" />
        <h2 className="font-semibold text-foreground">{tNav('offers')}</h2>
      </div>

      {loadError && (
        <div
          role="alert"
          className="mb-4 flex items-center justify-between gap-3 rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900 dark:border-amber-500/40 dark:bg-amber-500/10 dark:text-amber-200"
        >
          <span>{t('loadFailed')}</span>
          <Button size="sm" variant="outline" className="touch-target" onClick={() => void load()}>
            {t('reload')}
          </Button>
        </div>
      )}

      <div className="space-y-5">
        {row('offers_enabled', t('turnOnOffers'), t('turnOnOffersHint'))}
        {settings && (
          <>
            <label className="flex items-center justify-between gap-4">
              <span className="font-medium text-foreground">{t('whenOverlap')}</span>
              <select
                value={settings.offers_resolution}
                disabled={disabled}
                onChange={(event) =>
                  void persist({ offers_resolution: event.target.value as OfferResolution })
                }
                className="min-h-11 w-56 rounded-lg border border-border bg-card px-3 text-sm outline-none focus:ring-1 focus:ring-brand disabled:opacity-50"
              >
                <option value="best_for_customer">{t('bestForCustomer')}</option>
                <option value="priority">{t('highestPriority')}</option>
              </select>
            </label>
            {row('offers_allow_manual_discount', t('allowManualDiscount'))}
            {row('offers_remove_requires_pin', t('removeNeedsPin'))}
          </>
        )}
      </div>
    </div>
  );
}
