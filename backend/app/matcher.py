"""
Feasibility math shared by both leg models (`app.group_matcher` is the actual
caller — this module owns no policy of its own anymore, just the interval-
intersection check + timeline builder for a pickup leg and its dropoff
mirror). Reads the data model (models.py) and asks a `RoutingProvider`
(routing/) for travel times, but owns no geometry or data shapes of its own.

  - `passes_cheap_filters` / `passes_cheap_filters_dropoff`: same
    destination/origin, window overlap, seats remain. NO routing — fast
    rejects run before paying for travel-time queries.
  - `feasible_schedule` / `feasible_dropoff_schedule`: the expensive check.
    Given a driver and an ORDERED list of riders, is there any departure time
    that keeps EVERYONE inside their pickup AND arrival windows? Returns the
    schedule (with detour) if so, else None.
  - `build_timeline` / `build_dropoff_timeline`: concrete per-stop ETAs for
    an already-proven-feasible schedule.

----------------------------------------------------------------------------
Feasibility as interval intersection (the important idea)
----------------------------------------------------------------------------
A driver does not have a single fixed departure time — they have a pickup
*window* at their origin. Once we fix the route (driver.origin -> each rider's
origin in order -> the shared destination), every leg's duration is fixed, so
the only free variable is the departure time `T`.

Every constraint is therefore a simple bound on `T`:

  * driver leaves within their own pickup window:      T in driver.pickup
  * each rider is collected within THEIR pickup window: T + offset_to_rider_i
                                                        in rider_i.pickup
  * everyone reaches the destination on time:          T + offset_to_dest
                                                        <= each arrival.latest

Shifting each window back by the relevant offset turns all of these into
intervals on `T`. The trip is feasible iff those intervals share a common
instant, i.e. max(all lower bounds) <= min(all upper bounds). Picking one
representative departure time and "walking the timeline" instead would risk
false negatives (e.g. leaving at the earliest moment makes you arrive at a
rider before their window opens, when a slightly later departure would work).

ASSUMPTION 1 (v1): NO WAITING at pickups. The schedule is a rigid function of
`T`; a driver cannot arrive early at a rider's origin and idle. This keeps the
math a clean interval intersection. Allowing waiting would make the timeline
piecewise and is a deliberate non-goal for now.

ASSUMPTION 2 (v1): EARLY ARRIVAL IS FINE. At the destination only the LATEST
bound binds (you must not be dropped after arrival.latest); arriving before
arrival.earliest is acceptable (you simply wait at the destination). Without
this, families whose pickup window + drive lands them at the destination before
it "opens" would be infeasible even travelling alone — which is how real
school/activity windows actually behave.
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime, timedelta

from app.models import Location, StopTime, TimeWindow, Trip
from app.routing.base import RoutingProvider
from app.routing.haversine import haversine_km

# Two destinations within this many metres count as "the same place". Real
# addresses never line up to the decimal, so exact-coordinate matching is too
# strict; a small radius matches how a real app behaves.
DEST_MATCH_RADIUS_M = 150.0

# Each stop realistically takes a couple of minutes (a family getting in or
# out of the car) — modeled as a fixed dwell added to the clock at each stop,
# not a display-only range. Every later stop's ETA is pushed back accordingly.
STOP_MINUTES = 2


def same_destination(a: Location, b: Location) -> bool:
    """True if two destinations are close enough to count as the same place.

    Within `DEST_MATCH_RADIUS_M` metres. This lets people who typed the same
    real address (whose geocoded coordinates differ slightly) still match.
    """
    return haversine_km(a, b) * 1000.0 <= DEST_MATCH_RADIUS_M


def passes_cheap_filters(rider: Trip, driver: Trip, seats_remaining: int) -> bool:
    """Fast, routing-free reject test for a (rider, driver) pair.

    All three must hold for the pair to be worth the expensive feasibility
    check:
      1. same destination,
      2. arrival windows overlap at all (if they can't even arrive in a shared
         span, no schedule can fit), and
      3. the driver still has room for this rider's whole party.

    `seats_remaining` is passed in (not read off the driver) because it shrinks
    as the greedy loop fills the car.
    """
    return (
        same_destination(rider.destination, driver.destination)
        and rider.arrival.overlaps(driver.arrival)
        and seats_remaining >= rider.party_size
    )


@dataclass
class FeasibleSchedule:
    """A proven-feasible plan for a driver carrying riders in a given order.

    Times are all derived from the feasible departure window. We expose the
    whole window (not just one instant) because later events — arrival ETA,
    UI display — may want to pick a specific point in it.
    """

    earliest_departure: datetime
    latest_departure: datetime
    detour_minutes: float          # added vs. the driver going straight to dest
    arrival_if_earliest: datetime  # destination ETA if leaving as early as legal
    # Destination ETA if leaving as LATE as legal — this is what's actually
    # scheduled/displayed (see build_timeline/build_dropoff_timeline): leaving
    # early is allowed (Assumption 2) but wastes everyone's time sitting
    # around before the door opens, so the planned departure is the latest
    # one that still gets everyone there by their own deadline, not the
    # earliest one that happens to be feasible.
    arrival_if_latest: datetime


def _offsets_with_dwell(router: RoutingProvider, stops: list[Location]) -> tuple[list[float], float]:
    """Cumulative minutes from departure to *arriving at* each stop, INCLUDING
    the fixed STOP_MINUTES dwell spent at every intermediate stop (a pickup or
    a drop-off) before driving on. Also returns the pure DRIVE total (no
    dwell) for the detour metric.

    Modeling the dwell here — not just as a display range in the timeline — is
    what makes the arrival deadline actually honored: without it, adding a
    2-minute stop to the drawn timeline pushed the real arrival past the
    arrive-by time (e.g. a 7:45 deadline arriving at 7:47). With it, the
    departure the intersection math picks is early enough that arrival +
    dwells still lands by the deadline.

    stops[0] is the origin (no dwell — departure IS time T); stops[-1] is the
    final destination (no dwell after arriving). Every stop strictly between
    is dwelled at before continuing.
    """
    offsets: list[float] = [0.0]  # offset to reach stops[0] (the origin) is 0
    drive_total = 0.0
    dwell_total = 0.0
    for i in range(len(stops) - 1):
        # Leaving stops[i]: if it's an intermediate stop (not the origin), we
        # dwell there before driving on to stops[i + 1].
        if i >= 1:
            dwell_total += STOP_MINUTES
        drive_total += router.duration_minutes(stops[i], stops[i + 1])
        offsets.append(drive_total + dwell_total)
    return offsets, drive_total


def feasible_schedule(
    router: RoutingProvider,
    driver: Trip,
    riders_in_order: list[Trip],
) -> FeasibleSchedule | None:
    """Is there a departure time that satisfies everyone? If so, describe it.

    The route is fixed as: driver.origin -> each rider's origin (in the given
    order) -> the shared destination. We compute the cumulative travel offset
    from departure to each pickup and to the destination, express every pickup
    and arrival window as a bound on the departure time `T`, and intersect.

    Returns a `FeasibleSchedule` if the intersection is non-empty, else None.
    """
    # Cumulative travel time (minutes) from departure to each successive stop,
    # including the per-stop dwell (see _offsets_with_dwell).
    stops: list[Location] = [driver.origin]
    stops += [r.origin for r in riders_in_order]
    stops.append(driver.destination)

    offsets, drive_total = _offsets_with_dwell(router, stops)
    # offsets now lines up with `stops`: offsets[k] = minutes to reach stops[k].
    offset_to_dest = offsets[-1]

    # Build the departure-time bounds. We accumulate the tightest [lo, hi].
    lo = driver.pickup.earliest
    hi = driver.pickup.latest

    def _tighten(window: TimeWindow, offset_min: float) -> tuple[datetime, datetime]:
        """Shift a window back by an offset to express it as bounds on T."""
        shift = timedelta(minutes=offset_min)
        return window.earliest - shift, window.latest - shift

    # Each rider must be collected inside their pickup window.
    for idx, rider in enumerate(riders_in_order, start=1):  # stops[1..n] are riders
        r_lo, r_hi = _tighten(rider.pickup, offsets[idx])
        lo, hi = max(lo, r_lo), min(hi, r_hi)

    # Everyone (driver + all riders) must reach the destination no later than
    # their arrival.latest. Early arrival is fine (Assumption 2), so the
    # earliest bound does NOT constrain the departure time.
    for trip in [driver, *riders_in_order]:
        a_hi = trip.arrival.latest - timedelta(minutes=offset_to_dest)
        hi = min(hi, a_hi)

    if lo > hi:
        return None  # no departure time satisfies all constraints

    direct = router.duration_minutes(driver.origin, driver.destination)
    return FeasibleSchedule(
        earliest_departure=lo,
        latest_departure=hi,
        # Detour is EXTRA driving vs. going straight there — measured on drive
        # time only, so per-stop dwell doesn't inflate the "+N min detour" line.
        detour_minutes=drive_total - direct,
        arrival_if_earliest=lo + timedelta(minutes=offset_to_dest),
        arrival_if_latest=hi + timedelta(minutes=offset_to_dest),
    )


# ---------------------------------------------------------------------------
# STEP 1b: the DROPOFF mirror image (return legs)
# ---------------------------------------------------------------------------
# The classic model above is "collect everyone, one shared destination."
# A RETURN leg is the mirror: everyone boards together at the shared event
# location, and each rider is dropped at their OWN home. Same interval-
# intersection math, with the window roles rearranged:
#
#   * every pickup window binds at offset 0 (all boarding happens at
#     departure — there are no en-route pickups),
#   * each rider's arrival.latest binds at THEIR drop stop's offset,
#   * the driver's arrival.latest binds at the final stop (their own home).
#
# arrival.earliest never binds (being home early is fine — Assumption 2,
# same early-arrival rule as the outbound model).


def passes_cheap_filters_dropoff(rider: Trip, driver: Trip, seats_remaining: int) -> bool:
    """Fast, routing-free reject test for a dropoff-leg (rider, driver) pair.

    Mirrors `passes_cheap_filters` for the shared-boarding-point model:
      1. same ORIGIN (everyone boards at the same place — true by construction
         when legs are built from one event, but kept for engine integrity),
      2. boarding (pickup) windows overlap — they all leave together, and
      3. the driver still has room for this rider's whole party.

    Deliberately NO destination/arrival-window requirement between rider and
    driver: different homes is the entire point of this mode.
    """
    return (
        same_destination(rider.origin, driver.origin)
        and rider.pickup.overlaps(driver.pickup)
        and seats_remaining >= rider.party_size
    )


def feasible_dropoff_schedule(
    router: RoutingProvider,
    driver: Trip,
    riders_in_order: list[Trip],
) -> FeasibleSchedule | None:
    """Is there a departure time from the shared boarding point that gets every
    rider home inside their own window (and the driver inside theirs)?

    The route is fixed as: shared origin -> each rider's destination (in the
    given drop order) -> the driver's own destination.
    """
    stops: list[Location] = [driver.origin]
    stops += [r.destination for r in riders_in_order]
    stops.append(driver.destination)

    offsets, drive_total = _offsets_with_dwell(router, stops)
    offset_to_dest = offsets[-1]

    # Everyone boards at departure: intersect all pickup windows at offset 0.
    lo = driver.pickup.earliest
    hi = driver.pickup.latest
    for rider in riders_in_order:
        lo, hi = max(lo, rider.pickup.earliest), min(hi, rider.pickup.latest)

    # Each rider must be home by their own arrival.latest, measured at THEIR
    # drop stop; the driver's own deadline binds at the final stop.
    for idx, rider in enumerate(riders_in_order, start=1):  # stops[1..n]
        hi = min(hi, rider.arrival.latest - timedelta(minutes=offsets[idx]))
    hi = min(hi, driver.arrival.latest - timedelta(minutes=offset_to_dest))

    if lo > hi:
        return None

    direct = router.duration_minutes(driver.origin, driver.destination)
    return FeasibleSchedule(
        earliest_departure=lo,
        latest_departure=hi,
        detour_minutes=drive_total - direct,
        arrival_if_earliest=lo + timedelta(minutes=offset_to_dest),
        arrival_if_latest=hi + timedelta(minutes=offset_to_dest),
    )


def _can_share(rider: Trip, manifest: list[Trip]) -> bool:
    """May `rider` join a car that already holds `manifest`?

    A rider who opted out of sharing (`share_ok=False`) may only ride alone, and
    nobody may be added to a car that already holds such a rider.
    """
    if manifest and not rider.share_ok:
        return False
    return all(m.share_ok for m in manifest)


def _feasible_candidate_count(
    router: RoutingProvider, rider: Trip, drivers: list[Trip], mode: str = "pickup"
) -> int:
    """How many EMPTY drivers could feasibly carry this rider alone.

    Used only to order riders (most-constrained-first). Cheap filter then the
    real feasibility check, each driver considered as an empty car. `mode`
    picks the leg model ('pickup' or 'dropoff').
    """
    cheap = passes_cheap_filters if mode == "pickup" else passes_cheap_filters_dropoff
    feas = feasible_schedule if mode == "pickup" else feasible_dropoff_schedule
    count = 0
    for driver in drivers:
        if not cheap(rider, driver, driver.seats):
            continue
        if feas(router, driver, [rider]) is not None:
            count += 1
    return count


def _short_place(label: str | None, fallback: str) -> str:
    """A short, human name for a stop label — full geocoded addresses for a
    named place (a school, a park) come back from Nominatim as "Name, house
    number, street, neighborhood, city, county, state, zip, country," which
    is unreadable in a one-line stop label. Take just the first component
    UNLESS it's a bare house number (a plain home address, not a named
    place), in which case pair it with the street name too so "6904" alone
    doesn't lose the only useful part of the address."""
    if not label:
        return fallback
    parts = [p.strip() for p in label.split(",") if p.strip()]
    if not parts:
        return fallback
    if parts[0].replace(" ", "").isdigit() and len(parts) > 1:
        return f"{parts[0]} {parts[1]}"
    return parts[0]


