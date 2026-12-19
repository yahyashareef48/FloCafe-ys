import { useOffersStore } from './offers';

/** Offers on or off for printouts and exports; fetches once if nothing has, and unknown reads as off. */
export async function offersEnabledNow(): Promise<boolean> {
  if (!useOffersStore.getState().active) await useOffersStore.getState().refreshActive();
  return useOffersStore.getState().active?.enabled === true;
}
