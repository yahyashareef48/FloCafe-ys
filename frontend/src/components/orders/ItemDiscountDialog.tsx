'use client';

import { useEffect, useState } from 'react';
import { Loader2, Percent } from 'lucide-react';
import toast from 'react-hot-toast';
import { useTranslations } from 'use-intl';
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { CurrencyTouchNumberPad } from '@/components/pos/TouchNumberPad';
import { ManagerApprovalFields, approvalFrom } from '@/components/offers/pos/ManagerApprovalFields';
import api, { createOperationReference, operationHeaders } from '@/lib/api';
import {
  defaultDiscountTypeForMode,
  isDiscountTypeAllowed,
  normalizeDiscountMode,
  type DiscountMode,
  type DiscountType,
} from '@/lib/discount-settings';
import { getDiscountInputStep } from '@/lib/currency-input';
import { formatItemHeading } from '@/lib/printer/item-heading';
import { isManualDiscountBlocked } from '@/lib/offer-selections';
import type { OrderItem } from '@/lib/types';
import { useCurrencyUnitAdapter } from '@/hooks/useCurrencyUnitAdapter';
import { useFormatCurrency } from '@/hooks/useFormatCurrency';
import { useManagerApprovers } from '@/hooks/useManagerApprovers';
import { usePadOnlyAmountEntry } from '@/hooks/usePadOnlyAmountEntry';

interface DiscountSettings {
  mode: DiscountMode;
  requiresApproval: boolean;
  maxPercentage: number;
  maxAmount: number;
}

