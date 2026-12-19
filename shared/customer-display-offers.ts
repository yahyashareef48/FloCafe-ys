import { isScheduleActiveAt, parseTimeOfDay, shiftLocalDate } from './offer-schedule';
import type { OfferLocalInstant } from './offer-schedule';
import type { OfferDefinition, OfferOrderType } from './offers';

export interface DisplayOfferWindow {
  /** `HH:MM` store-local. */
  start: string;
  /** `HH:MM` store-local; earlier than `start` ends after midnight. */
  end: string;
}

export interface DisplayOffer {
  id: string;
  name: string;
  /** Running at the instant the list was built. */
  live: boolean;
  /** Today's windows that have not ended yet; empty means all day. */
  windows: DisplayOfferWindow[];
}

const IN_STORE_ORDER_TYPES: readonly OfferOrderType[] = ['dine_in', 'takeaway'];

function windowSortKey(offer: DisplayOffer): string {
  return offer.windows[0]?.start ?? '';
}

/**
 * Automatic offers any walk-in customer can get on `at`'s local date that are running or still to
 * come, live ones first. Customer-targeted and delivery/online-only offers are left out.
 */
export function todaysDisplayOffers(
  definitions: readonly OfferDefinition[],
  at: OfferLocalInstant,
): DisplayOffer[] {
  const yesterday = shiftLocalDate(at.localDate, -1);
  const offers: DisplayOffer[] = [];
  for (const offer of definitions) {
    if (offer.activation !== 'auto' || offer.customer) continue;
    const orderTypes = offer.channels.orderTypes;
    if (orderTypes && !orderTypes.some((type) => IN_STORE_ORDER_TYPES.includes(type))) continue;
    const live = isScheduleActiveAt(offer.schedule, at);
    if (offer.schedule.windows.length === 0) {
      if (live) offers.push({ id: offer.id, name: offer.name, live, windows: [] });
      continue;
    }
    const windows = new Map<string, DisplayOfferWindow>();
    for (const window of offer.schedule.windows) {
      const start = parseTimeOfDay(window.start);
      const end = parseTimeOfDay(window.end);
      if (start === null || end === null || start === end) continue;
      // A one-window schedule is active at the window's start minute only on a day it starts on.
      const startsOn = (localDate: string) =>
        isScheduleActiveAt(
          { ...offer.schedule, windows: [window] },
          { localDate, minuteOfDay: start },
        );
      const overnight = start > end;
      const today = startsOn(at.localDate) && (overnight || at.minuteOfDay < end);
      const fromYesterday = overnight && at.minuteOfDay < end && startsOn(yesterday);
      if (today || fromYesterday) {
        windows.set(`${window.start}-${window.end}`, { start: window.start, end: window.end });
      }
    }
    if (windows.size === 0) continue;
    offers.push({
      id: offer.id,
      name: offer.name,
      live,
      windows: [...windows.values()].sort((a, b) => a.start.localeCompare(b.start)),
    });
  }
  return offers.sort(
    (a, b) =>
      Number(b.live) - Number(a.live) ||
      windowSortKey(a).localeCompare(windowSortKey(b)) ||
      (a.name < b.name ? -1 : a.name > b.name ? 1 : 0),
  );
}