def build_timeline(
    router: RoutingProvider,
    driver: Trip,
    riders_in_order: list[Trip],
    departure: datetime,
) -> list[StopTime]:
    """Concrete ETAs along the route, assuming the driver leaves at `departure`.

    Walks the same stop order the feasibility check uses (origin -> each rider ->
    destination), accumulating leg times into a clock time at each stop.
    """
    timeline = [
        StopTime(kind="depart", label=f"{driver.family} departs", time=departure)
    ]
    clock = departure
    prev = driver.origin
    for rider in riders_in_order:
        clock = clock + timedelta(minutes=router.duration_minutes(prev, rider.origin))
        timeline.append(
            StopTime(kind="pickup", label=f"Pick up {rider.family}", time=clock)
        )
        clock = clock + timedelta(minutes=STOP_MINUTES)  # time spent at this stop
        prev = rider.origin
    clock = clock + timedelta(minutes=router.duration_minutes(prev, driver.destination))
    dest = _short_place(driver.destination.label, "destination")
    timeline.append(StopTime(kind="arrive", label=f"Arrive {dest}", time=clock))
    return timeline


def build_dropoff_timeline(
    router: RoutingProvider,
    driver: Trip,
    riders_in_order: list[Trip],
    departure: datetime,
) -> list[StopTime]:
    """Concrete ETAs along a DROPOFF leg: shared origin -> each rider's own
    destination -> the driver's destination. Mirrors `build_timeline` with
    per-rider drop stops instead of per-rider pickups.
    """
    origin = _short_place(driver.origin.label, "the event")
    timeline = [
        StopTime(kind="depart", label=f"{driver.family} departs {origin}", time=departure)
    ]
    clock = departure
    prev = driver.origin
    for rider in riders_in_order:
        clock = clock + timedelta(minutes=router.duration_minutes(prev, rider.destination))
        timeline.append(
            StopTime(kind="dropoff", label=f"Drop off {rider.family}", time=clock)
        )
        clock = clock + timedelta(minutes=STOP_MINUTES)  # time spent at this stop
        prev = rider.destination
    clock = clock + timedelta(minutes=router.duration_minutes(prev, driver.destination))
    dest = _short_place(driver.destination.label, "home")
    timeline.append(StopTime(kind="arrive", label=f"Arrive {dest}", time=clock))
    return timeline
