'use client';

import { useContext, useEffect, useMemo, useRef, useState } from 'react';
import { Plus, Search, Trash2, X } from 'lucide-react';
import { useTranslations } from 'use-intl';
import toast from 'react-hot-toast';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '@/components/ui/sheet';
import api from '@/lib/api';
import { cn } from '@/lib/utils';
import { ORDER_TYPE_LABEL_KEYS } from '@/lib/order-types';
import {
  MAX_COMBO_SLOTS,
  MAX_OFFER_GROUP_QTY,
  MAX_OFFER_NAME_LENGTH,
  MAX_OFFER_PRIORITY,
  MAX_OFFER_TIERS,
  OFFER_KINDS,
  OFFER_ORDER_TYPES,
  type OfferActivation,
  type OfferKind,
  type OfferRow,
} from '@/lib/offers';
import type { Customer } from '@/lib/types';
import { useOffersStore } from '@/store/offers';
import {
  ChipListField,
  ChoiceChip,
  FieldError,
  NumberPadScope,
  OfferNumberField,
  Section,
  Segmented,
  ToggleRow,
  errorWithin,
  useOfferMoney,
} from './fields';
import { OfferCatalogContext, TargetsPicker } from './TargetsPicker';
import { ScheduleBuilder } from './ScheduleBuilder';
import { CouponsPanel } from './CouponsPanel';
import {
  draftFromDefinition,
  emptyDraft,
  paymentMethodChoices,
  validateDraft,
  type OfferDraft,
  type ParamsDrafts,
} from './offer-draft';

export const OFFER_KIND_LABEL_KEYS = {
  item_discount: 'kindItemDiscount',
  buy_x_get_y: 'kindBuyXGetY',
  multi_buy: 'kindMultiBuy',
  order_discount: 'kindOrderDiscount',
  free_item: 'kindFreeItem',
  charge_waiver: 'kindChargeWaiver',
  combo: 'kindCombo',
  cashback_boost: 'kindCashbackBoost',
} as const satisfies Record<OfferKind, string>;

export const OFFER_ACTIVATION_LABEL_KEYS = {
  auto: 'activationAuto',
  manual: 'activationManual',
  coupon: 'activationCoupon',
} as const satisfies Record<OfferActivation, string>;

const BUILT_IN_PAYMENT_METHODS = [
  { key: 'cash', labelKey: 'methodCash' },
  { key: 'card', labelKey: 'methodCard' },
  { key: 'wallet', labelKey: 'methodWallet' },
] as const;

type EditorTab = 'details' | 'codes';

/** Saving an offer only conflicts on its revision (`409 revision_conflict`). */
function isConflict(error: unknown): boolean {
  return (error as { response?: { status?: number } })?.response?.status === 409;
}

function serverField(error: unknown): string | null {
  const data = (error as { response?: { status?: number; data?: { field?: unknown } } })?.response;
  return data?.status === 400 && typeof data.data?.field === 'string' ? data.data.field : null;
}

export function OfferEditor({
  open,
  offer,
  canManage,
  onClose,
}: {
  open: boolean;
  /** null creates a new offer. */
  offer: OfferRow | null;
  canManage: boolean;
  onClose: () => void;
}) {
  return (
    <Sheet open={open} onOpenChange={(next) => !next && onClose()}>
      <SheetContent
        side="right"
        className="w-full gap-0 p-0 sm:max-w-2xl"
        data-testid="offer-editor"
        onOpenAutoFocus={(event) => event.preventDefault()}
      >
        <OfferEditorPanel
          key={offer?.id ?? 'new'}
          offer={offer}
          canManage={canManage}
          onClose={onClose}
        />
      </SheetContent>
    </Sheet>
  );
}

