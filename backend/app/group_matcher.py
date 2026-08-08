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
  2. A manual PIN ("put me in this specific driver's car") is honored next,
     before any auto-assignment — a cheaper seat elsewhere must never steal a
     family from the car they explicitly chose. An infeasible pin silently
     falls through to the normal pass (the caller can compare the pin against
     the result to tell the family it couldn't be honored).
  3. Everyone else is processed MOST-CONSTRAINED-FIRST (fewest other cars
     could feasibly seat them alone) — this is "start with the most
     restrictive schedule." Each is tried as a rider (cheapest insertion) in
     every remaining candidate driver's car, INCLUDING drivers who haven't
     "activated" yet (their car is still empty) — inserting the first rider
     into an unopened car is what makes that candidate an actual driver.
  4. FAIRNESS (load balancing): each participant carries `recent_drives` —
     how many legs they've actually driven lately (the caller reads the
     drive_history ledger). It biases WHO ENDS UP DRIVING two ways:
       a. ties in the constraint ordering break toward processing frequent
          drivers EARLIER — being processed early means being seated as a
          RIDER, leaving the wheel to someone who hasn't pulled a shift;
       b. OPENING a candidate's still-empty car pays a synthetic detour
          penalty of FAIRNESS_MIN_PER_DRIVE minutes per recent drive, so
          when several people could reasonably drive, the one who's driven
          least looks cheapest. Riding in an ALREADY-open car is never
          penalized — fairness decides who drives, not who shares.
  5. If nobody's car fits them and they can drive, they drive themselves
     (a valid, if empty, car — they're going, alone, and should know that).
     If they can't drive either, they're unmatched — a real, valid outcome,
     not an error (same stance as `MatchResult.unmatched`).

Multi-car scaling and RETURN-TIME CLUSTERING both fall out of the existing
interval math rather than new machinery: the caller gives each family's
return Trip its OWN boarding window ([their pickup time, + the event's
cluster_wait_min]), and `feasible_dropoff_schedule` already intersects every
member's boarding window — so two families 15 minutes apart can share a car
(one waits a little) while a 3:00 kid and a 9:00 kid can never end up
together, and the greedy loop opens as many cars as the windows/geography
genuinely require.
"""

from __future__ import annotations

from dataclasses import dataclass, field

from typing import Literal

from app.matcher import (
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


# Synthetic detour minutes each recent drive adds to the cost of OPENING this
# person's car — the fairness thumb on the scale. Big enough to beat small
# geographic differences between otherwise-equal candidates, small enough
# that someone genuinely far off-route doesn't get the wheel just because
# they haven't driven lately.
FAIRNESS_MIN_PER_DRIVE = 6.0


@dataclass
class LegParticipant:
    """One person's synthetic `Trip` for ONE leg (outbound or return) of a
    group event, plus what they told us about driving. `trip.origin`/
    `trip.destination` are already swapped for a return leg by the caller —
    this module doesn't know or care which leg it's solving.

    `recent_drives` (fairness) and `pinned_driver` (a manual "put me in this
    car") are read straight by `assign_roles` — see the module policy."""

    owner: str
    trip: Trip
    can_drive: bool
    prefers_to_drive: bool
    recent_drives: int = 0
    pinned_driver: str | None = None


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
    # OUTBOUND (pickup): leave as LATE as feasible — arriving right at the
    # deadline means nobody sits around at the destination before the door
    # opens. RETURN (dropoff): everyone boards the moment the event lets out
    # (ret_leave_at), so the departure is that boarding time (the EARLIEST
    # feasible one), not "as late as possible" — otherwise the itinerary showed
    # a later departure than the event's own lets-out time.
    departure = sched.earliest_departure if mode == "dropoff" else sched.latest_departure
    arrival = sched.arrival_if_earliest if mode == "dropoff" else sched.arrival_if_latest
    return Carpool(
        driver=driver_trip,
        riders=riders,
        leg_mode=mode,
        total_detour_minutes=sched.detour_minutes,
        estimated_arrival=arrival,
        timeline=timeline_fn(router, driver_trip, riders, departure),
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

    def _best_insertion(
        p: LegParticipant, candidates: list[LegParticipant]
    ) -> tuple[float, str, int] | None:
        """Cheapest feasible (cost, driver_owner, position) seating `p` among
        `candidates` — purely a search, nothing is committed. Cost = added
        detour, plus the fairness penalty when the seat would OPEN a car."""
        best: tuple[float, str, int] | None = None
        for d in candidates:
            if d.owner == p.owner:
                continue  # can't ride in a car you haven't even decided to open
            if driver_of.get(d.owner, d.owner) != d.owner:
                # This candidate already took a SEAT in someone else's car — their
                # own car can never open now. Without this, two mutual can-drivers
                # each got inserted into the other's car, putting BOTH people in
                # TWO cars of the same generation (real corruption seen in dev).
                continue
            manifest = manifests.get(d.owner, [])
            # The driver's OFFERED seats, spent by each rider's PARTY SIZE.
            seats_remaining = d.trip.seats - sum(r.party_size for r in manifest)
            if not cheap(p.trip, d.trip, seats_remaining):
                continue
            if not _can_share(p.trip, manifest):
                continue
            # Fairness: making someone a NEW driver costs extra for every leg
            # they've driven recently. Adding to an already-open car doesn't —
            # that driver's shift is already happening either way.
            opening_penalty = (
                0.0 if d.owner in manifests else FAIRNESS_MIN_PER_DRIVE * d.recent_drives
            )
            for pos in range(len(manifest) + 1):
                trial = manifest[:pos] + [p.trip] + manifest[pos:]
                sched = feas(router, d.trip, trial)
                if sched is None:
                    continue
                added = sched.detour_minutes - current_detour.get(d.owner, 0.0)
                key = (added + opening_penalty, d.owner, pos)
                if best is None or key < best:
                    best = key
        return best

    def _commit_insertion(p: LegParticipant, best: tuple[float, str, int]) -> None:
        _cost, d_owner, pos = best
        manifest = manifests.get(d_owner, [])
        trial = manifest[:pos] + [p.trip] + manifest[pos:]
        sched = feas(router, by_owner[d_owner].trip, trial)
        assert sched is not None  # `best` was only ever set from a feasible trial
        manifests[d_owner] = trial
        current_detour[d_owner] = sched.detour_minutes
        driver_of[p.owner] = d_owner
        # Seating the first rider is what ACTIVATES this candidate as a
        # driver — record that so the loops' "already resolved" guards
        # actually fire for them (without it an activated driver could ALSO
        # be seated as a rider in yet another car later).
        driver_of.setdefault(d_owner, d_owner)

    # Step 2: manual pins — "put me in this specific car" — are seated before
    # any auto-assignment so a cheaper seat elsewhere can't steal a family
    # from the car they explicitly chose. A pin that can't work (target can't
    # drive this leg, already riding elsewhere, no feasible schedule) simply
    # falls through to the normal pass below.
    remaining = [p for p in participants if p.owner not in driver_of]

    def constraint_count(p: LegParticipant) -> int:
        other_driver_trips = [d.trip for d in driver_candidates if d.owner != p.owner]
        return _feasible_candidate_count(router, p.trip, other_driver_trips, mode)

    # Most-constrained-first; ties break toward processing FREQUENT drivers
    # earlier (they get seated as riders, leaving the wheel to whoever's
    # driven least — see the fairness policy), then bigger cars, then owner
    # for determinism.
    order = sorted(
        remaining,
        key=lambda p: (constraint_count(p), -p.recent_drives, -p.trip.seats, p.owner),
    )

    for p in order:
        if p.owner in driver_of or not p.pinned_driver or p.pinned_driver == p.owner:
            continue
        target = by_owner.get(p.pinned_driver)
        if target is None or not target.can_drive:
            continue  # the chosen driver isn't on this leg / can't drive it
        best = _best_insertion(p, [target])
        if best is not None:
            _commit_insertion(p, best)

    # Step 3: everyone else, most-constrained-first. "Constrained" = fewest
    # OTHER driver-candidates (excluding themselves) could feasibly seat them
    # alone — the same idea `_feasible_candidate_count` already expresses,
    # reused verbatim against this leg's candidate pool instead of the whole
    # matcher's driver list.
    for p in order:
        if p.owner in driver_of:
            # Already resolved — a driver activated by an earlier insertion,
            # or a pinned rider seated in the pin pass above.
            continue

        best = _best_insertion(p, driver_candidates)
        if best is not None:
            _commit_insertion(p, best)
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
