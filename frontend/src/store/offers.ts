'use client';

import { useMemo } from 'react';
import { create } from 'zustand';
import api from '@/lib/api';
import { downloadBlob } from '@/lib/download';
import {
  liveOffersAt,
  localInstantInTimezone,
  minutesToNextScheduleBoundary,
  type ActiveOffersResponse,
  type OfferCoupon,
  type OfferDefinition,
  type OfferLocalInstant,
  type OfferRevisionEntry,
  type OfferRow,
  type OffersSettings,
} from '@/lib/offers';

export type OfferAction = 'pause' | 'resume' | 'archive' | 'duplicate';

export interface ActiveOffersCache extends ActiveOffersResponse {
  /** Server clock minus device clock, in ms. Screens run on their own clocks. */
  serverOffsetMs: number;
  fetchedAt: number;
}

interface OffersState {
  offers: OfferRow[];
  loading: boolean;
  error: string | null;
  loadOffers: () => Promise<void>;
  getOffer: (id: string) => Promise<{ offer: OfferRow; revisions: OfferRevisionEntry[] }>;
  createOffer: (definition: OfferDefinition) => Promise<OfferRow>;
  /** Rejects with the axios error; a 409 `revision_conflict` means someone saved first. */
  updateOffer: (
    id: string,
    definition: OfferDefinition,
    expectedRevision: number,
  ) => Promise<OfferRow>;
  runAction: (id: string, action: OfferAction) => Promise<OfferRow>;

  settings: OffersSettings | null;
  settingsLoading: boolean;
  settingsError: string | null;
  loadSettings: () => Promise<void>;
  saveSettings: (patch: Partial<OffersSettings>) => Promise<OffersSettings>;

  active: ActiveOffersCache | null;
  activeError: string | null;
  refreshActive: () => Promise<void>;
  /** Keeps the POS cache fresh (every 60 s, on focus, at the next schedule boundary). Returns a stop function. */
  startActiveRefresh: () => () => void;
}

export const ACTIVE_REFRESH_MS = 60_000;

/** Parses `GET /api/offers/active`, keeping the server clock offset measured around the request. */
export function toActiveOffersCache(
  data: Partial<ActiveOffersResponse> | null | undefined,
  sentAt: number,
  receivedAt: number,
): ActiveOffersCache {
  const serverMs = Date.parse(data?.server_now ?? '');
  return {
    enabled: !!data?.enabled,
    server_now: data?.server_now ?? new Date(receivedAt).toISOString(),
    timezone: typeof data?.timezone === 'string' && data.timezone ? data.timezone : 'UTC',
    resolution: data?.resolution === 'priority' ? 'priority' : 'best_for_customer',
    remove_requires_pin: data?.remove_requires_pin !== false,
    allow_manual_discount: data?.allow_manual_discount !== false,
    definitions: data?.enabled && Array.isArray(data?.definitions) ? data.definitions : [],
    serverOffsetMs: Number.isFinite(serverMs)
      ? serverMs - Math.round((sentAt + receivedAt) / 2)
      : 0,
    fetchedAt: receivedAt,
  };
}

function upsert(rows: OfferRow[], row: OfferRow): OfferRow[] {
  const index = rows.findIndex((candidate) => candidate.id === row.id);
  if (index === -1) return [row, ...rows];
  const next = rows.slice();
  next[index] = row;
  return next;
}