/** Mounted with the sheet content, so each opening starts from the offer as stored. */
function OfferEditorPanel({
  offer,
  canManage,
  onClose,
}: {
  offer: OfferRow | null;
  canManage: boolean;
  onClose: () => void;
}) {
  const t = useTranslations('offers');
  const tCommon = useTranslations('common');
  const { decimals } = useOfferMoney();
  const createOffer = useOffersStore((s) => s.createOffer);
  const updateOffer = useOffersStore((s) => s.updateOffer);
  const getOffer = useOffersStore((s) => s.getOffer);

  const [saved, setSaved] = useState<OfferRow | null>(offer);
  const [draft, setDraft] = useState<OfferDraft>(() =>
    offer ? draftFromDefinition(offer.definition) : emptyDraft(),
  );
  const [tab, setTab] = useState<EditorTab>('details');
  const [showErrors, setShowErrors] = useState(false);
  const [serverError, setServerError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [conflict, setConflict] = useState(false);

  const validation = useMemo(() => validateDraft(draft, decimals), [draft, decimals]);
  const errorField = serverError ?? (showErrors && !validation.ok ? validation.field : null);
  const readOnly = !canManage;

  const update = (patch: Partial<OfferDraft>) => {
    setServerError(null);
    setDraft((current) => ({ ...current, ...patch }));
  };
  const setParams = <K extends OfferKind>(kind: K, params: ParamsDrafts[K]) => {
    setServerError(null);
    setDraft((current) => ({ ...current, params: { ...current.params, [kind]: params } }));
  };

  const save = async () => {
    if (readOnly || saving) return;
    if (!validation.ok) {
      setShowErrors(true);
      return;
    }
    setSaving(true);
    try {
      const row = saved
        ? await updateOffer(saved.id, validation.definition, saved.revision)
        : await createOffer(validation.definition);
      toast.success(t('saved'));
      if (!saved && row.activation === 'coupon') {
        setSaved(row);
        setDraft(draftFromDefinition(row.definition));
        setTab('codes');
        return;
      }
      onClose();
    } catch (error) {
      if (isConflict(error)) {
        setConflict(true);
        return;
      }
      const field = serverField(error);
      if (field) {
        setServerError(field);
        return;
      }
      toast.error(tCommon('failedToSave'));
    } finally {
      setSaving(false);
    }
  };

  const reloadLatest = async () => {
    if (!saved) return;
    try {
      const { offer: latest } = await getOffer(saved.id);
      setSaved(latest);
      setDraft(draftFromDefinition(latest.definition));
      setConflict(false);
      setShowErrors(false);
    } catch {
      toast.error(t('loadFailed'));
    }
  };

  const showCodes = canManage && draft.activation === 'coupon';

  return (
    <>
      <SheetHeader className="border-b border-border">
        <SheetTitle>{saved ? t('editOffer') : t('newOffer')}</SheetTitle>
        <SheetDescription className="sr-only">{t('editOffer')}</SheetDescription>
        {showCodes && (
          <Segmented
            value={tab}
            onChange={setTab}
            options={[
              { value: 'details', label: t('tabDetails') },
              { value: 'codes', label: t('tabCodes') },
            ]}
          />
        )}
      </SheetHeader>

      <div className="min-h-0 flex-1 overflow-y-auto p-4">
        {tab === 'codes' && showCodes ? (
          saved ? (
            <CouponsPanel offer={saved} canManage={canManage} />
          ) : (
            <p className="py-8 text-center text-sm text-muted-foreground">{t('saveFirst')}</p>
          )
        ) : (
          <NumberPadScope>
            <fieldset disabled={readOnly} className="min-w-0 space-y-4">
              <DetailsSections
                draft={draft}
                errorField={errorField}
                update={update}
                setParams={setParams}
              />
            </fieldset>
          </NumberPadScope>
        )}
      </div>

      {!readOnly && tab === 'details' && (
        <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border p-4">
          {errorField && (
            <p role="alert" className="me-auto text-sm font-medium text-destructive">
              {t('fixErrors')}
            </p>
          )}
          <Button type="button" variant="outline" className="touch-target" onClick={onClose}>
            {tCommon('cancel')}
          </Button>
          <Button
            type="button"
            className="touch-target"
            disabled={saving}
            onClick={() => void save()}
            data-testid="offer-save"
          >
            {saving ? tCommon('saving') : tCommon('save')}
          </Button>
        </div>
      )}

      <Dialog open={conflict} onOpenChange={setConflict}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t('conflictTitle')}</DialogTitle>
            <DialogDescription>{t('conflictBody')}</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              className="touch-target"
              onClick={() => setConflict(false)}
            >
              {tCommon('cancel')}
            </Button>
            <Button type="button" className="touch-target" onClick={() => void reloadLatest()}>
              {t('reload')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

function DetailsSections({
  draft,
  errorField,
  update,
  setParams,
}: {
  draft: OfferDraft;
  errorField: string | null;
  update: (patch: Partial<OfferDraft>) => void;
  setParams: <K extends OfferKind>(kind: K, params: ParamsDrafts[K]) => void;
}) {
  const t = useTranslations('offers');
  const tCommon = useTranslations('common');
  const tOrders = useTranslations('orders');
  const tPos = useTranslations('pos');
  const { paymentMethods } = useContext(OfferCatalogContext);
  const [customerNames, setCustomerNames] = useState<Record<string, string>>({});
  const [pickingCustomer, setPickingCustomer] = useState(false);
  // A stored tender stays on screen after it is deselected, so a mistaken tap can be undone.
  const [loadedPaymentMethods] = useState(() => draft.paymentMethods);

  const orderTypes = draft.channels.orderTypes ?? [];
  const customer = draft.customer;
  const setCustomer = (patch: Partial<OfferDraft['customer']>) => {
    const next = { ...customer, ...patch };
    for (const key of Object.keys(next) as (keyof typeof next)[]) {
      const value = next[key];
      if (value === undefined || (Array.isArray(value) && value.length === 0)) delete next[key];
    }
    update({ customer: next });
  };
  const paymentOptions = paymentMethodChoices(
    [
      ...BUILT_IN_PAYMENT_METHODS.map((method) => ({
        key: method.key,
        label: tPos(method.labelKey),
      })),
      ...paymentMethods
        .filter((method) => method.is_active)
        .map((method) => ({ key: method.name.trim().toLowerCase(), label: method.name })),
    ],
    [...loadedPaymentMethods, ...draft.paymentMethods],
  );

  return (
    <>
      <Section title={t('tabDetails')}>
        <label className="block">
          <span className="text-sm text-muted-foreground">{t('name')}</span>
          <input
            value={draft.name}
            maxLength={MAX_OFFER_NAME_LENGTH}
            onChange={(event) => update({ name: event.target.value })}
            aria-invalid={errorField === 'name' || undefined}
            data-testid="offer-name"
            className={cn(
              'mt-1 w-full min-h-11 rounded-lg border bg-background px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-brand',
              errorField === 'name' ? 'border-destructive' : 'border-border',
            )}
          />
          <FieldError show={errorField === 'name'} />
        </label>
        <div>
          <span className="text-sm text-muted-foreground">{t('kind')}</span>
          <div className="mt-1 grid grid-cols-2 gap-2 md:grid-cols-4">
            {OFFER_KINDS.map((kind) => (
              <button
                key={kind}
                type="button"
                aria-pressed={draft.kind === kind}
                onClick={() => update({ kind })}
                className={cn(
                  'touch-target rounded-lg border px-2 text-sm font-medium',
                  draft.kind === kind
                    ? 'border-brand bg-brand text-white'
                    : 'border-border bg-card text-foreground hover:bg-muted',
                )}
              >
                {t(OFFER_KIND_LABEL_KEYS[kind])}
              </button>
            ))}
          </div>
        </div>
        <div>
          <span className="text-sm text-muted-foreground">{t('activation')}</span>
          <div className="mt-1">
            <Segmented
              label={t('activation')}
              value={draft.activation}
              onChange={(activation) => update({ activation })}
              options={(['auto', 'manual', 'coupon'] as const).map((value) => ({
                value,
                label: t(OFFER_ACTIVATION_LABEL_KEYS[value]),
              }))}
            />
          </div>
          {draft.activation === 'manual' && (
            <div className="mt-2">
              <ToggleRow
                label={t('needsManagerPin')}
                checked={draft.requiresApproval}
                onChange={(requiresApproval) => update({ requiresApproval })}
              />
              <p className="text-xs text-muted-foreground">{t('needsManagerPinHint')}</p>
            </div>
          )}
        </div>
      </Section>

      <Section title={t(OFFER_KIND_LABEL_KEYS[draft.kind])}>
        <KindParams draft={draft} errorField={errorField} update={update} setParams={setParams} />
      </Section>

      <Section title={t('when')}>
        <ScheduleBuilder
          schedule={draft.schedule}
          onChange={(schedule) => update({ schedule })}
          errorField={errorField}
        />
      </Section>

      <Section title={t('where')}>
        <div>
          <span className="text-sm text-muted-foreground">{t('orderTypes')}</span>
          <div className="mt-1 flex flex-wrap gap-2">
            {OFFER_ORDER_TYPES.map((type) => (
              <ChoiceChip
                key={type}
                selected={orderTypes.includes(type)}
                onClick={() => {
                  const next = orderTypes.includes(type)
                    ? orderTypes.filter((candidate) => candidate !== type)
                    : [...orderTypes, type];
                  const channels = { ...draft.channels };
                  if (next.length > 0) channels.orderTypes = next;
                  else delete channels.orderTypes;
                  update({ channels });
                }}
              >
                {tOrders(ORDER_TYPE_LABEL_KEYS[type])}
              </ChoiceChip>
            ))}
          </div>
          <p className="mt-1 text-xs text-muted-foreground">{t('noneMeansAll')}</p>
        </div>
        <ToggleRow
          label={t('includeApps')}
          checked={draft.channels.includeOnlinePlatformOrders}
          onChange={(includeOnlinePlatformOrders) =>
            update({ channels: { ...draft.channels, includeOnlinePlatformOrders } })
          }
        />
        {draft.channels.includeOnlinePlatformOrders && (
          <ChipListField
            label={t('onlyApps')}
            values={draft.channels.onlinePlatforms ?? []}
            invalid={errorWithin(errorField, 'channels.onlinePlatforms')}
            onChange={(values) => {
              const channels = { ...draft.channels };
              if (values.length > 0) channels.onlinePlatforms = values;
              else delete channels.onlinePlatforms;
              update({ channels });
            }}
          />
        )}
        <div>
          <span className="text-sm text-muted-foreground">{t('paymentMethods')}</span>
          <div className="mt-1 flex flex-wrap gap-2">
            {paymentOptions.map((method) => {
              const selected = draft.paymentMethods.includes(method.key);
              return (
                <ChoiceChip
                  key={method.key}
                  selected={selected}
                  onClick={() =>
                    update({
                      paymentMethods: selected
                        ? draft.paymentMethods.filter((key) => key !== method.key)
                        : [...draft.paymentMethods, method.key],
                    })
                  }
                >
                  {method.label}
                </ChoiceChip>
              );
            })}
          </div>
          <p className="mt-1 text-xs text-muted-foreground">{t('noneMeansAll')}</p>
        </div>
      </Section>

      <Section title={t('customer')}>
        <ToggleRow
          label={t('firstOrder')}
          checked={customer.firstOrder === true}
          onChange={(on) => setCustomer({ firstOrder: on ? true : undefined })}
        />
        <div className="grid grid-cols-2 gap-3">
          <OfferNumberField
            kind="int"
            label={t('everyNthVisit')}
            value={customer.everyNthVisit}
            max={1000}
            invalid={errorWithin(errorField, 'customer.everyNthVisit')}
            onChange={(everyNthVisit) => setCustomer({ everyNthVisit })}
          />
          <OfferNumberField
            kind="int"
            label={t('birthdayDays')}
            value={customer.birthdayWithinDays}
            max={31}
            invalid={errorWithin(errorField, 'customer.birthdayWithinDays')}
            onChange={(birthdayWithinDays) => setCustomer({ birthdayWithinDays })}
          />
        </div>
        <ChipListField
          label={t('customerTags')}
          values={customer.tags ?? []}
          invalid={errorWithin(errorField, 'customer.tags')}
          onChange={(tags) => setCustomer({ tags })}
        />
        <div>
          <span className="text-sm text-muted-foreground">{t('onlyCustomers')}</span>
          <div className="mt-1 flex flex-wrap items-center gap-2">
            {(customer.customerIds ?? []).map((id) => (
              <span
                key={id}
                className="inline-flex min-h-11 items-center gap-1 rounded-full border border-border bg-muted ps-3 text-sm"
              >
                {customerNames[id] ?? `#${id}`}
                <button
                  type="button"
                  aria-label={tCommon('remove')}
                  onClick={() =>
                    setCustomer({
                      customerIds: (customer.customerIds ?? []).filter(
                        (candidate) => candidate !== id,
                      ),
                    })
                  }
                  className="touch-target rounded-full text-muted-foreground hover:text-foreground"
                >
                  <X size={14} />
                </button>
              </span>
            ))}
            <Button
              type="button"
              variant="outline"
              className="touch-target"
              onClick={() => setPickingCustomer(true)}
            >
              <Plus size={14} className="me-1" />
              {tCommon('add')}
            </Button>
          </div>
        </div>
        <CustomerPickerDialog
          open={pickingCustomer}
          onClose={() => setPickingCustomer(false)}
          onPick={(picked) => {
            const id = String(picked.id);
            setCustomerNames((names) => ({ ...names, [id]: picked.name || picked.phone }));
            const ids = customer.customerIds ?? [];
            if (!ids.includes(id)) setCustomer({ customerIds: [...ids, id] });
          }}
        />
      </Section>

      <Section title={t('limits')}>
        <div className="grid grid-cols-2 gap-3">
          <OfferNumberField
            kind="money"
            label={t('maxDiscount')}
            value={draft.limits.maxDiscountMinor}
            invalid={errorWithin(errorField, 'limits.maxDiscountMinor')}
            onChange={(maxDiscountMinor) =>
              update({ limits: { ...draft.limits, maxDiscountMinor } })
            }
          />
          <OfferNumberField
            kind="int"
            label={t('maxTimes')}
            value={draft.limits.maxApplicationsPerOrder}
            invalid={errorWithin(errorField, 'limits.maxApplicationsPerOrder')}
            onChange={(maxApplicationsPerOrder) =>
              update({ limits: { ...draft.limits, maxApplicationsPerOrder } })
            }
          />
          <OfferNumberField
            kind="int"
            label={t('maxPerDay')}
            value={draft.limits.maxApplicationsPerDay}
            invalid={errorWithin(errorField, 'limits.maxApplicationsPerDay')}
            onChange={(maxApplicationsPerDay) =>
              update({ limits: { ...draft.limits, maxApplicationsPerDay } })
            }
          />
          <OfferNumberField
            kind="money"
            label={t('minSpend')}
            value={draft.limits.minEligibleSubtotalMinor}
            invalid={errorWithin(errorField, 'limits.minEligibleSubtotalMinor')}
            onChange={(minEligibleSubtotalMinor) =>
              update({ limits: { ...draft.limits, minEligibleSubtotalMinor } })
            }
          />
          <OfferNumberField
            kind="int"
            label={t('priority')}
            value={draft.priority}
            max={MAX_OFFER_PRIORITY}
            invalid={errorField === 'priority'}
            onChange={(priority) => update({ priority })}
          />
        </div>
        <ToggleRow
          label={t('combinable')}
          checked={draft.combinable}
          onChange={(combinable) => update({ combinable })}
        />
      </Section>
    </>
  );
}

function KindParams({
  draft,
  errorField,
  update,
  setParams,
}: {
  draft: OfferDraft;
  errorField: string | null;
  update: (patch: Partial<OfferDraft>) => void;
  setParams: <K extends OfferKind>(kind: K, params: ParamsDrafts[K]) => void;
}) {
  const t = useTranslations('offers');
  const tCommon = useTranslations('common');
  const { charges } = useContext(OfferCatalogContext);
  const err = (path: string) => errorWithin(errorField, path);
  const scope = (
    <TargetsPicker
      label={t('items')}
      targets={draft.targets}
      invalid={err('targets')}
      onChange={(targets) => update({ targets })}
    />
  );

  switch (draft.kind) {
    case 'item_discount': {
      const params = draft.params.item_discount;
      return (
        <>
          {scope}
          <Segmented
            value={params.mode}
            onChange={(mode) => setParams('item_discount', { ...params, mode, value: undefined })}
            options={[
              { value: 'percent', label: t('percentOff') },
              { value: 'amount', label: t('amountOff') },
              { value: 'fixed_price', label: t('fixedPrice') },
            ]}
          />
          <OfferNumberField
            kind={params.mode === 'percent' ? 'percent' : 'money'}
            label={
              params.mode === 'percent'
                ? t('percentOff')
                : params.mode === 'amount'
                  ? t('amountOff')
                  : t('fixedPrice')
            }
            max={params.mode === 'percent' ? 100 : undefined}
            value={params.value}
            invalid={err('params.value')}
            onChange={(value) => setParams('item_discount', { ...params, value })}
          />
          <ToggleRow
            label={t('includeAddons')}
            checked={params.applyToAddons}
            onChange={(applyToAddons) => setParams('item_discount', { ...params, applyToAddons })}
          />
        </>
      );
    }
    case 'buy_x_get_y': {
      const params = draft.params.buy_x_get_y;
      const reward = params.get.reward;
      return (
        <>
          <div className="grid grid-cols-[1fr_8rem] items-start gap-3">
            <TargetsPicker
              label={t('buy')}
              targets={params.buy.targets}
              invalid={err('params.buy.targets')}
              onChange={(targets) =>
                setParams('buy_x_get_y', { ...params, buy: { ...params.buy, targets } })
              }
            />
            <OfferNumberField
              kind="int"
              label={t('quantity')}
              max={MAX_OFFER_GROUP_QTY}
              value={params.buy.qty}
              invalid={err('params.buy.qty')}
              onChange={(qty) =>
                setParams('buy_x_get_y', { ...params, buy: { ...params.buy, qty } })
              }
            />
          </div>
          <div className="grid grid-cols-[1fr_8rem] items-start gap-3">
            <TargetsPicker
              label={t('get')}
              targets={params.get.targets}
              invalid={err('params.get.targets')}
              onChange={(targets) =>
                setParams('buy_x_get_y', { ...params, get: { ...params.get, targets } })
              }
            />
            <OfferNumberField
              kind="int"
              label={t('quantity')}
              max={MAX_OFFER_GROUP_QTY}
              value={params.get.qty}
              invalid={err('params.get.qty')}
              onChange={(qty) =>
                setParams('buy_x_get_y', { ...params, get: { ...params.get, qty } })
              }
            />
          </div>
          <Segmented
            value={reward.mode}
            onChange={(mode) =>
              setParams('buy_x_get_y', {
                ...params,
                get: {
                  ...params.get,
                  reward: mode === 'free' ? { mode } : { mode, value: undefined },
                },
              })
            }
            options={[
              { value: 'free', label: t('free') },
              { value: 'percent', label: t('percentOff') },
              { value: 'fixed_price', label: t('fixedPrice') },
            ]}
          />
          {reward.mode !== 'free' && (
            <OfferNumberField
              kind={reward.mode === 'percent' ? 'percent' : 'money'}
              label={reward.mode === 'percent' ? t('percentOff') : t('fixedPrice')}
              max={reward.mode === 'percent' ? 100 : undefined}
              value={reward.value}
              invalid={err('params.get.reward')}
              onChange={(value) =>
                setParams('buy_x_get_y', {
                  ...params,
                  get: { ...params.get, reward: { mode: reward.mode, value } },
                })
              }
            />
          )}
          <OfferNumberField
            kind="int"
            label={t('maxTimes')}
            value={params.maxApplications}
            invalid={err('params.maxApplications')}
            onChange={(maxApplications) => setParams('buy_x_get_y', { ...params, maxApplications })}
          />
        </>
      );
    }
    case 'multi_buy': {
      const params = draft.params.multi_buy;
      const mode = params.tiers[0]?.mode ?? 'bundle_price';
      const setTier = (index: number, patch: Partial<(typeof params.tiers)[number]>) =>
        setParams('multi_buy', {
          ...params,
          tiers: params.tiers.map((tier, i) => (i === index ? { ...tier, ...patch } : tier)),
        });
      return (
        <>
          <TargetsPicker
            label={t('items')}
            targets={params.targets}
            invalid={err('params.targets')}
            onChange={(targets) => setParams('multi_buy', { ...params, targets })}
          />
          <Segmented
            value={mode}
            onChange={(next) =>
              setParams('multi_buy', {
                ...params,
                tiers: params.tiers.map((tier) => ({ ...tier, mode: next, value: undefined })),
              })
            }
            options={[
              { value: 'bundle_price', label: t('groupPrice') },
              { value: 'percent', label: t('percentOff') },
            ]}
          />
          {params.tiers.map((tier, index) => (
            <div key={index} className="grid grid-cols-[1fr_1fr_auto] items-start gap-3">
              <OfferNumberField
                kind="int"
                label={t('quantity')}
                max={MAX_OFFER_GROUP_QTY}
                value={tier.qty}
                invalid={err(`params.tiers[${index}].qty`)}
                onChange={(qty) => setTier(index, { qty })}
              />
              <OfferNumberField
                kind={mode === 'percent' ? 'percent' : 'money'}
                label={mode === 'percent' ? t('percentOff') : t('groupPrice')}
                max={mode === 'percent' ? 100 : undefined}
                value={tier.value}
                invalid={err(`params.tiers[${index}].value`)}
                onChange={(value) => setTier(index, { value })}
              />
              <RemoveRowButton
                hidden={params.tiers.length <= 1}
                label={tCommon('remove')}
                onClick={() =>
                  setParams('multi_buy', {
                    ...params,
                    tiers: params.tiers.filter((_, i) => i !== index),
                  })
                }
              />
            </div>
          ))}
          <FieldError show={errorField === 'params.tiers'} />
          {params.tiers.length < MAX_OFFER_TIERS && (
            <AddRowButton
              label={t('addTier')}
              onClick={() =>
                setParams('multi_buy', {
                  ...params,
                  tiers: [
                    ...params.tiers,
                    {
                      qty: (params.tiers[params.tiers.length - 1]?.qty ?? 1) + 1,
                      mode,
                      value: undefined,
                    },
                  ],
                })
              }
            />
          )}
        </>
      );
    }
    case 'order_discount': {
      const params = draft.params.order_discount;
      const setTier = (index: number, patch: Partial<(typeof params.tiers)[number]>) =>
        setParams('order_discount', {
          ...params,
          tiers: params.tiers.map((tier, i) => (i === index ? { ...tier, ...patch } : tier)),
        });
      return (
        <>
          <TargetsPicker
            label={t('items')}
            targets={params.eligibleTargets ?? {}}
            invalid={err('params.eligibleTargets')}
            onChange={(eligibleTargets) =>
              setParams('order_discount', {
                ...params,
                eligibleTargets:
                  Object.keys(eligibleTargets).length > 0 ? eligibleTargets : undefined,
              })
            }
          />
          <Segmented
            value={params.mode}
            onChange={(mode) =>
              setParams('order_discount', {
                ...params,
                mode,
                tiers: params.tiers.map((tier) => ({ ...tier, value: undefined })),
              })
            }
            options={[
              { value: 'percent', label: t('percentOff') },
              { value: 'amount', label: t('amountOff') },
            ]}
          />
          {params.tiers.map((tier, index) => (
            <div key={index} className="grid grid-cols-[1fr_1fr_auto] items-start gap-3">
              <OfferNumberField
                kind="money"
                label={t('minSpend')}
                value={tier.minSubtotalMinor}
                invalid={err(`params.tiers[${index}].minSubtotalMinor`)}
                onChange={(minSubtotalMinor) => setTier(index, { minSubtotalMinor })}
              />
              <OfferNumberField
                kind={params.mode === 'percent' ? 'percent' : 'money'}
                label={params.mode === 'percent' ? t('percentOff') : t('amountOff')}
                max={params.mode === 'percent' ? 100 : undefined}
                value={tier.value}
                invalid={err(`params.tiers[${index}].value`)}
                onChange={(value) => setTier(index, { value })}
              />
              <RemoveRowButton
                hidden={params.tiers.length <= 1}
                label={tCommon('remove')}
                onClick={() =>
                  setParams('order_discount', {
                    ...params,
                    tiers: params.tiers.filter((_, i) => i !== index),
                  })
                }
              />
            </div>
          ))}
          <FieldError show={errorField === 'params.tiers'} />
          {params.tiers.length < MAX_OFFER_TIERS && (
            <AddRowButton
              label={t('addTier')}
              onClick={() =>
                setParams('order_discount', {
                  ...params,
                  tiers: [...params.tiers, { minSubtotalMinor: undefined, value: undefined }],
                })
              }
            />
          )}
          <OfferNumberField
            kind="money"
            label={t('maxDiscount')}
            value={params.maxDiscountMinor}
            invalid={err('params.maxDiscountMinor')}
            onChange={(maxDiscountMinor) =>
              setParams('order_discount', { ...params, maxDiscountMinor })
            }
          />
        </>
      );
    }
    case 'free_item': {
      const params = draft.params.free_item;
      return (
        <>
          <OfferNumberField
            kind="money"
            label={t('minSpend')}
            value={params.minSubtotalMinor}
            invalid={err('params.minSubtotalMinor')}
            onChange={(minSubtotalMinor) => setParams('free_item', { ...params, minSubtotalMinor })}
          />
          <div className="grid grid-cols-[1fr_8rem] items-start gap-3">
            <TargetsPicker
              label={t('kindFreeItem')}
              targets={params.reward.targets}
              invalid={err('params.reward.targets')}
              onChange={(targets) =>
                setParams('free_item', { ...params, reward: { ...params.reward, targets } })
              }
            />
            <OfferNumberField
              kind="int"
              label={t('quantity')}
              max={MAX_OFFER_GROUP_QTY}
              value={params.reward.qty}
              invalid={err('params.reward.qty')}
              onChange={(qty) =>
                setParams('free_item', { ...params, reward: { ...params.reward, qty } })
              }
            />
          </div>
        </>
      );
    }
    case 'charge_waiver': {
      const params = draft.params.charge_waiver;
      return (
        <>
          <div>
            <span className="text-sm text-muted-foreground">{t('charges')}</span>
            <div className="mt-1 flex flex-wrap gap-2">
              {charges.length === 0 && (
                <p className="text-sm text-muted-foreground">{t('noCharges')}</p>
              )}
              {charges.map((charge) => {
                const id = charge.id.toLowerCase();
                const selected = params.chargeIds.includes(id);
                return (
                  <ChoiceChip
                    key={charge.id}
                    selected={selected}
                    onClick={() =>
                      setParams('charge_waiver', {
                        ...params,
                        chargeIds: selected
                          ? params.chargeIds.filter((candidate) => candidate !== id)
                          : [...params.chargeIds, id],
                      })
                    }
                  >
                    {charge.name}
                  </ChoiceChip>
                );
              })}
            </div>
            <FieldError show={err('params.chargeIds')} />
          </div>
          <OfferNumberField
            kind="money"
            label={t('minSpend')}
            value={params.minSubtotalMinor}
            invalid={err('params.minSubtotalMinor')}
            onChange={(minSubtotalMinor) =>
              setParams('charge_waiver', { ...params, minSubtotalMinor })
            }
          />
        </>
      );
    }
    case 'combo': {
      const params = draft.params.combo;
      const setSlot = (index: number, patch: Partial<(typeof params.slots)[number]>) =>
        setParams('combo', {
          ...params,
          slots: params.slots.map((slot, i) => (i === index ? { ...slot, ...patch } : slot)),
        });
      return (
        <>
          {params.slots.map((slot, index) => (
            <div key={index} className="grid grid-cols-[1fr_8rem_auto] items-start gap-3">
              <TargetsPicker
                label={t('part', { number: index + 1 })}
                targets={slot.targets}
                invalid={err(`params.slots[${index}].targets`)}
                onChange={(targets) => setSlot(index, { targets })}
              />
              <OfferNumberField
                kind="int"
                label={t('quantity')}
                max={MAX_OFFER_GROUP_QTY}
                value={slot.qty}
                invalid={err(`params.slots[${index}].qty`)}
                onChange={(qty) => setSlot(index, { qty })}
              />
              <RemoveRowButton
                hidden={params.slots.length <= 1}
                label={tCommon('remove')}
                onClick={() =>
                  setParams('combo', {
                    ...params,
                    slots: params.slots.filter((_, i) => i !== index),
                  })
                }
              />
            </div>
          ))}
          <FieldError show={errorField === 'params.slots'} />
          {params.slots.length < MAX_COMBO_SLOTS && (
            <AddRowButton
              label={t('addPart')}
              onClick={() =>
                setParams('combo', { ...params, slots: [...params.slots, { targets: {}, qty: 1 }] })
              }
            />
          )}
          <OfferNumberField
            kind="money"
            label={t('comboPrice')}
            value={params.priceMinor}
            invalid={err('params.priceMinor')}
            onChange={(priceMinor) => setParams('combo', { ...params, priceMinor })}
          />
        </>
      );
    }
    case 'cashback_boost': {
      const params = draft.params.cashback_boost;
      return (
        <>
          {scope}
          <OfferNumberField
            kind="percent"
            label={t('extraCashback')}
            max={100}
            value={params.extraPercent}
            invalid={err('params.extraPercent')}
            onChange={(extraPercent) => setParams('cashback_boost', { extraPercent })}
          />
        </>
      );
    }
  }
}

function AddRowButton({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <Button type="button" variant="outline" className="touch-target w-full" onClick={onClick}>
      <Plus size={14} className="me-1" />
      {label}
    </Button>
  );
}

function RemoveRowButton({
  hidden,
  label,
  onClick,
}: {
  hidden: boolean;
  label: string;
  onClick: () => void;
}) {
  if (hidden) return <span className="w-11" aria-hidden="true" />;
  return (
    <Button
      type="button"
      variant="ghost"
      className="touch-target mt-6"
      aria-label={label}
      onClick={onClick}
    >
      <Trash2 size={16} />
    </Button>
  );
}

function CustomerPickerDialog({
  open,
  onClose,
  onPick,
}: {
  open: boolean;
  onClose: () => void;
  onPick: (customer: Customer) => void;
}) {
  const t = useTranslations('offers');
  return (
    <Dialog open={open} onOpenChange={(next) => !next && onClose()}>
      <DialogContent className="flex max-h-[90vh] flex-col">
        <DialogHeader>
          <DialogTitle>{t('onlyCustomers')}</DialogTitle>
        </DialogHeader>
        <CustomerSearch onPick={onPick} onClose={onClose} />
      </DialogContent>
    </Dialog>
  );
}

function CustomerSearch({
  onPick,
  onClose,
}: {
  onPick: (customer: Customer) => void;
  onClose: () => void;
}) {
  const tCommon = useTranslations('common');
  const [query, setQuery] = useState('');
  const [found, setFound] = useState<{ query: string; customers: Customer[] }>({
    query: '',
    customers: [],
  });
  const requestRef = useRef(0);
  const trimmed = query.trim();
  const results = trimmed.length >= 2 && found.query === trimmed ? found.customers : [];

  useEffect(() => {
    if (trimmed.length < 2) return;
    const requestId = ++requestRef.current;
    const timer = setTimeout(async () => {
      let customers: Customer[] = [];
      try {
        const { data } = await api.get(`/customers-search?q=${encodeURIComponent(trimmed)}`);
        customers = Array.isArray(data) ? data : [];
      } catch {
        customers = [];
      }
      if (requestId === requestRef.current) setFound({ query: trimmed, customers });
    }, 300);
    return () => clearTimeout(timer);
  }, [trimmed]);

  return (
    <>
      <div className="relative">
        <Search
          size={16}
          className="absolute start-3 top-1/2 -translate-y-1/2 text-muted-foreground"
        />
        <input
          autoFocus
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder={tCommon('search')}
          className="w-full min-h-11 rounded-lg border border-border bg-background ps-9 pe-3 py-2 text-sm outline-none focus:ring-2 focus:ring-brand"
        />
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto">
        {results.map((customer) => (
          <button
            key={String(customer.id)}
            type="button"
            onClick={() => {
              onPick(customer);
              onClose();
            }}
            className="flex w-full min-h-11 items-center justify-between gap-3 rounded-lg px-3 text-start text-sm hover:bg-muted"
          >
            <span className="truncate font-medium">{customer.name}</span>
            <span className="shrink-0 text-muted-foreground tabular-nums">{customer.phone}</span>
          </button>
        ))}
        {trimmed.length >= 2 && found.query === trimmed && results.length === 0 && (
          <p className="py-6 text-center text-sm text-muted-foreground">{tCommon('noResults')}</p>
        )}
      </div>
    </>
  );
}
