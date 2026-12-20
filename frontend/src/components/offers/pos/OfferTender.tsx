'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import toast from 'react-hot-toast';
import { useTranslations } from 'use-intl';
import api from '@/lib/api';
import type { Bill, Order } from '@/lib/types';
import { selectLiveOffers, useOffersStore } from '@/store/offers';
import { offeredTenders, tenderOffers, type TenderOption } from '@/lib/offer-tender';
import { OfferTenderPicker, useTenderMessages } from './OfferTenderPicker';

/** Live offers priced for a payment method; none while offers are off. */
export function useTenderOffers() {
  const active = useOffersStore((s) => s.active);
  useEffect(() => useOffersStore.getState().startActiveRefresh(), []);
  return useMemo(() => tenderOffers(selectLiveOffers({ active })), [active]);
}

/**
 * The tender step on an open bill: choosing a tender reprices the bill on the server
 * (`PUT /api/bills/:id/payment-method`) and hands the repriced bill back.
 */
export function useBillOfferTender({
  bill,
  tenders,
  onBillUpdate,
  onPriced,
}: {
  bill: Bill;
  tenders: readonly TenderOption[];
  onBillUpdate?: (bill: Bill) => void;
  onPriced?: (key: string | null, bill: Bill) => void;
}) {
  const tOffers = useTranslations('offers');
  const messages = useTenderMessages();
  const offers = useTenderOffers();
  const [selected, setSelected] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const options = offeredTenders(offers, tenders, selected);
  const hasTenderOffers = offers.length > 0;
  const busyRef = useRef(false);

  // An order may already be priced for a tender, chosen earlier or on another till.
  useEffect(() => {
    if (!hasTenderOffers || !bill.order_id) return;
    let live = true;
    api
      .get(`/orders/${bill.order_id}`)
      .then(({ data }) => {
        if (live) setSelected(data?.order?.offer_selections?.payment_method ?? null);
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [hasTenderOffers, bill.order_id]);

  /** The bill payload carries no offer names; they come from the order. */
  const withOrderOffers = async (next: Partial<Bill>): Promise<Bill> => {
    let order: Order | undefined = bill.order;
    try {
      const { data: fresh } = await api.get(`/orders/${bill.order_id}`);
      if (order && fresh?.order) {
        order = {
          ...order,
          offers: fresh.order.offers,
          offer_selections: fresh.order.offer_selections,
        };
      }
    } catch {
      // The repriced totals are on the bill; only the offer names are missing.
    }
    return { ...bill, ...next, order };
  };

  const applyPriced = (key: string | null, priced: Bill) => {
    setSelected(key);
    onBillUpdate?.(priced);
    onPriced?.(key, priced);
  };

  const choose = async (key: string | null) => {
    if (busyRef.current || key === selected) return;
    busyRef.current = true;
    setBusy(true);
    try {
      const { data } = await api.put(`/bills/${bill.id}/payment-method`, { method: key });
      const chosen = typeof data.payment_method === 'string' ? data.payment_method : null;
      applyPriced(chosen, await withOrderOffers(data.bill));
    } catch (error) {
      toast.error(
        messages.changeFailed(
          (error as { response?: { data?: { code?: unknown } } })?.response?.data?.code,
        ),
      );
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  const methodLabel = (key: string | null) =>
    tenders.find((tender) => tender.key === key)?.label ?? key ?? '';

  /** The bill was priced for another tender elsewhere: show it as the server holds it. */
  const adoptServerTender = async (key: string) => {
    try {
      const { data } = await api.get(`/bills/${bill.id}`);
      if (data?.bill) applyPriced(key, await withOrderOffers({ ...data.bill, order: bill.order }));
    } catch {
      // The refusal message already names the tender to take.
    }
  };

  /**
   * A translated message for a payment the server refused for its tender, else null. A tender
   * chosen on another till is adopted so the screen shows the price being charged.
   */
  const paymentFailure = (payload: unknown): string | null => {
    const body = payload as { code?: unknown; offer_payment_method?: unknown } | null;
    if (body?.code !== 'offer_payment_method_mismatch' && body?.code !== 'offer_payment_partial') {
      return null;
    }
    const serverTender =
      typeof body.offer_payment_method === 'string' ? body.offer_payment_method : null;
    if (serverTender && serverTender !== selected) void adoptServerTender(serverTender);
    const method = methodLabel(serverTender ?? selected);
    return body.code === 'offer_payment_partial'
      ? tOffers('tenderPartial', { method })
      : tOffers('tenderMismatch', { method });
  };

  return {
    selected,
    paymentFailure,
    partialMessage: () => tOffers('tenderPartial', { method: methodLabel(selected) }),
    renderPicker: (disabled = false) => (
      <OfferTenderPicker
        offers={offers}
        options={options}
        selected={selected}
        busy={busy || disabled}
        onSelect={(key) => void choose(key)}
      />
    ),
  };
}