/** Discount on one order line, within the store's discount mode and caps. */
export function ItemDiscountDialog({
  orderId,
  item,
  onClose,
  onSaved,
}: {
  orderId: number;
  item: OrderItem;
  onClose: () => void;
  onSaved: () => unknown;
}) {
  const t = useTranslations('offers');
  const tPos = useTranslations('pos');
  const tCommon = useTranslations('common');
  const fmt = useFormatCurrency();
  const unit = useCurrencyUnitAdapter();
  const padOnly = usePadOnlyAmountEntry();
  const approvers = useManagerApprovers();
  const [settings, setSettings] = useState<DiscountSettings | null>(null);
  const [type, setType] = useState<DiscountType>('percentage');
  const [value, setValue] = useState('');
  const [approverId, setApproverId] = useState<string | null>(null);
  const [pin, setPin] = useState('');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let cancelled = false;
    api
      .get('/settings/discount')
      .then(({ data }) => {
        if (cancelled) return;
        const mode = normalizeDiscountMode(data?.discount_mode);
        setSettings({
          mode,
          requiresApproval: Boolean(data?.discount_requires_approval),
          maxPercentage: Number(data?.discount_max_percentage ?? 25) || 0,
          maxAmount: Number(data?.discount_max_amount ?? 0) || 0,
        });
        setType(defaultDiscountTypeForMode(mode));
      })
      .catch(() => {
        if (!cancelled) setSettings(null);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const max =
    type === 'percentage'
      ? settings && settings.maxPercentage > 0
        ? Math.min(100, settings.maxPercentage)
        : 100
      : settings && settings.maxAmount > 0
        ? unit.toDisplay(settings.maxAmount)
        : undefined;
  const numeric = Number(value);
  const approval = settings?.requiresApproval ? approvalFrom(approvers, approverId, pin) : null;
  const valid =
    Boolean(settings) &&
    settings?.mode !== 'none' &&
    Number.isFinite(numeric) &&
    numeric > 0 &&
    (max === undefined || numeric <= max) &&
    (!settings?.requiresApproval || Boolean(approval));

  const save = async () => {
    if (!valid || saving) return;
    setSaving(true);
    try {
      await api.patch(
        `/orders/${orderId}/items/${item.id}/discount`,
        {
          discount_type: type,
          discount_value: type === 'amount' ? unit.toStored(numeric) : numeric,
          ...(approval
            ? { override_pin: approval.overridePin, approver_id: approval.approverId }
            : {}),
        },
        { headers: operationHeaders(createOperationReference()) },
      );
      toast.success(t('itemDiscountSaved'));
      await onSaved();
      onClose();
    } catch (error) {
      const response = (error as { response?: { status?: number; data?: unknown } }).response;
      const data = (response?.data ?? {}) as { error?: unknown; requiresApproval?: unknown };
      const message = isManualDiscountBlocked(error)
        ? t('manualDiscountBlocked')
        : response?.status === 403 && data.requiresApproval === true
          ? t('managerPinNeeded')
          : response?.status === 403 && typeof data.error === 'string' && /pin/i.test(data.error)
            ? t('pinInvalid')
            : t('itemDiscountFailed');
      toast.error(message);
      setPin('');
    } finally {
      setSaving(false);
    }
  };

  const typeButton = (option: DiscountType, label: string) =>
    settings && isDiscountTypeAllowed(settings.mode, option) ? (
      <button
        type="button"
        onClick={() => {
          setType(option);
          setValue('');
        }}
        aria-pressed={type === option}
        className={`touch-target flex-1 gap-1.5 text-sm font-medium transition-colors ${
          type === option ? 'bg-brand text-white' : 'bg-card text-muted-foreground hover:bg-muted'
        }`}
      >
        {option === 'percentage' && <Percent size={14} />}
        {label}
      </button>
    ) : null;

  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next && !saving) onClose();
      }}
    >
      <DialogContent className="sm:max-w-sm" data-testid="item-discount-dialog">
        <DialogHeader>
          <DialogTitle>
            {t('itemDiscountTitle', {
              item: formatItemHeading(item.product_name, item.variant_selection),
            })}
          </DialogTitle>
        </DialogHeader>
        {!settings ? (
          <div className="flex justify-center py-6">
            <Loader2 size={20} className="animate-spin text-muted-foreground" />
          </div>
        ) : (
          <div className="space-y-3">
            <div className="flex overflow-hidden rounded-lg border border-border">
              {typeButton('percentage', tPos('percentage'))}
              {typeButton('amount', tPos('flatAmount'))}
            </div>
            <div className="relative">
              <span className="absolute start-3 top-1/2 -translate-y-1/2 text-sm text-muted-foreground">
                {type === 'percentage' ? '%' : unit.label}
              </span>
              <input
                type="number"
                value={value}
                onChange={(event) => setValue(event.target.value)}
                min="0"
                max={max}
                step={getDiscountInputStep(unit.maxDecimals, type)}
                inputMode="none"
                readOnly={padOnly}
                aria-label={t('itemDiscount')}
                data-testid="item-discount-value"
                className="min-h-11 w-full rounded-lg border border-border bg-card py-2 pe-3 ps-8 text-sm outline-none focus:ring-2 focus:ring-brand"
              />
            </div>
            {max !== undefined && (
              <p className="text-xs text-muted-foreground">
                {t('itemDiscountMax', {
                  max: type === 'percentage' ? `${max}%` : fmt(settings.maxAmount),
                })}
              </p>
            )}
            <CurrencyTouchNumberPad
              value={value}
              onChange={setValue}
              ariaLabel={tPos('numericKeypad')}
              clearLabel={tPos('clearAmount')}
              backspaceLabel={tPos('backspaceAmount')}
              currencyMaxDecimals={unit.maxDecimals}
              amountTarget="discount"
              discountType={type}
              max={max}
            />
            {settings.requiresApproval && (
              <ManagerApprovalFields
                idPrefix="itemDiscount"
                approvers={approvers}
                approverId={approverId}
                onApproverChange={setApproverId}
                pin={pin}
                onPinChange={setPin}
                disabled={saving}
              />
            )}
          </div>
        )}
        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={saving}>
            {tCommon('cancel')}
          </Button>
          <Button onClick={() => void save()} disabled={!valid || saving}>
            {saving && <Loader2 size={14} className="animate-spin" />}
            {t('itemDiscount')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
