'use client';

import { useState } from 'react';
import { Loader2 } from 'lucide-react';
import { useTranslations } from 'use-intl';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { useManagerApprovers } from '@/hooks/useManagerApprovers';
import type { OfferApproval } from '@/lib/offer-selections';
import { ManagerApprovalFields, approvalFrom } from './ManagerApprovalFields';

interface Props {
  offerName: string;
  /** Staff without the remove permission need a manager to approve. */
  requiresPin: boolean;
  onConfirm: (approval: OfferApproval | null) => Promise<boolean | void> | boolean | void;
  onClose: () => void;
}

export function RemoveOfferDialog({ requiresPin, ...props }: Props) {
  return requiresPin ? (
    <RemoveWithApproval {...props} />
  ) : (
    <RemoveOfferForm {...props} approval={null} />
  );
}

function RemoveWithApproval(props: Omit<Props, 'requiresPin'>) {
  const approvers = useManagerApprovers();
  const [approverId, setApproverId] = useState<string | null>(null);
  const [pin, setPin] = useState('');
  return (
    <RemoveOfferForm
      {...props}
      approval={approvalFrom(approvers, approverId, pin)}
      approvalFields={
        <ManagerApprovalFields
          idPrefix="removeOffer"
          approvers={approvers}
          approverId={approverId}
          onApproverChange={setApproverId}
          pin={pin}
          onPinChange={setPin}
        />
      }
      onFailed={() => setPin('')}
    />
  );
}

function RemoveOfferForm({
  offerName,
  onConfirm,
  onClose,
  approval,
  approvalFields,
  onFailed,
}: Omit<Props, 'requiresPin'> & {
  approval: OfferApproval | null;
  approvalFields?: React.ReactNode;
  onFailed?: () => void;
}) {
  const t = useTranslations('offers');
  const tCommon = useTranslations('common');
  const [submitting, setSubmitting] = useState(false);
  const blocked = Boolean(approvalFields) && !approval;

  const confirm = async () => {
    if (blocked || submitting) return;
    setSubmitting(true);
    try {
      const done = await onConfirm(approval);
      if (done === false) onFailed?.();
      else onClose();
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
      <DialogContent className="sm:max-w-md" data-testid="remove-offer-dialog">
        <DialogHeader>
          <DialogTitle>{t('removeOfferTitle', { name: offerName })}</DialogTitle>
          <DialogDescription>{t('removeOfferBody')}</DialogDescription>
        </DialogHeader>
        {approvalFields}
        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={submitting}>
            {tCommon('cancel')}
          </Button>
          <Button variant="destructive" onClick={confirm} disabled={blocked || submitting}>
            {submitting && <Loader2 size={14} className="animate-spin" />}
            {t('removeOffer')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
