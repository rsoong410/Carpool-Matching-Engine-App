"""
The group-event solver: decides WHO DRIVES, not just who rides with whom.

`matcher.py`'s `match()` takes a role (driver/rider) as an INPUT on every
`Trip` — this module answers a genuinely different question: given a set of
people who only stated their own origin, preferred windows, and whether they
COULD drive, decide who actually drives, in what pickup order, for one leg of
a group event (outbound or return — each leg is solved independently, since
different drivers each way is allowed).

This deliberately REUSES `matcher.py`'s feasibility math unchanged
(`feasible_schedule`, `build_timeline`, `passes_cheap_filters`,
`_feasible_candidate_count`'s "how many empty cars could take me alone"
idea) rather than reinventing interval-intersection scheduling — the only
new problem here is the OUTER loop over who's the driver. Same honest
stance as `match()`: a greedy local optimum, not a globally optimal
assignment.

Policy (in order):
  1. Anyone who both CAN drive and PREFERS to drive just drives — no auction.
     A stated preference to drive is honored outright rather than treated as
     a soft tiebreaker, since a tiebreaker can still lose to "it's cheaper for
     you to ride along today," which would ignore what they actually asked for.
  2. Everyone else is processed MOST-CONSTRAINED-FIRST (fewest other cars
     could feasibly seat them alone) — this is "start with the most
     restrictive schedule." Each is tried as a rider (cheapest insertion) in
     every remaining candidate driver's car, INCLUDING drivers who haven't
     "activated" yet (their car is still empty) — inserting the first rider
     into an unopened car is what makes that candidate an actual driver.
  3. If nobody's car fits them and they can drive, they drive themselves
     (a valid, if empty, car — they're going, alone, and should know that).
     If they can't drive either, they're unmatched — a real, valid outcome,
     not an error (same stance as `MatchResult.unmatched`).
"""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import timedelta

from typing import Literal

from app.matcher import (
    GRACE_MINUTES_PER_PICKUP,
    _can_share,
    _feasible_candidate_count,
    build_dropoff_timeline,
    build_timeline,
    feasible_dropoff_schedule,
    feasible_schedule,
    passes_cheap_filters,
    passes_cheap_filters_dropoff,
)
from app.models import Carpool, Trip
from app.routing.base import RoutingProvider


@dataclass
class LegParticipant:
    """One person's synthetic `Trip` for ONE leg (outbound or return) of a
    group event, plus what they told us about driving. `trip.origin`/
    `trip.destination` are already swapped for a return leg by the caller —
    this module doesn't know or care which leg it's solving."""

    owner: str
    trip: Trip
    can_drive: bool
    prefers_to_drive: bool


@dataclass
class LegCar:
    driver_owner: str
    carpool: Carpool  # driver=this owner's Trip, riders=assigned Trips in pickup order


@dataclass
class LegAssignment:
    cars: list[LegCar] = field(default_factory=list)
    unmatched_owners: list[str] = field(default_factory=list)


LegMode = Literal["pickup", "dropoff"]


def _fns_for_mode(mode: LegMode):
    """The (cheap filter, feasibility, timeline) trio for one leg model."""
    if mode == "dropoff":
        return passes_cheap_filters_dropoff, feasible_dropoff_schedule, build_dropoff_timeline
    return passes_cheap_filters, feasible_schedule, build_timeline


def _build_carpool(
    router: RoutingProvider, driver_trip: Trip, riders: list[Trip], mode: LegMode = "pickup"
) -> Carpool:
    _cheap, feas, timeline_fn = _fns_for_mode(mode)
    sched = feas(router, driver_trip, riders)
    if sched is None:
        # Only reachable if a manifest we already proved feasible incrementally
        # somehow isn't feasible as a whole — never, given `manifests` is only
        # ever updated right after a fresh feasibility check on that exact
        # manifest. Kept as an explicit contract check rather than silently
        # returning a broken Carpool.
        raise AssertionError("manifest expected to already be feasible")
    return Carpool(
        driver=driver_trip,
        riders=riders,
        leg_mode=mode,
        total_detour_minutes=sched.detour_minutes,
        estimated_arrival=sched.arrival_if_earliest,
        estimated_arrival_latest=sched.arrival_if_earliest
        + timedelta(minutes=GRACE_MINUTES_PER_PICKUP * len(riders)),
        timeline=timeline_fn(router, driver_trip, riders, sched.earliest_departure),
    )


