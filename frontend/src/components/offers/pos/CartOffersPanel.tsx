'use client';

import { useMemo, useState } from 'react';
import { BadgePercent, Ticket } from 'lucide-react';
import { useTranslations } from 'use-intl';
import { useAuthStore } from '@/store/auth';
import { useCartStore } from '@/store/cart';
import { storeLocalNow, useOffersStore } from '@/store/offers';
import { tenantCan } from '@/lib/permissions';
import {
  hasCouponOffers,
  livePresets,
  offerNamesById,
  type AppliedOfferView,
} from '@/lib/cart-offers';
import { offerRemovalMode } from '@/lib/offer-selections';
import type { CartOffersState } from '@/hooks/useCartOffers';
import { CartOffersSummary } from './CartOffersSummary';
import { OfferSuggestionBanner } from './OfferSuggestionBanner';
import { RemoveOfferDialog } from './RemoveOfferDialog';
import { ManualOffersSheet } from './ManualOffersSheet';
import { CouponCodeDialog } from './CouponCodeDialog';

/** Everything offers add to the cart footer: the Offers row, nudges, presets and codes. */
export function CartOffersPanel({ offers }: { offers: CartOffersState }) {
  const t = useTranslations('offers');
  const { currentTenant } = useAuthStore();
  const active = useOffersStore((s) => s.active);
  const selections = useCartStore((s) => s.offerSelections);
  const suppressOffer = useCartStore((s) => s.suppressOffer);
  const restoreOffer = useCartStore((s) => s.restoreOffer);
  const toggleManualOffer = useCartStore((s) => s.toggleManualOffer);
  const addCouponCode = useCartStore((s) => s.addCouponCode);
  const removeCouponCode = useCartStore((s) => s.removeCouponCode);
  const setOfferApproval = useCartStore((s) => s.setOfferApproval);
  const [removing, setRemoving] = useState<AppliedOfferView | null>(null);
  const [presetsOpen, setPresetsOpen] = useState(false);
  const [codeOpen, setCodeOpen] = useState(false);

  const currency = currentTenant?.currency || '';
  const presets = useMemo(
    () => (active ? livePresets(active, currency, storeLocalNow(active)) : []),
    [active, currency],
  );
  const names = useMemo(() => offerNamesById(active), [active]);
  const canPickPreset = presets.length > 0 && tenantCan(currentTenant, 'orders.offer.apply');
  const canAddCode = hasCouponOffers(active) && tenantCan(currentTenant, 'orders.coupon.apply');
  const removal = offerRemovalMode(active, {
    remove: tenantCan(currentTenant, 'orders.offer.remove'),
    create: tenantCan(currentTenant, 'orders.create'),
  });
  const removed = selections.suppressedOfferIds.map((offerId) => ({
    offerId,
    name: names.get(offerId) ?? offerId,
  }));

  return (
    <>
      <CartOffersSummary
        view={offers.view}
        estimating={offers.estimating}
        removed={removed}
        couponCodes={selections.couponCodes}
        onRemove={removal ? setRemoving : null}
        onRestore={restoreOffer}
        onRemoveCode={removeCouponCode}
      />
      <OfferSuggestionBanner suggestions={offers.view?.suggestions ?? []} />
      {(canPickPreset || canAddCode) && (
        <div className="mb-3 flex gap-2">
          {canPickPreset && (
            <button
              type="button"
              onClick={() => setPresetsOpen(true)}
              data-testid="cart-add-offer"
              className="touch-target flex-1 gap-1.5 rounded-lg border border-border px-2 text-xs font-medium text-muted-foreground hover:bg-muted hover:text-foreground"
            >
              <BadgePercent size={14} />
              {t('addOffer')}
            </button>
          )}
          {canAddCode && (
            <button
              type="button"
              onClick={() => setCodeOpen(true)}
              data-testid="cart-add-code"
              className="touch-target flex-1 gap-1.5 rounded-lg border border-border px-2 text-xs font-medium text-muted-foreground hover:bg-muted hover:text-foreground"
            >
              <Ticket size={14} />
              {t('addCode')}
            </button>
          )}
        </div>
      )}
      {removing && (
        <RemoveOfferDialog
          offerName={removing.name}
          requiresPin={removal === 'pin'}
          onConfirm={(approval) => {
            suppressOffer(removing.offerId);
            if (approval) setOfferApproval(approval);
          }}
          onClose={() => setRemoving(null)}
        />
      )}
      {presetsOpen && (
        <ManualOffersSheet
          presets={presets}
          selectedIds={selections.manualOfferIds}
          onApply={(preset, approval) => {
            toggleManualOffer(preset.id);
            if (approval) setOfferApproval(approval);
          }}
          onUnselect={(preset) => toggleManualOffer(preset.id)}
          onClose={() => setPresetsOpen(false)}
        />
      )}
      {codeOpen && <CouponCodeDialog onSubmit={addCouponCode} onClose={() => setCodeOpen(false)} />}
    </>
  );
}
