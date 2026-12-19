'use client';

import { useEffect, useState } from 'react';
import { Download, Plus, Sparkles } from 'lucide-react';
import { useLocale, useTranslations } from 'use-intl';
import toast from 'react-hot-toast';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { useFormatDate } from '@/hooks/useFormatDate';
import { formatLocalDate, type OfferCoupon, type OfferRow } from '@/lib/offers';
import {
  addCoupon,
  downloadCouponsCsv,
  generateCoupons,
  listCoupons,
  setCouponActive,
} from '@/store/offers';
import { NumberPadScope, OfferNumberField } from './fields';

type CouponDialog = 'single' | 'batch' | null;

const COUPON_CODE_RE = /^[A-Za-z0-9_-]{1,32}$/;

function sortCoupons(coupons: OfferCoupon[]): OfferCoupon[] {
  return [...coupons].sort((a, b) => b.created_at.localeCompare(a.created_at));
}

export function CouponsPanel({ offer, canManage }: { offer: OfferRow; canManage: boolean }) {
  const t = useTranslations('offers');
  const tCommon = useTranslations('common');
  const locale = useLocale();
  const { formatDate } = useFormatDate();
  const [coupons, setCoupons] = useState<OfferCoupon[]>([]);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [dialog, setDialog] = useState<CouponDialog>(null);
  const [busy, setBusy] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);

  const [code, setCode] = useState('');
  const [maxUses, setMaxUses] = useState<number | undefined>(undefined);
  const [validFrom, setValidFrom] = useState('');
  const [validTo, setValidTo] = useState('');
  const [count, setCount] = useState<number | undefined>(10);
  const [prefix, setPrefix] = useState('');

  useEffect(() => {
    let cancelled = false;
    listCoupons(offer.id)
      .then((rows) => {
        if (cancelled) return;
        setCoupons(sortCoupons(rows));
        setFailed(false);
      })
      .catch(() => {
        if (!cancelled) setFailed(true);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [offer.id, reloadKey]);

  const reload = () => {
    setLoading(true);
    setReloadKey((key) => key + 1);
  };

  const openDialog = (next: CouponDialog) => {
    setCode('');
    setMaxUses(undefined);
    setValidFrom('');
    setValidTo('');
    setCount(10);
    setPrefix('');
    setDialog(next);
  };

  const merge = (added: OfferCoupon[]) => {
    setCoupons((current) => {
      const byCode = new Map(current.map((coupon) => [coupon.code, coupon]));
      for (const coupon of added) byCode.set(coupon.code, coupon);
      return sortCoupons([...byCode.values()]);
    });
  };

  const submit = async () => {
    if (busy) return;
    setBusy(true);
    try {
      if (dialog === 'single') {
        merge(
          await addCoupon(offer.id, {
            code: code.trim().toUpperCase(),
            ...(maxUses ? { max_uses: maxUses } : {}),
            ...(validFrom ? { valid_from: validFrom } : {}),
            ...(validTo ? { valid_to: validTo } : {}),
          }),
        );
      } else if (dialog === 'batch' && count) {
        merge(
          await generateCoupons(offer.id, {
            count,
            ...(prefix.trim() ? { prefix: prefix.trim().toUpperCase() } : {}),
          }),
        );
      }
      setDialog(null);
    } catch {
      toast.error(t('actionFailed'));
    } finally {
      setBusy(false);
    }
  };

  const toggleActive = async (coupon: OfferCoupon) => {
    try {
      const updated = await setCouponActive(coupon.code, !coupon.is_active);
      merge([updated ?? { ...coupon, is_active: !coupon.is_active }]);
    } catch {
      toast.error(t('actionFailed'));
    }
  };

  const download = async () => {
    try {
      await downloadCouponsCsv(offer.id, `offer-codes-${offer.id}.csv`);
    } catch {
      toast.error(tCommon('downloadFailed'));
    }
  };

  const singleValid =
    COUPON_CODE_RE.test(code.trim()) && (!validFrom || !validTo || validFrom <= validTo);
  const batchValid =
    !!count &&
    count >= 1 &&
    count <= 1000 &&
    (!prefix.trim() || COUPON_CODE_RE.test(prefix.trim()));

  return (
    <div className="space-y-4" data-testid="offer-coupons">
      <div className="flex flex-wrap gap-2">
        {canManage && (
          <>
            <Button type="button" className="touch-target" onClick={() => openDialog('single')}>
              <Plus size={14} className="me-1" />
              {t('addCode')}
            </Button>
            <Button
              type="button"
              variant="outline"
              className="touch-target"
              onClick={() => openDialog('batch')}
            >
              <Sparkles size={14} className="me-1" />
              {t('generateCodes')}
            </Button>
          </>
        )}
        <Button
          type="button"
          variant="outline"
          className="touch-target"
          disabled={coupons.length === 0}
          onClick={() => void download()}
        >
          <Download size={14} className="me-1" />
          {t('downloadCodes')}
        </Button>
      </div>

      {failed && (
        <div
          role="alert"
          className="flex items-center justify-between gap-3 rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900 dark:border-amber-500/40 dark:bg-amber-500/10 dark:text-amber-200"
        >
          <span>{t('loadFailed')}</span>
          <Button size="sm" variant="outline" className="touch-target" onClick={reload}>
            {t('reload')}
          </Button>
        </div>
      )}

      {!loading && !failed && coupons.length === 0 && (
        <p className="py-6 text-center text-sm text-muted-foreground">{t('noCodes')}</p>
      )}

      <ul className="divide-y divide-border rounded-xl border border-border">
        {coupons.map((coupon) => (
          <li key={coupon.code} className="flex items-center justify-between gap-3 px-3 py-2">
            <div className="min-w-0">
              <p
                className={`font-mono text-sm font-semibold ${coupon.is_active ? 'text-foreground' : 'text-muted-foreground line-through'}`}
              >
                {coupon.code}
              </p>
              <p className="text-xs text-muted-foreground">
                {coupon.max_uses
                  ? t('usesOf', { used: coupon.uses_count, max: coupon.max_uses })
                  : t('uses', { used: coupon.uses_count })}
                {coupon.valid_from || coupon.valid_to
                  ? ` · ${[coupon.valid_from, coupon.valid_to]
                      .map((date) => (date ? formatLocalDate(date.slice(0, 10), locale) : '…'))
                      .join(' – ')}`
                  : ''}
                {' · '}
                {formatDate(coupon.created_at)}
              </p>
            </div>
            {canManage && (
              <Button
                type="button"
                variant="outline"
                className="touch-target shrink-0"
                onClick={() => void toggleActive(coupon)}
              >
                {coupon.is_active ? t('turnOff') : t('turnOn')}
              </Button>
            )}
          </li>
        ))}
      </ul>

      <Dialog open={dialog !== null} onOpenChange={(open) => !open && setDialog(null)}>
        <DialogContent className="max-h-[90vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>{dialog === 'batch' ? t('generateCodes') : t('addCode')}</DialogTitle>
          </DialogHeader>
          <NumberPadScope>
            {dialog === 'single' ? (
              <div className="space-y-3">
                <label className="block">
                  <span className="text-sm text-muted-foreground">{t('code')}</span>
                  <input
                    autoFocus
                    value={code}
                    maxLength={32}
                    onChange={(event) => setCode(event.target.value.toUpperCase())}
                    className="mt-1 w-full min-h-11 rounded-lg border border-border bg-background px-3 py-2 font-mono text-sm uppercase outline-none focus:ring-2 focus:ring-brand"
                  />
                </label>
                <OfferNumberField
                  kind="int"
                  label={t('maxUses')}
                  value={maxUses}
                  max={1000000}
                  onChange={setMaxUses}
                />
                <div className="grid grid-cols-2 gap-3">
                  <label className="block">
                    <span className="text-sm text-muted-foreground">{t('startDate')}</span>
                    <input
                      type="date"
                      value={validFrom}
                      onChange={(event) => setValidFrom(event.target.value)}
                      className="mt-1 w-full min-h-11 rounded-lg border border-border bg-background px-3 py-2 text-sm"
                    />
                  </label>
                  <label className="block">
                    <span className="text-sm text-muted-foreground">{t('endDate')}</span>
                    <input
                      type="date"
                      value={validTo}
                      onChange={(event) => setValidTo(event.target.value)}
                      className="mt-1 w-full min-h-11 rounded-lg border border-border bg-background px-3 py-2 text-sm"
                    />
                  </label>
                </div>
              </div>
            ) : (
              <div className="space-y-3">
                <OfferNumberField
                  kind="int"
                  label={t('howMany')}
                  value={count}
                  max={1000}
                  onChange={setCount}
                />
                <label className="block">
                  <span className="text-sm text-muted-foreground">{t('codePrefix')}</span>
                  <input
                    value={prefix}
                    maxLength={16}
                    onChange={(event) => setPrefix(event.target.value.toUpperCase())}
                    className="mt-1 w-full min-h-11 rounded-lg border border-border bg-background px-3 py-2 font-mono text-sm uppercase outline-none focus:ring-2 focus:ring-brand"
                  />
                </label>
              </div>
            )}
          </NumberPadScope>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              className="touch-target"
              onClick={() => setDialog(null)}
            >
              {tCommon('cancel')}
            </Button>
            <Button
              type="button"
              className="touch-target"
              disabled={busy || (dialog === 'single' ? !singleValid : !batchValid)}
              onClick={() => void submit()}
            >
              {tCommon('save')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