def _solo_feasible(router: RoutingProvider, trip: Trip) -> bool:
    """Can this person even make their OWN direct trip within their own
    stated pickup/arrival window? The Trip model only validates that
    `arrival.latest >= pickup.earliest` — it has no idea whether that's
    enough real drive time. Someone whose own numbers don't leave enough
    time to reach the destination can't be a driver (not even of themselves)
    and shouldn't be forced into one, which would otherwise build a
    contradictory, un-renderable Carpool downstream."""
    # With no riders, pickup and dropoff mode are the same route
    # (origin -> destination), so the classic check covers both.
    return feasible_schedule(router, trip, []) is not None


def assign_roles(
    router: RoutingProvider,
    participants: list[LegParticipant],
    mode: LegMode = "pickup",
) -> LegAssignment:
    """Decide who drives, who rides (and in what order), for ONE leg.

    `mode` picks the leg model: 'pickup' (outbound — collect everyone, one
    shared destination) or 'dropoff' (return — everyone boards together,
    each rider dropped at their OWN home). The greedy loop is identical;
    only the feasibility/cheap-filter/timeline trio changes.
    """
    cheap, feas, _timeline_fn = _fns_for_mode(mode)
    by_owner = {p.owner: p for p in participants}
    driver_candidates = [p for p in participants if p.can_drive]

    manifests: dict[str, list[Trip]] = {}   # driver owner -> ordered rider Trips
    current_detour: dict[str, float] = {}
    driver_of: dict[str, str] = {}          # any owner -> whose car they ended up in (their own, if driving)
    unmatched: list[str] = []

    # Step 1: an explicit preference to drive is honored outright, not merely
    # weighted — see the module docstring for why. Still gated on their own
    # solo trip actually being feasible (see _solo_feasible).
    preferred_drivers = [p for p in driver_candidates if p.prefers_to_drive]
    for p in preferred_drivers:
        if not _solo_feasible(router, p.trip):
            unmatched.append(p.owner)
            continue
        manifests[p.owner] = []
        current_detour[p.owner] = 0.0
        driver_of[p.owner] = p.owner

    # Step 2: everyone else, most-constrained-first. "Constrained" = fewest
    # OTHER driver-candidates (excluding themselves) could feasibly seat them
    # alone — the same idea `_feasible_candidate_count` already expresses,
    # reused verbatim against this leg's candidate pool instead of the whole
    # matcher's driver list.
    remaining = [p for p in participants if p.owner not in driver_of]

    def constraint_count(p: LegParticipant) -> int:
        other_driver_trips = [d.trip for d in driver_candidates if d.owner != p.owner]
        return _feasible_candidate_count(router, p.trip, other_driver_trips, mode)

    order = sorted(
        remaining,
        key=lambda p: (constraint_count(p), -p.trip.seats, p.owner),
    )

    for p in order:
        if p.owner in driver_of:
            # Already resolved as a driver — a rider placed into their manifest
            # by an EARLIER iteration below (inserting the first rider into an
            # unopened candidate's car is what activates them as a driver).
            continue

        # Best insertion found so far, purely a candidate — nothing is written
        # to `manifests`/`driver_of` until we've searched every option and
        # committed to the actual winner below.
        best: tuple[float, str, int] | None = None  # (added_detour, driver_owner, position)
        for d in driver_candidates:
            if d.owner == p.owner:
                continue  # can't ride in a car you haven't even decided to open
            manifest = manifests.get(d.owner, [])
            seats_remaining = d.trip.seats - sum(r.seats for r in manifest)
            if not cheap(p.trip, d.trip, seats_remaining):
                continue
            if not _can_share(p.trip, manifest):
                continue
            for pos in range(len(manifest) + 1):
                trial = manifest[:pos] + [p.trip] + manifest[pos:]
                sched = feas(router, d.trip, trial)
                if sched is None:
                    continue
                added = sched.detour_minutes - current_detour.get(d.owner, 0.0)
                key = (added, d.owner, pos)
                if best is None or key < best:
                    best = key

        if best is not None:
            _added, d_owner, pos = best
            manifest = manifests.get(d_owner, [])
            trial = manifest[:pos] + [p.trip] + manifest[pos:]
            sched = feas(router, by_owner[d_owner].trip, trial)
            assert sched is not None  # `best` was only ever set from a feasible trial
            manifests[d_owner] = trial
            current_detour[d_owner] = sched.detour_minutes
            driver_of[p.owner] = d_owner
        elif p.can_drive and _solo_feasible(router, p.trip):
            manifests[p.owner] = []
            current_detour[p.owner] = 0.0
            driver_of[p.owner] = p.owner
        else:
            unmatched.append(p.owner)

    cars = [
        LegCar(driver_owner=d_owner, carpool=_build_carpool(router, by_owner[d_owner].trip, riders, mode))
        for d_owner, riders in manifests.items()
    ]
    cars.sort(key=lambda c: c.driver_owner)  # deterministic output order
    return LegAssignment(cars=cars, unmatched_owners=unmatched)
