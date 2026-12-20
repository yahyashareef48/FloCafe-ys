'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Category } from '@/lib/types';
import {
  buildQuoteRequest,
  estimateCartOffers,
  quoteToCartOffers,
  type CartOffersResult,
  type OfferCartInput,
  type OfferQuote,
} from '@/lib/cart-offers';
import { storeLocalNow, type ActiveOffersCache } from '@/store/offers';

const QUOTE_DEBOUNCE_MS = 300;
const QUOTE_RETRY_DELAYS_MS = [2000, 5000];

export interface CartOffersState {
  /** The quote once it answers for this cart, the engine estimate until then. */
  view: CartOffersResult | null;
  /** True until a quote for the current cart has arrived. */
  estimating: boolean;
  /** Adopts a quote the server returned elsewhere, such as the one in `409 offers_changed`. */
  acceptQuote: (quote: OfferQuote) => void;
}

interface QuoteEntry {
  cartKey: string;
  quote: OfferQuote | null;
}

/**
 * Offers for a cart: an instant estimate from the shared engine, reconciled with
 * `POST /api/offers/quote` after a short debounce, retrying a failed quote after 2 s and 5 s.
 * Null while offers are off or the cart is empty, so callers render exactly what they rendered
 * before offers existed.
 */
export function useCartOffers({
  input,
  active,
  categories,
  currency,
  fetchQuote,
}: {
  input: OfferCartInput;
  active: ActiveOffersCache | null;
  categories: readonly Category[];
  currency: string;
  fetchQuote: (body: ReturnType<typeof buildQuoteRequest>) => Promise<OfferQuote>;
}): CartOffersState | null {
  const enabled = active?.enabled === true;
  const empty = input.items.length === 0;
  const body = JSON.stringify(buildQuoteRequest(input));
  // A refreshed offers cache (every minute, on focus, at a window boundary) re-quotes the same cart.
  const epoch = active?.fetchedAt ?? 0;
  const [entry, setEntry] = useState<QuoteEntry | null>(null);
  const requestedRef = useRef<string | null>(null);
  const fetchRef = useRef(fetchQuote);
  useEffect(() => {
    fetchRef.current = fetchQuote;
  });

  useEffect(() => {
    if (!enabled || empty) return;
    const requestId = `${epoch}#${body}`;
    if (requestedRef.current === requestId) return;
    let cancelled = false;
    let settled = false;
    const request = (failures: number) => {
      requestedRef.current = requestId;
      fetchRef.current(JSON.parse(body)).then(
        (quote) => {
          settled = true;
          if (!cancelled) setEntry({ cartKey: body, quote });
        },
        () => {
          if (cancelled) return;
          const delay = QUOTE_RETRY_DELAYS_MS[failures];
          if (delay !== undefined) {
            timer = setTimeout(() => request(failures + 1), delay);
            return;
          }
          settled = true;
          setEntry((previous) => (previous?.cartKey === body ? previous : null));
        },
      );
    };
    let timer = setTimeout(() => request(0), QUOTE_DEBOUNCE_MS);
    return () => {
      cancelled = true;
      clearTimeout(timer);
      if (!settled && requestedRef.current === requestId) requestedRef.current = null;
    };
  }, [enabled, empty, body, epoch]);

  const { items, orderType, onlinePlatform, selections } = input;
  const estimate = useMemo(() => {
    if (!enabled || items.length === 0 || !active) return null;
    return estimateCartOffers(
      { items, orderType, onlinePlatform, selections },
      { active, categories, currency, at: storeLocalNow(active) },
    );
  }, [enabled, active, items, orderType, onlinePlatform, selections, categories, currency]);

  const quote = entry && entry.cartKey === body ? entry.quote : null;
  const lineCount = items.length;
  const view = useMemo(
    () => (quote ? quoteToCartOffers(quote, lineCount) : estimate),
    [quote, estimate, lineCount],
  );

  const acceptQuote = useCallback(
    (fresh: OfferQuote) => {
      requestedRef.current = `${epoch}#${body}`;
      setEntry({ cartKey: body, quote: fresh });
    },
    [body, epoch],
  );

  if (!enabled || empty) return null;
  return { view, estimating: !quote, acceptQuote };
}
