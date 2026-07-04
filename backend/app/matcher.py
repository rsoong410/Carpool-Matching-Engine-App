"""
The greedy carpool matcher (v1).

This module is the only place that knows the *policy* for turning a pile of
`Trip`s into `Carpool`s. It reads the data model (models.py) and asks a
`RoutingProvider` (routing/) for travel times, but owns no geometry or data
shapes of its own.

The overall algorithm (built in two steps):

  STEP 1 (this file, so far): the cheap filters + the feasibility check.
    - `split_by_role`      : drivers vs. riders.
    - `passes_cheap_filters`: same destination, arrival windows overlap, seats
                              remain. NO routing — these are the fast rejects we
                              run before paying for travel-time queries.
    - `feasible_schedule`  : the expensive check. Given a driver and an ORDERED
                              list of riders to pick up, is there any departure
                              time that keeps EVERYONE inside their pickup AND
                              arrival windows? Returns the schedule (with detour)
                              if so, else None.

  STEP 2 (next): the greedy assignment loop, which will call the two above.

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

from app.models import Carpool, Location, StopTime, TimeWindow, Trip
from app.routing.base import RoutingProvider
from app.routing.haversine import haversine_km

# Two destinations within this many metres count as "the same place". Real
# addresses never line up to the decimal, so exact-coordinate matching is too
# strict; a small radius matches how a real app behaves.
DEST_MATCH_RADIUS_M = 150.0

# Each pickup realistically takes a couple of minutes (a family getting in the
# car), which the rigid drive-time model ignores. We surface that as a small
# grace window on stop ETAs: the displayed time becomes a range whose upper end
# adds this many minutes per pickup made so far.
GRACE_MINUTES_PER_PICKUP = 3


def split_by_role(trips: list[Trip]) -> tuple[list[Trip], list[Trip]]:
    """Partition trips into (drivers, riders), preserving input order."""
    drivers = [t for t in trips if t.role.value == "driver"]
    riders = [t for t in trips if t.role.value == "rider"]
    return drivers, riders


def same_destination(a: Location, b: Location) -> bool:
    """True if two destinations are close enough to count as the same place.

    Within `DEST_MATCH_RADIUS_M` metres. This lets people who typed the same
    real address (whose geocoded coordinates differ slightly) still match.
    """
    return haversine_km(a, b) * 1000.0 <= DEST_MATCH_RADIUS_M


def _occurs_on_weekdays(days: list[int], trip: Trip) -> set[int]:
    """The calendar weekdays (0=Sun..6=Sat, matching the app's day-of-week
    picker) this event occurs on: its own `days` if it's a recurring event,
    else just the single weekday of its one-time date."""
    if days:
        return set(days)
    python_weekday = trip.pickup.earliest.weekday()  # Mon=0 .. Sun=6
    return {(python_weekday + 1) % 7}


def days_overlap(days_a: list[int], trip_a: Trip, days_b: list[int], trip_b: Trip) -> bool:
    """True if two events could ever fall on the same calendar day.

    Recurrence-aware matching: a rider who only travels Mondays shouldn't be
    offered (or able to request/accept) a driver who only drives weekends, and
    a one-time event should only match someone else free on its actual date.
    Two recurring events match if their weekday sets share at least one day;
    a one-time event is pinned to the single weekday of its own trip date.
    """
    return bool(_occurs_on_weekdays(days_a, trip_a) & _occurs_on_weekdays(days_b, trip_b))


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
        and seats_remaining >= rider.seats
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
    # Cumulative travel time (minutes) from departure to each successive stop.
    stops: list[Location] = [driver.origin]
    stops += [r.origin for r in riders_in_order]
    stops.append(driver.destination)

    offsets: list[float] = [0.0]  # offset to reach stops[0] (the origin) is 0
    for i in range(len(stops) - 1):
        leg = router.duration_minutes(stops[i], stops[i + 1])
        offsets.append(offsets[-1] + leg)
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
        detour_minutes=offset_to_dest - direct,
        arrival_if_earliest=lo + timedelta(minutes=offset_to_dest),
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
        and seats_remaining >= rider.seats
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

    offsets: list[float] = [0.0]
    for i in range(len(stops) - 1):
        leg = router.duration_minutes(stops[i], stops[i + 1])
        offsets.append(offsets[-1] + leg)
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
        detour_minutes=offset_to_dest - direct,
        arrival_if_earliest=lo + timedelta(minutes=offset_to_dest),
    )


# ---------------------------------------------------------------------------
# STEP 2: the greedy assignment loop
# ---------------------------------------------------------------------------
# With the cheap filters and feasibility check in hand, the loop itself is
# small. Policy choices, all v1 and all reversible:
#
#   * Rider order: MOST-CONSTRAINED-FIRST. We process riders with the fewest
#     feasible drivers first, so a rider with only one option isn't starved by
#     a flexible rider greedily taking that car. (Computed once against empty
#     cars — a heuristic, not a guarantee of global optimality.)
#
#   * Driver choice: SMALLEST ADDED DETOUR. For each rider we pick the driver
#     (and pickup position) that adds the least driving time. This is the metric
#     we already have plumbed; "fill cars fully" is a different objective we are
#     deliberately not chasing yet.
#
#   * Multi-rider cars: CHEAPEST INSERTION. A car may already hold riders, so we
#     try the newcomer at every position in the existing pickup order and keep
#     the feasible one with the smallest increase in total detour.
#
# The result is a greedy local optimum, not a globally optimal assignment. That
# is an honest, explainable v1; smarter search can come later behind the same
# function signature.


@dataclass
class MatchResult:
    """What the matcher produces: the carpools formed and the riders left over.

    `unmatched` is a first-class, valid outcome — a rider nobody could carry
    within everyone's windows comes back here rather than being forced into a
    car that breaks a constraint.
    """

    carpools: list[Carpool]
    unmatched: list[Trip]


def _seats_used(manifest: list[Trip]) -> int:
    """Total party size currently assigned to a car."""
    return sum(r.seats for r in manifest)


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
    picks the leg model ('pickup' or 'dropoff'); the default keeps `match()`
    and every legacy caller untouched.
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


def match(router: RoutingProvider, trips: list[Trip]) -> MatchResult:
    """Greedily assign riders to drivers; return the carpools and the leftovers.

    See the block comment above for the policy. The flow:
      1. split into drivers / riders;
      2. order riders most-constrained-first;
      3. for each rider, find the (driver, pickup position) with the smallest
         added detour that keeps the whole car feasible, and assign it;
      4. riders with no feasible car come back as `unmatched`.
    """
    drivers, riders = split_by_role(trips)

    # Working state per driver: the ordered manifest and its current detour.
    manifests: dict[str, list[Trip]] = {d.id: [] for d in drivers}
    current_detour: dict[str, float] = {d.id: 0.0 for d in drivers}

    # Step 2: most-constrained-first. Tie-break by bigger party (harder to seat)
    # then id, so the order is deterministic.
    order = sorted(
        riders,
        key=lambda r: (
            _feasible_candidate_count(router, r, drivers),
            -r.seats,
            r.id,
        ),
    )

    unmatched: list[Trip] = []

    for rider in order:
        # Best assignment found so far: (added_detour, driver_id, position, sched).
        best: tuple[float, str, int, FeasibleSchedule] | None = None

        for driver in drivers:
            manifest = manifests[driver.id]
            seats_remaining = driver.seats - _seats_used(manifest)
            if not passes_cheap_filters(rider, driver, seats_remaining):
                continue
            if not _can_share(rider, manifest):
                continue  # private-ride rider can't join an occupied car

            # Cheapest insertion: try the newcomer at every pickup position.
            for pos in range(len(manifest) + 1):
                trial = manifest[:pos] + [rider] + manifest[pos:]
                sched = feasible_schedule(router, driver, trial)
                if sched is None:
                    continue
                added = sched.detour_minutes - current_detour[driver.id]
                # Tie-break on driver id for determinism.
                key = (added, driver.id, pos)
                if best is None or key < (best[0], best[1], best[2]):
                    best = (added, driver.id, pos, sched)

        if best is None:
            unmatched.append(rider)
            continue

        _, driver_id, pos, sched = best
        manifest = manifests[driver_id]
        manifests[driver_id] = manifest[:pos] + [rider] + manifest[pos:]
        current_detour[driver_id] = sched.detour_minutes

    # Build Carpool results for drivers who ended up carrying someone.
    carpools: list[Carpool] = []
    for driver in drivers:  # input order, for stable output
        manifest = manifests[driver.id]
        if not manifest:
            continue
        sched = feasible_schedule(router, driver, manifest)  # final, always feasible
        carpools.append(
            Carpool(
                driver=driver,
                riders=manifest,
                total_detour_minutes=sched.detour_minutes if sched else None,
                estimated_arrival=sched.arrival_if_earliest if sched else None,
                estimated_arrival_latest=(
                    sched.arrival_if_earliest
                    + timedelta(minutes=GRACE_MINUTES_PER_PICKUP * len(manifest))
                    if sched else None
                ),
                timeline=build_timeline(router, driver, manifest, sched.earliest_departure)
                if sched else [],
            )
        )

    return MatchResult(carpools=carpools, unmatched=unmatched)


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
    grace = timedelta(minutes=0)  # accumulates GRACE_MINUTES_PER_PICKUP per pickup
    prev = driver.origin
    for rider in riders_in_order:
        clock = clock + timedelta(minutes=router.duration_minutes(prev, rider.origin))
        grace = grace + timedelta(minutes=GRACE_MINUTES_PER_PICKUP)
        timeline.append(
            StopTime(
                kind="pickup",
                label=f"Pick up {rider.family}",
                time=clock,
                time_latest=clock + grace,
            )
        )
        prev = rider.origin
    clock = clock + timedelta(minutes=router.duration_minutes(prev, driver.destination))
    dest = driver.destination.label or "destination"
    timeline.append(
        StopTime(kind="arrive", label=f"Arrive {dest}", time=clock, time_latest=clock + grace)
    )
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
    origin = driver.origin.label or "the event"
    timeline = [
        StopTime(kind="depart", label=f"{driver.family} departs {origin}", time=departure)
    ]
    clock = departure
    grace = timedelta(minutes=0)  # each drop takes a couple of minutes too
    prev = driver.origin
    for rider in riders_in_order:
        clock = clock + timedelta(minutes=router.duration_minutes(prev, rider.destination))
        grace = grace + timedelta(minutes=GRACE_MINUTES_PER_PICKUP)
        timeline.append(
            StopTime(
                kind="dropoff",
                label=f"Drop off {rider.family}",
                time=clock,
                time_latest=clock + grace,
            )
        )
        prev = rider.destination
    clock = clock + timedelta(minutes=router.duration_minutes(prev, driver.destination))
    dest = driver.destination.label or "home"
    timeline.append(
        StopTime(kind="arrive", label=f"Arrive {dest}", time=clock, time_latest=clock + grace)
    )
    return timeline
