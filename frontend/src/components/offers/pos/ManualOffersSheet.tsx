'use client';

import { useState } from 'react';
import { Check, Loader2, Lock } from 'lucide-react';
import { useTranslations } from 'use-intl';
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { useManagerApprovers } from '@/hooks/useManagerApprovers';
import type { ManualPreset } from '@/lib/cart-offers';
import type { OfferApproval } from '@/lib/offer-selections';
import { ManagerApprovalFields, approvalFrom } from './ManagerApprovalFields';

interface Props {
  presets: readonly ManualPreset[];
  selectedIds: readonly string[];
  /** Resolve false to keep the sheet open, for example after a refused PIN. */
  onApply: (
    preset: ManualPreset,
    approval: OfferApproval | null,
  ) => Promise<boolean | void> | boolean | void;
  /** Cart only: drops a preset the cashier picked earlier. */
  onUnselect?: (preset: ManualPreset) => void;
  onClose: () => void;
}

/** Staff presets ("Staff meal 50%", "Senior 10%") live right now. */
export function ManualOffersSheet({ presets, selectedIds, onApply, onUnselect, onClose }: Props) {
  const t = useTranslations('offers');
  const tCommon = useTranslations('common');
  const [pending, setPending] = useState<ManualPreset | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const apply = async (preset: ManualPreset, approval: OfferApproval | null) => {
    setSubmitting(true);
    try {
      const done = await onApply(preset, approval);
      if (done !== false) onClose();
      return done !== false;
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next && !submitting) onClose();
      }}
    >
      <DialogContent className="sm:max-w-md" data-testid="manual-offers-sheet">
        <DialogHeader>
          <DialogTitle>{t('presetsTitle')}</DialogTitle>
        </DialogHeader>
        {presets.length === 0 ? (
          <p className="text-sm text-muted-foreground">{t('presetsEmpty')}</p>
        ) : (
          <ul className="space-y-2">
            {presets.map((preset) => {
              const selected = selectedIds.includes(preset.id);
              return (
                <li key={preset.id}>
                  <button
                    type="button"
                    disabled={submitting}
                    onClick={() => {
                      if (selected) {
                        if (onUnselect) {
                          onUnselect(preset);
                          onClose();
                        }
                        return;
                      }
                      if (preset.requiresApproval) setPending(preset);
                      else void apply(preset, null);
                    }}
                    className={`touch-target w-full justify-between gap-2 rounded-lg border px-3 text-start text-sm font-medium transition-colors ${
                      selected
                        ? 'border-emerald-400 bg-emerald-50 text-emerald-800 dark:bg-emerald-950/40 dark:text-emerald-200'
                        : pending?.id === preset.id
                          ? 'border-brand bg-brand/5'
                          : 'border-border hover:bg-muted'
                    }`}
                  >
                    <span className="min-w-0 truncate">{preset.name}</span>
                    <span className="flex shrink-0 items-center gap-1 text-xs text-muted-foreground">
                      {preset.requiresApproval && (
                        <>
                          <Lock size={12} />
                          {t('needsManagerPin')}
                        </>
                      )}
                      {selected && <Check size={14} className="text-emerald-600" />}
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        )}
        {pending && (
          <PresetApproval
            key={pending.id}
            submitting={submitting}
            onApprove={(approval) => apply(pending, approval)}
          />
        )}
        {!pending && (
          <DialogFooter>
            <Button variant="outline" onClick={onClose} disabled={submitting}>
              {tCommon('close')}
            </Button>
          </DialogFooter>
        )}
      </DialogContent>
    </Dialog>
  );
}

function PresetApproval({
  submitting,
  onApprove,
}: {
  submitting: boolean;
  onApprove: (approval: OfferApproval) => Promise<boolean>;
}) {
  const t = useTranslations('offers');
  const approvers = useManagerApprovers();
  const [approverId, setApproverId] = useState<string | null>(null);
  const [pin, setPin] = useState('');
  const approval = approvalFrom(approvers, approverId, pin);
  return (
    <div className="space-y-3 border-t border-border pt-3">
      <ManagerApprovalFields
        idPrefix="manualOffer"
        approvers={approvers}
        approverId={approverId}
        onApproverChange={setApproverId}
        pin={pin}
        onPinChange={setPin}
        disabled={submitting}
      />
      <Button
        className="w-full"
        disabled={!approval || submitting}
        onClick={async () => {
          if (!approval) return;
          if (!(await onApprove(approval))) setPin('');
        }}
      >
        {submitting && <Loader2 size={14} className="animate-spin" />}
        {t('applyOffer')}
      </Button>
    </div>
  );
}