export const useOffersStore = create<OffersState>((set, get) => {
  let latestListRequest = 0;
  let latestActiveRequest = 0;
  let refreshUsers = 0;
  let intervalId: ReturnType<typeof setInterval> | null = null;
  let boundaryId: ReturnType<typeof setTimeout> | null = null;

  const onFocus = () => void get().refreshActive();
  const onVisibility = () => {
    if (document.visibilityState === 'visible') void get().refreshActive();
  };

  const scheduleBoundary = () => {
    if (boundaryId) clearTimeout(boundaryId);
    boundaryId = null;
    const active = get().active;
    if (refreshUsers === 0 || !active?.enabled || active.definitions.length === 0) return;
    const now = new Date(Date.now() + active.serverOffsetMs);
    const at = localInstantInTimezone(now, active.timezone);
    const minutes = minutesToNextScheduleBoundary(active.definitions, at);
    const delay = minutes * 60_000 - now.getUTCSeconds() * 1000 - now.getUTCMilliseconds() + 500;
    if (delay >= ACTIVE_REFRESH_MS) return;
    boundaryId = setTimeout(() => void get().refreshActive(), Math.max(500, delay));
  };

  return {
    offers: [],
    loading: false,
    error: null,

    loadOffers: async () => {
      const requestId = ++latestListRequest;
      set({ loading: true, error: null });
      try {
        const { data } = await api.get('/offers');
        if (requestId !== latestListRequest) return;
        set({ offers: Array.isArray(data?.offers) ? data.offers : [], error: null });
      } catch {
        if (requestId !== latestListRequest) return;
        set({ error: 'offers_unavailable' });
      } finally {
        if (requestId === latestListRequest) set({ loading: false });
      }
    },

    getOffer: async (id) => {
      const { data } = await api.get(`/offers/${encodeURIComponent(id)}`);
      const offer = data.offer as OfferRow;
      set({ offers: upsert(get().offers, offer) });
      return { offer, revisions: Array.isArray(data?.revisions) ? data.revisions : [] };
    },

    createOffer: async (definition) => {
      const { data } = await api.post('/offers', { definition });
      const offer = data.offer as OfferRow;
      set({ offers: upsert(get().offers, offer) });
      return offer;
    },

    updateOffer: async (id, definition, expectedRevision) => {
      const { data } = await api.put(`/offers/${encodeURIComponent(id)}`, {
        definition,
        expected_revision: expectedRevision,
      });
      const offer = data.offer as OfferRow;
      set({ offers: upsert(get().offers, offer) });
      return offer;
    },

    runAction: async (id, action) => {
      const { data } = await api.post(`/offers/${encodeURIComponent(id)}/${action}`);
      const offer = data.offer as OfferRow;
      set({ offers: upsert(get().offers, offer) });
      return offer;
    },

    settings: null,
    settingsLoading: false,
    settingsError: null,

    loadSettings: async () => {
      set({ settingsLoading: true, settingsError: null });
      try {
        const { data } = await api.get('/settings/offers');
        set({ settings: data as OffersSettings });
      } catch {
        set({ settingsError: 'offers_settings_unavailable' });
      } finally {
        set({ settingsLoading: false });
      }
    },

    saveSettings: async (patch) => {
      const current = get().settings;
      if (!current) throw new Error('offers_settings_unavailable');
      const { data } = await api.put('/settings/offers', { ...current, ...patch });
      const saved = { ...current, ...patch, ...(data && typeof data === 'object' ? data : {}) };
      set({ settings: saved });
      void get().refreshActive();
      return saved;
    },

    active: null,
    activeError: null,

    refreshActive: async () => {
      const requestId = ++latestActiveRequest;
      const sentAt = Date.now();
      try {
        const { data } = await api.get('/offers/active');
        if (requestId !== latestActiveRequest) return;
        set({ active: toActiveOffersCache(data, sentAt, Date.now()), activeError: null });
      } catch {
        if (requestId !== latestActiveRequest) return;
        // The cart shows no offer estimate; the backend still prices every order.
        set({ activeError: 'offers_unavailable' });
      } finally {
        if (requestId === latestActiveRequest) scheduleBoundary();
      }
    },

    startActiveRefresh: () => {
      refreshUsers += 1;
      if (refreshUsers === 1) {
        intervalId = setInterval(() => void get().refreshActive(), ACTIVE_REFRESH_MS);
        window.addEventListener('focus', onFocus);
        document.addEventListener('visibilitychange', onVisibility);
      }
      void get().refreshActive();
      let stopped = false;
      return () => {
        if (stopped) return;
        stopped = true;
        refreshUsers -= 1;
        if (refreshUsers > 0) return;
        if (intervalId) clearInterval(intervalId);
        if (boundaryId) clearTimeout(boundaryId);
        intervalId = null;
        boundaryId = null;
        window.removeEventListener('focus', onFocus);
        document.removeEventListener('visibilitychange', onVisibility);
      };
    },
  };
});

/** The server's current time in store-local calendar terms, from the cached clock offset. */
export function storeLocalNow(
  active: ActiveOffersCache,
  deviceNowMs = Date.now(),
): OfferLocalInstant {
  return localInstantInTimezone(new Date(deviceNowMs + active.serverOffsetMs), active.timezone);
}

/** Offers live at a store-local instant (defaults to the server's now); none while offers are off. */
export function selectLiveOffers(
  state: Pick<OffersState, 'active'>,
  at?: OfferLocalInstant,
): OfferDefinition[] {
  const active = state.active;
  if (!active?.enabled || active.definitions.length === 0) return [];
  return liveOffersAt(active.definitions, at ?? storeLocalNow(active));
}

/** Live offers for a store-local instant, memoised on the cached definitions. */
export function useLiveOffers(at: OfferLocalInstant): OfferDefinition[] {
  const active = useOffersStore((s) => s.active);
  return useMemo(() => selectLiveOffers({ active }, at), [active, at]);
}

// ── Coupons ─────────────────────────────────────────────────────────────────

export async function listCoupons(offerId: string): Promise<OfferCoupon[]> {
  const { data } = await api.get(`/offers/${encodeURIComponent(offerId)}/coupons`);
  return Array.isArray(data?.coupons) ? data.coupons : [];
}

export async function addCoupon(
  offerId: string,
  coupon: { code: string; max_uses?: number; valid_from?: string; valid_to?: string },
): Promise<OfferCoupon[]> {
  const { data } = await api.post(`/offers/${encodeURIComponent(offerId)}/coupons`, coupon);
  return Array.isArray(data?.coupons) ? data.coupons : [];
}

export async function generateCoupons(
  offerId: string,
  batch: { count: number; prefix?: string },
): Promise<OfferCoupon[]> {
  const { data } = await api.post(`/offers/${encodeURIComponent(offerId)}/coupons`, {
    batch: { ...batch, max_uses: 1 },
  });
  return Array.isArray(data?.coupons) ? data.coupons : [];
}

export async function setCouponActive(code: string, isActive: boolean): Promise<OfferCoupon> {
  const { data } = await api.patch(`/offers/coupons/${encodeURIComponent(code)}`, {
    is_active: isActive,
  });
  return data.coupon as OfferCoupon;
}

export async function downloadCouponsCsv(offerId: string, filename: string): Promise<void> {
  const res = await api.get(`/offers/${encodeURIComponent(offerId)}/coupons.csv`, {
    responseType: 'blob',
  });
  downloadBlob(res.data as Blob, filename);
}
