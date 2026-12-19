'use client';

import { useState } from 'react';
import { Loader2 } from 'lucide-react';
import { useTranslations } from 'use-intl';
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { normalizeCouponCode } from '@/lib/offer-selections';

/** A coupon code typed or scanned in a dialog, so the keyboard never squashes the cart footer. */
export function CouponCodeDialog({
  onSubmit,
  onClose,
}: {
  /** Resolve false to keep the dialog open, for example when the server refuses the code. */
  onSubmit: (code: string) => Promise<boolean | void> | boolean | void;
  onClose: () => void;
}) {
  const t = useTranslations('offers');
  const tCommon = useTranslations('common');
  const [code, setCode] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const normalized = normalizeCouponCode(code);

  const submit = async () => {
    if (!normalized || submitting) return;
    setSubmitting(true);
    try {
      const done = await onSubmit(normalized);
      if (done !== false) onClose();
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
      <DialogContent className="sm:max-w-sm" data-testid="coupon-code-dialog">
        <DialogHeader>
          <DialogTitle>{t('code')}</DialogTitle>
        </DialogHeader>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <Input
            value={code}
            onChange={(event) => setCode(event.target.value)}
            placeholder={t('codePlaceholder')}
            aria-label={t('code')}
            autoCapitalize="characters"
            autoComplete="off"
            spellCheck={false}
            maxLength={64}
            autoFocus
            className="min-h-11 font-mono uppercase"
          />
        </form>
        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={submitting}>
            {tCommon('cancel')}
          </Button>
          <Button onClick={() => void submit()} disabled={!normalized || submitting}>
            {submitting && <Loader2 size={14} className="animate-spin" />}
            {t('applyOffer')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
