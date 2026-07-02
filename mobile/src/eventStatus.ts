/**
 * Shared event-status logic — used by both App.tsx (the main list) and
 * CalendarTab.tsx (the calendar view), which previously each carried their
 * own copy of `isConfirmedEvent`/schedule-line logic. Pulled out into its
 * own file (rather than exported from App.tsx, where it originally lived)
 * specifically so CalendarTab can import it without a circular import —
 * App.tsx is CalendarTab's consumer, so CalendarTab importing FROM App.tsx
 * would be backwards.
 */

import { hhmmRange, windowStr } from './theme';
import { EventOut } from './types';

/** Is this event fully confirmed — a driver's OWN trip is always real and
 * happening regardless of riders (only a pending ask awaiting the driver's
 * OWN decision makes it "unconfirmed" — riders are a bonus, not what makes
 * the trip real); a rider's event is confirmed once their request is
 * accepted. Drives the main screen's Confirmed/Unconfirmed split and the
 * calendar's green/amber dots. */
export function isConfirmedEvent(e: EventOut): boolean {
  return e.trip.role === 'driver'
    // Confirmed once there's at least one REAL accepted rider (a locked-in
    // car doesn't become "unconfirmed" just because someone else also has
    // an ask pending — that's still worth surfacing, via
    // pending_request_count elsewhere, but it's a separate concern from
    // "is this car real"). With zero accepted riders, it's confirmed only
    // when there's nothing outstanding either (a brand-new event); a
    // pending ask with nobody accepted yet is genuinely undecided.
    ? (e.your_carpool?.riders.length ?? 0) > 0 || e.pending_request_count === 0
    : e.request_status === 'accepted';
}

/** Once matched, the engine has already picked ONE real, feasible schedule
 * (not just "the earliest possible") — show that actual time instead of the
 * raw pickup/arrival window, labeled "Planned" since it's still the
 * engine's pick, not something the driver has live-confirmed they're
 * actually doing. Pre-match, there's genuinely no fixed time yet, so the
 * full window (both ends) is the honest thing to show instead. */
export function scheduleLines(
  e: EventOut,
): { leaveLabel: string; leave: string; arriveLabel: string; arrive: string } {
  const cp = e.your_carpool;
  if (isConfirmedEvent(e) && cp) {
    let leave: string;
    if (e.trip.role === 'driver') {
      const depart = cp.timeline[0];
      leave = depart ? hhmmRange(depart.time, depart.time_latest) : windowStr(e.trip.pickup);
    } else {
      const idx = cp.riders.findIndex((r) => r.id === e.trip.id);
      const myStop = idx >= 0 ? cp.timeline[idx + 1] : null;
      leave = myStop ? hhmmRange(myStop.time, myStop.time_latest) : windowStr(e.trip.pickup);
    }
    const arriveStop = cp.timeline[cp.timeline.length - 1];
    const arrive = arriveStop ? hhmmRange(arriveStop.time, arriveStop.time_latest) : windowStr(e.trip.arrival);
    return { leaveLabel: 'Planned leave', leave, arriveLabel: 'Planned arrival', arrive };
  }
  return { leaveLabel: 'Leave', leave: windowStr(e.trip.pickup), arriveLabel: 'Arrive', arrive: windowStr(e.trip.arrival) };
}
