'use client';

import { useState } from 'react';
import toast from 'react-hot-toast';
import { useTranslations } from 'use-intl';
import api from '@/lib/api';
import type { Bill, Order } from '@/lib/types';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { useFormatCurrency } from '@/hooks/useFormatCurrency';
import { useAuthStore } from '@/store/auth';
import { getCountryByCode, getCurrencyMinorUnitFactor } from '@/lib/countries';
import { tenderPaymentLines, type OfferTender, type TenderPaymentLine } from '@/lib/offer-tender';
import { OffersDiscountRow } from './OfferSavingsRows';
import { useTenderMessages } from './OfferTenderPicker';

type TenderConfirmation = { bill: Bill; lines: TenderPaymentLine[] };

type PendingConfirm = {
  bill: Bill;
  tender: OfferTender;
  resolve: (bill: Bill | null) => void;
};

/**
 * Prices a just-created bill for the chosen tender and asks the cashier to take the amount due in
 * it. Resolves with the repriced bill and its payment lines, or null when the cashier cancels or
 * the server refuses.
 */
export function useOfferTenderConfirm() {
  const t = useTranslations('offers');
  const tCommon = useTranslations('common');
  const fmt = useFormatCurrency();
  const messages = useTenderMessages();
  const currentTenant = useAuthStore((s) => s.currentTenant);
  const currencyCode =
    currentTenant?.currency ||
    (currentTenant?.country ? getCountryByCode(currentTenant.country)?.currency : undefined) ||
    'INR';
  const minorFactor = getCurrencyMinorUnitFactor(currencyCode);
  const [pending, setPending] = useState<PendingConfirm | null>(null);

  const confirmTender = async (
    bill: Bill,
    tender: OfferTender,
    lines: readonly TenderPaymentLine[],
  ): Promise<TenderConfirmation | null> => {
    let priced: Bill;
    try {
      const { data } = await api.put(`/bills/${bill.id}/payment-method`, { method: tender.key });
      priced = { ...bill, ...data.bill };
      try {
        const { data: fresh } = await api.get(`/orders/${bill.order_id}`);
        if (fresh?.order) priced = { ...priced, order: { ...bill.order, ...fresh.order } as Order };
      } catch {
        // The repriced totals are on the bill; only the offer names are missing.
      }
    } catch (error) {
      toast.error(
        messages.changeFailed(
          (error as { response?: { data?: { code?: unknown } } })?.response?.data?.code,
        ),
      );
      return null;
    }
    const confirmed = await new Promise<Bill | null>((resolve) =>
      setPending({ bill: priced, tender, resolve }),
    );
    if (!confirmed) return null;
    const due = Number(confirmed.balance ?? confirmed.total ?? 0);
    return { bill: confirmed, lines: tenderPaymentLines(lines, tender, due, minorFactor) };
  };

  const settle = (result: Bill | null) => {
    pending?.resolve(result);
    setPending(null);
  };

  const due = Number(pending?.bill.balance ?? pending?.bill.total ?? 0);
  const dialog = (
    <Dialog open={pending !== null} onOpenChange={(open) => !open && settle(null)}>
      <DialogContent data-testid="offer-tender-confirm">
        <DialogHeader>
          <DialogTitle>
            {t('tenderConfirmTitle', { method: pending?.tender.label ?? '' })}
          </DialogTitle>
        </DialogHeader>
        {pending && (
          <div className="space-y-2 text-sm">
            <OffersDiscountRow
              amount={pending.bill.offer_discount_amount}
              offers={pending.bill.order?.offers}
            />
            <div className="flex justify-between border-t border-border pt-2 text-base font-semibold">
              <span>{t('tenderAmountDue', { method: pending.tender.label })}</span>
              <span data-testid="offer-tender-due">{fmt(due)}</span>
            </div>
          </div>
        )}
        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            className="touch-target"
            onClick={() => settle(null)}
          >
            {tCommon('cancel')}
          </Button>
          <Button
            type="button"
            className="touch-target"
            onClick={() => settle(pending?.bill ?? null)}
          >
            {t('tenderTake', { amount: fmt(due), method: pending?.tender.label ?? '' })}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );

  return { confirmTender, dialog };
}
