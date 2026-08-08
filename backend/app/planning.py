"""
The planning layer: how a group event's live participant rows become solved,
persisted, and viewable car plans.

Split out of main.py (which had grown past 2,900 lines). This module owns:
  - the routing/geometry provider setup (env-driven) + the geometry cache,
  - building each leg's synthetic Trips from participant rows (including the
    per-family return boarding windows that drive clustering),
  - the solve -> persist -> freeze -> auto-solve orchestration (with the
    fairness ledger and manual car pins fed into every solve), and
  - the two view paths that rebuild persisted plans against live data.

main.py keeps the HTTP surface (endpoints, request/response validation) and
imports everything here by name. Nothing in this module knows about FastAPI.
"""

from __future__ import annotations

import json
import logging
import os
from datetime import datetime, timedelta

from pydantic import BaseModel

from app import db
from app.group_matcher import LegParticipant, assign_roles
from app.matcher import (
    build_dropoff_timeline,
    build_timeline,
    feasible_dropoff_schedule,
    feasible_schedule,
)
from app.models import Carpool, Location, Role, TimeWindow, Trip
from app.routing import HaversineRouter, OsrmError, OsrmRouter, RoutingProvider

_log = logging.getLogger("carpool.routing")


def _build_router() -> RoutingProvider:
    """Pick the routing backend from the environment (no code edit to swap).

        ROUTING_PROVIDER=haversine   (default) — offline straight-line math.
        ROUTING_PROVIDER=osrm                  — real roads via OSRM.
        OSRM_BASE_URL=...            — point OSRM at your own server.

    This is the single seam between "dev, offline" and "real road routing": the
    matcher and endpoints below never learn which one they got.
    """
    choice = os.getenv("ROUTING_PROVIDER", "haversine").lower()
    if choice == "osrm":
        base = os.getenv("OSRM_BASE_URL")
        return OsrmRouter(base_url=base) if base else OsrmRouter()
    return HaversineRouter()


def _build_geometry_provider() -> RoutingProvider | None:
    """Provider used ONLY to draw real road lines for matched carpools.

        ROUTE_GEOMETRY=osrm  (default) — fetch the road path from OSRM.
        ROUTE_GEOMETRY=none            — skip it; clients draw straight lines.

    Kept separate from the matching router on purpose: matching can stay on fast
    offline Haversine while the map still shows true roads, via a few OSRM calls
    on the final result. If OSRM is unreachable, we fall back to no geometry.
    """
    if os.getenv("ROUTE_GEOMETRY", "osrm").lower() == "none":
        return None
    base = os.getenv("OSRM_BASE_URL")
    return OsrmRouter(base_url=base) if base else OsrmRouter()


_router: RoutingProvider = _build_router()
_geometry: RoutingProvider | None = _build_geometry_provider()

# route_geometry is fetched fresh every time a leg's assignment is VIEWED
# (not just solved) so ETAs stay live — but the stop list for a given
# generation is usually unchanged poll to poll, and OSRM is a real network
# call. Without caching, every 8s poll of the main map / event screen paid
# that latency again for an identical route, which is what made group
# events feel like they took ~10s to "populate." Keyed on the rounded
# coordinate sequence (order matters), not on any generation id, so it
# still hits even across different assignment rows that happen to share a
# route. Unbounded but tiny in practice (one entry per distinct route ever
# viewed this process's lifetime).
_geometry_cache: dict[tuple[tuple[float, float], ...], list[tuple[float, float]] | None] = {}


def _add_geometry(carpool: Carpool) -> None:
    """Attach the real road path to a carpool for display (best-effort).

    No-op when geometry is disabled; falls back to None (straight lines) if OSRM
    is unreachable.
    """
    if _geometry is None:
        return
    if carpool.leg_mode == "dropoff":
        # Return leg: shared boarding point -> each rider's own home -> driver's home.
        stops = [
            carpool.driver.origin,
            *(r.destination for r in carpool.riders),
            carpool.driver.destination,
        ]
    else:
        stops = [
            carpool.driver.origin,
            *(r.origin for r in carpool.riders),
            carpool.driver.destination,
        ]
    key = tuple((round(p.lat, 6), round(p.lng, 6)) for p in stops)
    if key in _geometry_cache:
        carpool.route_geometry = _geometry_cache[key]
        return
    try:
        carpool.route_geometry = _geometry.route_geometry(stops)
    except OsrmError as e:
        _log.warning("OSRM route_geometry failed, drawing a straight line instead: %s", e)
        carpool.route_geometry = None
    _geometry_cache[key] = carpool.route_geometry

# --- Propose-then-confirm: role-as-output solver ----------------------------
# See app/group_matcher.py for the actual "who drives" algorithm — this layer
# turns a group event's live participant rows into the synthetic Trips it
# needs, persists whatever it decides as a new "generation" (see
# db.create_assignment_generation), and lets each affected person accept or
# decline their own row. Nobody's role is ever chosen up front by a person;
# it's always this solver's output.

# Fallback return-boarding slack for an event row that somehow predates the
# cluster_wait_min column — the real knob is per-event now (see
# `_cluster_wait_min`): how long a family's kid can wait at the event for a
# shared car whose other families leave a bit later.
RET_PICKUP_TOLERANCE_MIN = 15

# Fairness looks back this many days in the drive_history ledger.
FAIRNESS_WINDOW_DAYS = 30


def _cluster_wait_min(ge_row) -> int:
    """The event's return-clustering window: two families may share a return
    car only if their boarding times are within this many minutes (the
    earlier family waits). Falls back for pre-migration rows."""
    if "cluster_wait_min" in ge_row.keys() and ge_row["cluster_wait_min"] is not None:
        return ge_row["cluster_wait_min"]
    return RET_PICKUP_TOLERANCE_MIN


def _ret_time_overrides(group_event_id: str, occ_date: str | None) -> dict[str, str]:
    """owner -> per-DATE return boarding time for the occurrence being solved
    (the weekly prompt's 'Tuesday pickup is 6:00' answers). Empty for the
    series default — same stance as `_availability_map`."""
    if occ_date is None:
        return {}
    return {
        row["owner"]: row["ret_leave_at"]
        for row in db.availability_for_date(group_event_id, occ_date)
        if "ret_leave_at" in row.keys() and row["ret_leave_at"]
    }


def _out_time_overrides(group_event_id: str, occ_date: str | None) -> dict[str, str]:
    """owner -> per-DATE outbound earliest-leave for the occurrence being
    solved (the weekly prompt's 'Wednesday we can't leave before 7:40'
    answers) — the outbound mirror of `_ret_time_overrides`."""
    if occ_date is None:
        return {}
    return {
        row["owner"]: row["out_earliest_leave"]
        for row in db.availability_for_date(group_event_id, occ_date)
        if "out_earliest_leave" in row.keys() and row["out_earliest_leave"]
    }


def _effective_ret_leave(ge_row, row, ret_overrides: dict[str, str] | None = None) -> datetime:
    """When THIS family boards the return car: their per-date override (the
    weekly prompt) > their own standing pickup time > the event's default
    lets-out time. Return times vary per family now — this is the single
    place the precedence lives.

    Only the TIME-of-day is taken; it's re-anchored onto the event's own
    anchor date. The solver's interval math runs entirely in that anchor
    timeframe (same convention as every other event time), while a per-date
    override arrives anchored on its real occurrence date — mixing the two
    raw datetimes would make windows on different days that can never
    intersect (the recurring-date-normalization bug class, again)."""
    iso = (ret_overrides or {}).get(row["owner"])
    if not iso and "ret_leave_at" in row.keys():
        iso = row["ret_leave_at"]
    iso = iso or ge_row["ret_leave_at"]
    anchor = (ge_row["ret_leave_at"] or ge_row["out_arrive_by"])[:10]
    return datetime.fromisoformat(f"{anchor}T{iso[11:19]}")


def _decorate_solver_inputs(
    ge_row, leg: str, occ_date: str | None, participants: list[LegParticipant]
) -> None:
    """Attach what the greedy solver's fairness + manual-choice policies read:
    each family's recent drive count (the drive_history ledger, cross-event)
    and any car pin they've set for this leg/date."""
    since = (datetime.now().date() - timedelta(days=FAIRNESS_WINDOW_DAYS)).isoformat()
    counts = db.drive_counts([p.owner for p in participants], since)
    pins = db.pins_for_leg(ge_row["id"], leg, occ_date)
    for p in participants:
        p.recent_drives = counts.get(p.owner, 0)
        target = pins.get(p.owner)
        if target and target != p.owner:
            p.pinned_driver = target


def _record_drive_history(group_event_id: str, leg: str, occ_date: str) -> None:
    """Write the fairness ledger for one PAST occurrence from its dated
    generation — who actually drove, carrying how many rider families.
    Idempotent (record_drive is INSERT OR IGNORE), so the freeze path can
    call it every pass."""
    gen = db.latest_generation(group_event_id, leg, occ_date)
    if gen == 0:
        return  # genuinely no plan ran that day — nothing to credit
    for car in _generation_cars(group_event_id, leg, occ_date, gen):
        riders = sum(1 for m in car["members"] if m["seat_role"] == "rider")
        db.record_drive(group_event_id, leg, occ_date, car["driver_owner"], riders)


def _excepted_owners(group_event_id: str, occ_date: str | None, leg: str) -> frozenset[str]:
    """Who's dropped out ENTIRELY for this one date (not just as a driver
    candidate) — a 'both'-leg exception applies to either leg's solve.
    Empty when `occ_date` is None: the series-wide default proposal isn't
    tied to any real calendar date, so per-date drop-outs don't apply to it."""
    if occ_date is None:
        return frozenset()
    return frozenset(
        row["owner"] for row in db.exceptions_for_date(group_event_id, occ_date)
        if row["leg"] in (leg, "both")
    )


def _availability_map(group_event_id: str, occ_date: str | None, leg: str) -> dict[str, str]:
    """owner -> per-date drive answer for the occurrence being solved, for
    THIS leg specifically — "can you drive there?" and "can you drive
    back?" are answered independently (see occurrence_availability's
    `state`/`state_ret` columns). Empty when `occ_date` is None — the
    series-wide default proposal isn't tied to any real date, so per-date
    answers don't apply (same stance as `_excepted_owners`)."""
    if occ_date is None:
        return {}
    col = "state" if leg == "outbound" else "state_ret"
    return {
        row["owner"]: row[col] for row in db.availability_for_date(group_event_id, occ_date)
        if row[col] is not None
    }


def _leg_participants(
    ge_row, leg: str, exclude_as_driver: frozenset[str] = frozenset(), exclude_entirely: frozenset[str] = frozenset(),
    availability: dict[str, str] | None = None, ret_overrides: dict[str, str] | None = None,
    out_overrides: dict[str, str] | None = None,
) -> tuple[list[LegParticipant], dict[str, str]]:
    """Build this leg's synthetic Trips from the event's live participant
    rows. Returns (participants, trip_id -> owner) — the id map is needed
    because `Trip.id` is the participant row's own id (a stable per-person
    per-event key), not their account owner id, and the solver's output
    (`LegCar.carpool.riders`) only carries Trips.

    `availability` maps owner -> per-date answer ('yes'|'no'|'unsure') for
    the occurrence being solved. It overrides the leg's static can-drive
    flag: 'no'/'unsure' means don't count on them driving that day (unsure
    IS a no for planning purposes — the day-before prompt exists to firm it
    up); 'yes' promotes even a statically-can't-drive family for that date.

    `ret_overrides` maps owner -> per-date return boarding time (see
    `_ret_time_overrides`) — the weekly prompt's per-day answers.

    People enter SINGLE times; the interval windows the solver needs are
    derived here:
      outbound: pickup = [my earliest leave, arrive-by],
                arrival = [my earliest leave, arrive-by]
                (arrival.earliest only needs to satisfy the model validators;
                early arrival never binds anyway — Assumption 2);
      return:   pickup = [MY boarding time, + the event's cluster_wait_min]
                — each family's own time (see `_effective_ret_leave`), NOT
                one shared lets-out moment. Two families share a return car
                only when these windows intersect (the earlier one waits up
                to cluster_wait_min) — this is what clusters a 6:00 and a
                6:15 pickup together while a 9:00 pickup gets its own car;
                arrival = [my boarding time, my be-home-by],
                destination = my return drop-off if set, else my origin.
    """
    dest = Location(lat=ge_row["dest_lat"], lng=ge_row["dest_lng"], label=ge_row["dest_label"] or "")
    out: list[LegParticipant] = []
    id_to_owner: dict[str, str] = {}
    rows = db.list_participants(ge_row["id"], status="joined")
    names = db.get_usernames([r["owner"] for r in rows])  # one query, not one per family
    for row in rows:
        if row["owner"] in exclude_entirely:
            continue  # dropped out of this specific date — not a candidate at all, driver or rider
        origin = Location(lat=row["origin_lat"], lng=row["origin_lng"], label=row["origin_label"] or "")
        family = names.get(row["owner"]) or row["owner"]
        if leg == "outbound":
            if not row["join_outbound"]:
                continue
            arrive_by = ge_row["out_arrive_by"]
            # Per-DATE override first (the weekly prompt's "Wednesday we can't
            # leave before 7:40") — time-of-day only, re-anchored onto the
            # event's own anchor date (same convention as _effective_ret_leave;
            # mixing real-date and anchor-date datetimes would make windows
            # that can never intersect). Then their standing time; else wide
            # open on the early side rather than a hard requirement.
            out_iso = (out_overrides or {}).get(row["owner"])
            if out_iso:
                earliest_leave = f"{arrive_by[:10]}T{out_iso[11:19]}"
            else:
                earliest_leave = row["out_earliest_leave"] or (
                    datetime.fromisoformat(arrive_by) - timedelta(hours=6)
                ).isoformat()
            trip = Trip(
                id=row["id"], family=family, role=Role.RIDER, origin=origin, destination=dest,
                pickup=TimeWindow(earliest=earliest_leave, latest=arrive_by),
                arrival=TimeWindow(earliest=earliest_leave, latest=arrive_by),
                seats=row["seats"], party_size=(row["party_size"] or 1), share_ok=bool(row["share_ok"]),
            )
            leg_can = bool(row["can_drive_out"])
            leg_prefers = bool(row["prefers_drive_out"])
        else:
            if not row["join_return"]:
                continue
            home = origin
            if row["ret_dest_lat"] is not None and row["ret_dest_lng"] is not None:
                home = Location(
                    lat=row["ret_dest_lat"], lng=row["ret_dest_lng"], label=row["ret_dest_label"] or ""
                )
            leave_at = _effective_ret_leave(ge_row, row, ret_overrides)
            # No preference given — wide open on the late side (well after
            # any realistic arrival home) rather than a hard requirement.
            home_by = row["ret_home_by"] or (leave_at + timedelta(hours=6)).isoformat()
            if datetime.fromisoformat(home_by) <= leave_at:
                # A contradictory pair (e.g. a per-date pickup override later
                # than their standing be-home-by) must not build a backwards
                # TimeWindow and 500 the solve — treat the deadline as
                # unconstrained; the pickup time is the fresher intent.
                home_by = (leave_at + timedelta(hours=6)).isoformat()
            trip = Trip(
                id=row["id"], family=family, role=Role.RIDER, origin=dest, destination=home,
                pickup=TimeWindow(
                    earliest=leave_at,
                    latest=leave_at + timedelta(minutes=_cluster_wait_min(ge_row)),
                ),
                arrival=TimeWindow(earliest=leave_at, latest=home_by),
                seats=row["seats"], party_size=(row["party_size"] or 1), share_ok=bool(row["share_ok"]),
            )
            leg_can = bool(row["can_drive_ret"])
            leg_prefers = bool(row["prefers_drive_ret"])
        id_to_owner[trip.id] = row["owner"]
        state = (availability or {}).get(row["owner"])
        if state == "yes":
            can_drive = True
        elif state in ("no", "unsure"):
            can_drive = False
        else:
            can_drive = leg_can
        out.append(LegParticipant(
            owner=row["owner"], trip=trip,
            can_drive=can_drive and row["owner"] not in exclude_as_driver,
            prefers_to_drive=can_drive and leg_prefers and row["owner"] not in exclude_as_driver,
        ))
    return out, id_to_owner

class ProposedMemberOut(BaseModel):
    owner: str
    username: str | None = None
    seat_role: str    # 'driver' | 'rider' — the solver's OUTPUT
    pickup_order: int | None = None
    response: str     # 'pending' | 'accepted' | 'declined'


class ProposedCarOut(BaseModel):
    id: str  # the assignment id — respond to it via POST /assignments/{id}/respond
    driver_owner: str
    # This CAR's own planned departure. Return legs no longer share one
    # boarding moment — each cluster's car leaves when its families' kids get
    # out. None until the multi-car solver populates it (or on outbound rows,
    # where the timeline's depart stop already carries it).
    depart_at: datetime | None = None
    members: list[ProposedMemberOut]
    # None only when re-viewing (GET .../assignments) a stale proposal whose
    # manifest is no longer feasible given someone's CURRENT data — a fresh
    # POST .../propose always returns a real Carpool here.
    carpool: Carpool | None = None


class ProposedLegOut(BaseModel):
    generation: int
    cars: list[ProposedCarOut] = []
    unmatched_owners: list[str] = []  # joined this leg, but nobody could carry them and they can't drive


def _persisted_leg_structure(group_event_id: str, leg: str, occ_date: str | None):
    """The latest persisted generation's shape, as a comparable value:
    who drives, who sits where, in what order. None when never solved."""
    generation = db.latest_generation(group_event_id, leg, occ_date)
    if generation == 0:
        return None
    struct = []
    for a_row in db.get_assignments(group_event_id, leg, occ_date, generation):
        members = tuple(sorted(
            (m["owner"], m["seat_role"], m["pickup_order"] if m["pickup_order"] is not None else -1)
            for m in db.assignment_members(a_row["id"])
        ))
        struct.append((a_row["driver_owner"], members))
    return tuple(sorted(struct))


def _cars_structure(cars_for_db) -> tuple:
    return tuple(sorted(
        (
            car["driver_owner"],
            tuple(sorted(
                (m["owner"], m["seat_role"], m["pickup_order"] if m["pickup_order"] is not None else -1)
                for m in car["members"]
            )),
        )
        for car in cars_for_db
    ))


def _solve_and_persist_leg(
    ge_row, leg: str, occ_date: str | None, exclude_as_driver: frozenset[str] = frozenset()
) -> ProposedLegOut | None:
    """None means nobody's even joined this leg (once occurrence exceptions
    for `occ_date`, if any, are excluded) — nothing to propose."""
    exclude_entirely = _excepted_owners(ge_row["id"], occ_date, leg)
    availability = _availability_map(ge_row["id"], occ_date, leg)
    participants, id_to_owner = _leg_participants(
        ge_row, leg, exclude_as_driver, exclude_entirely, availability,
        _ret_time_overrides(ge_row["id"], occ_date),
        _out_time_overrides(ge_row["id"], occ_date),
    )
    if not participants:
        # Everyone's off this leg/date now — the persisted plan must empty
        # too, or the previous generation would keep rendering as current.
        db.clear_assignments(ge_row["id"], leg, occ_date)
        return None
    # Return legs are the dropoff model: everyone boards at the event when
    # THEIR kid gets out (per-family times), each family is dropped at their
    # OWN home; the solver clusters compatible times into shared cars.
    mode = "dropoff" if leg == "return" else "pickup"
    _decorate_solver_inputs(ge_row, leg, occ_date, participants)
    result = assign_roles(_router, participants, mode)
    # Real road geometry for the map (green route, not a straight line) —
    # `_add_geometry` was previously defined but never actually invoked here,
    # so every carpool's `route_geometry` stayed None and the map always fell
    # back to straight segments between stops.
    for car in result.cars:
        if car.carpool is not None:
            _add_geometry(car.carpool)
    cars_for_db = [
        {
            "driver_owner": car.driver_owner,
            # Each CAR's own planned departure — return clusters leave at
            # different times, so this lives on the car, not the event.
            "depart_at": (
                car.carpool.timeline[0].time.isoformat() if car.carpool.timeline else None
            ),
            "members": [{"owner": car.driver_owner, "seat_role": "driver", "pickup_order": None}] + [
                {"owner": id_to_owner[r.id], "seat_role": "rider", "pickup_order": idx}
                for idx, r in enumerate(car.carpool.riders)
            ],
        }
        for car in result.cars
    ]
    if not cars_for_db:
        # Nobody can drive: an "empty generation" would write ZERO rows, so
        # `latest_generation` couldn't see it and every view would keep
        # showing the previous plan — a ghost route with a driver who backed
        # out. Clear the rows instead: no plan means no rows, honestly.
        db.clear_assignments(ge_row["id"], leg, occ_date)
        return ProposedLegOut(generation=0, cars=[], unmatched_owners=result.unmatched_owners)
    # Churn guard: with assignment now re-run automatically on every edit,
    # persisting a fresh generation each time would wipe everyone's
    # accept/decline responses even when NOTHING about the plan changed.
    # If the solved shape is identical to what's already persisted, keep the
    # existing generation (and everyone's answers) and just view it.
    if _cars_structure(cars_for_db) == _persisted_leg_structure(ge_row["id"], leg, occ_date):
        existing = _leg_out_from_latest_generation(ge_row, leg, occ_date)
        if existing is not None:
            existing.unmatched_owners = result.unmatched_owners
            return existing
    generation = db.create_assignment_generation(ge_row["id"], leg, occ_date, cars_for_db)
    assignment_rows = db.get_assignments(ge_row["id"], leg, occ_date, generation)
    member_names = db.get_usernames([m["owner"] for c in cars_for_db for m in c["members"]])
    cars_out = []
    for a_row, car in zip(assignment_rows, result.cars):
        member_rows = db.assignment_members(a_row["id"])
        cars_out.append(ProposedCarOut(
            id=a_row["id"], driver_owner=car.driver_owner, carpool=car.carpool,
            depart_at=(car.carpool.timeline[0].time if car.carpool.timeline else None),
            members=[
                ProposedMemberOut(
                    owner=m["owner"], username=member_names.get(m["owner"]),
                    seat_role=m["seat_role"], pickup_order=m["pickup_order"], response=m["response"],
                )
                for m in member_rows
            ],
        ))
    return ProposedLegOut(generation=generation, cars=cars_out, unmatched_owners=result.unmatched_owners)

class ProposeGroupEventResponse(BaseModel):
    outbound: ProposedLegOut | None = None
    return_leg: ProposedLegOut | None = None


def _generation_cars(group_event_id: str, leg: str, occ_date: str | None, generation: int) -> list[dict]:
    """A generation's cars in the DB-write shape (for snapshotting/copying)."""
    cars = []
    for a in db.get_assignments(group_event_id, leg, occ_date, generation):
        cars.append({
            "driver_owner": a["driver_owner"],
            "members": [
                {"owner": m["owner"], "seat_role": m["seat_role"], "pickup_order": m["pickup_order"]}
                for m in db.assignment_members(a["id"])
            ],
        })
    return cars


def _leg_passed(ge_row, leg: str, occ_date: str) -> bool:
    """Has this leg's own moment on `occ_date` already gone by? Outbound is
    over at arrive-by; return is over once the event lets out."""
    time_part = (
        ge_row["out_arrive_by"] if leg == "outbound"
        else (ge_row["ret_leave_at"] or ge_row["out_arrive_by"])
    )[11:19]
    return datetime.fromisoformat(f"{occ_date}T{time_part}") < datetime.now()


def _freeze_past_occurrences(ge_row) -> None:
    """Snapshot the CURRENT (pre-change) series-default plan into a
    date-specific generation for each recent PAST occurrence that doesn't have
    one yet — so a going-forward change (a new default driver, an edit) can't
    retroactively rewrite what already happened. Bounded to the last 30 days;
    idempotent (only fills dates with no generation). Call this at the START of
    `_auto_solve`, before anything is re-solved, so the persisted default is
    still the old plan."""
    days = json.loads(ge_row["days"])
    today = datetime.now().date()
    one_time_date = ge_row["out_arrive_by"][:10]
    # A series has no occurrences before the event existed — without this
    # bound, every brand-new recurring event immediately got ~30 days of
    # phantom "past occurrence" generations snapshotted at creation.
    created = datetime.fromisoformat(ge_row["created_at"]).date()
    for leg in (["outbound", "return"] if ge_row["two_way"] else ["outbound"]):
        gen = db.latest_generation(ge_row["id"], leg, None)
        if gen == 0:
            continue
        default_cars = _generation_cars(ge_row["id"], leg, None, gen)
        # delta 0 = TODAY: a leg whose own time already passed is history too —
        # without this, an afternoon edit re-solved (rewrote) the morning ride.
        for delta in range(0, 31):
            d = today - timedelta(days=delta)
            if d < created:
                break  # deltas only grow — nothing older can be an occurrence
            if days:
                if ((d.weekday() + 1) % 7) not in days:  # Python Mon=0 -> app Sun=0
                    continue
            elif d.isoformat() != one_time_date:
                continue
            iso = d.isoformat()
            if delta == 0:
                if not _leg_passed(ge_row, leg, iso):
                    continue  # today's leg is still ahead — live, not history
                if _availability_map(ge_row["id"], iso, leg) or _excepted_owners(ge_row["id"], iso, leg):
                    # The date has its own answers — the default was never its
                    # plan. Whatever dated generation it does have is history
                    # now though: credit its drivers in the fairness ledger.
                    _record_drive_history(ge_row["id"], leg, iso)
                    continue
            if db.latest_generation(ge_row["id"], leg, iso) == 0:
                db.create_assignment_generation(ge_row["id"], leg, iso, default_cars)
            # This occurrence is settled history — write the fairness ledger
            # (idempotent) so "trips driven this month" reflects it.
            _record_drive_history(ge_row["id"], leg, iso)


def _auto_solve(ge_row) -> None:
    """Re-run assignment after ANY participant-shaped change (join, leave,
    edit, volunteer, invite-accept) — the app decides who drives, nobody
    pushes a button. Solves the series-wide default for each leg, then every
    FUTURE specific date that has its own answers (skips or availability).
    Past dates are frozen first (see `_freeze_past_occurrences`) and never
    re-solved, so "from now on" changes never rewrite history.

    Deliberately non-fatal: joining an event must never 5xx because the
    solver found nothing workable — "no feasible plan" persists as an empty
    proposal, and a genuine solver error just leaves the previous plan in
    place.
    """
    try:
        _freeze_past_occurrences(ge_row)
        _solve_and_persist_leg(ge_row, "outbound", None)
        if ge_row["two_way"]:
            _solve_and_persist_leg(ge_row, "return", None)
        today_iso = datetime.now().date().isoformat()
        dates = {r["occ_date"] for r in db.list_exceptions(ge_row["id"])}
        dates |= {r["occ_date"] for r in db.list_availability(ge_row["id"])}
        # ALSO every date that already has its own generation (from a propose /
        # per-date switch) — otherwise such a dated plan goes stale on a
        # membership change (e.g. an approved rider never appears on that date).
        dates |= set(db.occurrence_generation_dates(ge_row["id"]))
        for occ_date in sorted(d for d in dates if d):
            if occ_date < today_iso:
                continue  # a past occurrence is frozen — don't re-solve it
            # Same per-leg rule for TODAY: once a leg's own time has gone by,
            # it happened — later edits must not re-plan this morning's ride.
            if not _leg_passed(ge_row, "outbound", occ_date):
                _solve_and_persist_leg(ge_row, "outbound", occ_date)
            if ge_row["two_way"] and not _leg_passed(ge_row, "return", occ_date):
                _solve_and_persist_leg(ge_row, "return", occ_date)
    except Exception:  # noqa: BLE001 — see docstring
        pass

def _rebuild_carpool(driver_trip: Trip, rider_trips: list[Trip], mode: str) -> Carpool | None:
    """Rebuild one persisted car's route/timeline fresh from live participant
    Trips — the shared core of both view paths (`_leg_out_from_latest_
    generation` and `_viewer_leg_carpool`), which previously each restated
    the mode dispatch + departure choice. Same departure policy as
    group_matcher._build_carpool: pickup legs leave as late as feasible; a
    dropoff (return) car leaves the moment its own boarding window opens.
    None when the persisted manifest no longer computes with current data."""
    feas = feasible_dropoff_schedule if mode == "dropoff" else feasible_schedule
    timeline_fn = build_dropoff_timeline if mode == "dropoff" else build_timeline
    sched = feas(_router, driver_trip, rider_trips)
    if sched is None:
        return None
    departure = sched.earliest_departure if mode == "dropoff" else sched.latest_departure
    arrival = sched.arrival_if_earliest if mode == "dropoff" else sched.arrival_if_latest
    return Carpool(
        driver=driver_trip, riders=rider_trips, leg_mode=mode,
        total_detour_minutes=sched.detour_minutes, estimated_arrival=arrival,
        timeline=timeline_fn(_router, driver_trip, rider_trips, departure),
    )


def _legs_view(ge_row, occ_date: str | None) -> ProposeGroupEventResponse:
    """Both legs' current plans as one response — the shape every re-solve/
    view endpoint returns."""
    return ProposeGroupEventResponse(
        outbound=_leg_out_from_latest_generation(ge_row, "outbound", occ_date),
        return_leg=_leg_out_from_latest_generation(ge_row, "return", occ_date) if ge_row["two_way"] else None,
    )


def _waiting_leg_out(ge_row, leg: str, excepted: frozenset[str]) -> ProposedLegOut | None:
    """The view of a leg with NO persisted cars: everyone still joined to it
    is waiting for a driver (`unmatched_owners`). None when nobody's on the
    leg at all — then there's genuinely nothing to show."""
    waiting = [p.owner for p in _leg_participants(ge_row, leg, exclude_entirely=excepted)[0]]
    if not waiting:
        return None
    return ProposedLegOut(generation=0, cars=[], unmatched_owners=waiting)


def _leg_out_from_latest_generation(ge_row, leg: str, occ_date: str | None) -> ProposedLegOut | None:
    """View the CURRENT (latest) proposal for a leg without re-running the
    solver — rebuilds each car's route/timeline fresh from live participant
    data (so times/ETAs stay accurate even between propose calls), but keeps
    the already-decided driver/rider/order and everyone's accept/decline
    exactly as persisted. None if nobody's proposed this leg at all yet.

    A specific `occ_date` with no date-specific override of its own (nobody
    on THIS leg skipped THIS date) falls back to the series-wide default —
    without this, asking "what does the return leg look like on the 12th"
    when only the outbound leg has ever been touched for that date would
    wrongly come back empty instead of showing the still-applicable default.

    But a date that DOES have its own answers for this leg and still has no
    persisted cars means the dated solve genuinely found no driver (an empty
    generation writes zero rows, so latest_generation can't see it) — show
    THAT, never the inapplicable series default. Without this check, the only
    driver answering "not sure/no" for a date still showed up as that date's
    driver, and the day-before "can you drive?" prompt suppressed itself
    because a (phantom) driver looked set.
    """
    generation = db.latest_generation(ge_row["id"], leg, occ_date)
    if generation == 0 and occ_date is not None:
        excepted = _excepted_owners(ge_row["id"], occ_date, leg)
        if excepted or _availability_map(ge_row["id"], occ_date, leg):
            return _waiting_leg_out(ge_row, leg, excepted)
        occ_date = None
        generation = db.latest_generation(ge_row["id"], leg, occ_date)
    if generation == 0:
        # Never solved, or the plan was CLEARED (its last driver backed out and
        # nobody else can drive). People may still be joined and waiting — say
        # so, instead of rendering nothing.
        return _waiting_leg_out(ge_row, leg, frozenset())
    assignment_rows = db.get_assignments(ge_row["id"], leg, occ_date, generation)
    participants, _ = _leg_participants(
        ge_row, leg, ret_overrides=_ret_time_overrides(ge_row["id"], occ_date),
        out_overrides=_out_time_overrides(ge_row["id"], occ_date),
    )
    trip_by_owner = {p.owner: p.trip for p in participants}
    members_by_assignment = {a["id"]: db.assignment_members(a["id"]) for a in assignment_rows}
    member_names = db.get_usernames(
        [m["owner"] for ms in members_by_assignment.values() for m in ms]
    )
    cars_out = []
    # Defensive dedup: nobody may appear in two cars of the same leg (e.g. the
    # driver of one car also listed as a rider in another) — that's only ever
    # corruption, never a legitimate plan. The write-side fix (an IMMEDIATE
    # transaction in db.create_assignment_generation) prevents new occurrences,
    # but this keeps an already-corrupted generation from RENDERING someone
    # twice while a fresh solve replaces it. Whoever is claimed first (cars are
    # ordered by driver_owner) wins; a duplicate is dropped from the later car.
    claimed: set[str] = set()
    for a_row in assignment_rows:
        if a_row["driver_owner"] in claimed:
            continue  # this driver already appears in an earlier car — skip the dupe car
        claimed.add(a_row["driver_owner"])
        member_rows = [
            m for m in members_by_assignment[a_row["id"]]
            if m["seat_role"] == "driver" or m["owner"] not in claimed
        ]
        for m in member_rows:
            if m["seat_role"] == "rider":
                claimed.add(m["owner"])
        driver_trip = trip_by_owner.get(a_row["driver_owner"])
        rider_trips = [
            trip_by_owner[m["owner"]] for m in member_rows
            if m["seat_role"] == "rider" and m["owner"] in trip_by_owner
        ]
        carpool = None
        if driver_trip is not None:
            # A return leg's car must be rebuilt with the dropoff math (same
            # mode split as _solve_and_persist_leg) or this stale-view path
            # would silently render it as carpool=None.
            carpool = _rebuild_carpool(
                driver_trip, rider_trips, "dropoff" if leg == "return" else "pickup"
            )
            if carpool is not None:
                _add_geometry(carpool)
        # Drop members who are no longer valid for this leg (left the event,
        # or toggled off join_outbound/join_return since this generation was
        # persisted) from the roster too — `rider_trips` (the map/itinerary)
        # already excludes them; leaving them in `members` made the text
        # roster claim someone was still riding when the route/timeline no
        # longer stopped for them at all.
        live_members = [m for m in member_rows if m["owner"] in trip_by_owner]
        cars_out.append(ProposedCarOut(
            id=a_row["id"], driver_owner=a_row["driver_owner"], carpool=carpool,
            depart_at=(carpool.timeline[0].time if carpool and carpool.timeline else None),
            members=[
                ProposedMemberOut(
                    owner=m["owner"], username=member_names.get(m["owner"]),
                    seat_role=m["seat_role"], pickup_order=m["pickup_order"], response=m["response"],
                )
                for m in live_members
            ],
        ))
    # Anyone still ON this leg who didn't get a seat in any car is unmatched —
    # report them. This view used to hard-code [], so a family the plan
    # couldn't fit (e.g. a party of 3 with only 2 seats going) silently
    # vanished from the screen instead of showing as waiting for a ride.
    excepted_now = _excepted_owners(ge_row["id"], occ_date, leg) if occ_date else frozenset()
    seated = {m.owner for car in cars_out for m in car.members}
    unmatched = [
        p.owner for p in participants
        if p.owner not in seated and p.owner not in excepted_now
    ]
    return ProposedLegOut(generation=generation, cars=cars_out, unmatched_owners=unmatched)

def _viewer_leg_carpool(ge_row, owner: str, leg: str, occ_date: str | None) -> Carpool | None:
    """The carpool to draw for ONE viewer on ONE leg, from THEIR point of view.

    Getting-there (pickup), or a leg the viewer DRIVES, is the whole car. But a
    rider on a return (dropoff) leg only cares about their own trip home — the
    route/itinerary should read "event → my house," stopping at THEIR drop-off,
    not carrying on to everyone else's homes and the driver's. So for that case
    we return a trimmed carpool: real OSRM geometry through the actual stops up
    to and including the viewer's drop (so the line still follows real roads),
    but no rider pins and just two itinerary rows (depart, drop off me) — which
    also removes the duplicate "my pin + my home marker" the full shape drew at
    the viewer's house. None if the viewer isn't in a car on this leg."""
    generation = db.latest_generation(ge_row["id"], leg, occ_date)
    if generation == 0 and occ_date is not None:
        # Same stance as _leg_out_from_latest_generation: a date with its own
        # answers for this leg and no persisted cars means "no driver that
        # day" — the viewer has no car, not the series default's car.
        if _excepted_owners(ge_row["id"], occ_date, leg) or _availability_map(ge_row["id"], occ_date, leg):
            return None
        occ_date = None
        generation = db.latest_generation(ge_row["id"], leg, occ_date)
    if generation == 0:
        return None
    participants, _ = _leg_participants(
        ge_row, leg, ret_overrides=_ret_time_overrides(ge_row["id"], occ_date),
        out_overrides=_out_time_overrides(ge_row["id"], occ_date),
    )
    trip_by_owner = {p.owner: p.trip for p in participants}
    mode = "dropoff" if leg == "return" else "pickup"

    for a_row in db.get_assignments(ge_row["id"], leg, occ_date, generation):
        members = db.assignment_members(a_row["id"])
        if not any(m["owner"] == owner for m in members):
            continue
        driver_trip = trip_by_owner.get(a_row["driver_owner"])
        if driver_trip is None:
            return None
        rider_members = [
            m for m in members
            if m["seat_role"] == "rider" and m["owner"] in trip_by_owner
        ]
        rider_trips = [trip_by_owner[m["owner"]] for m in rider_members]
        carpool = _rebuild_carpool(driver_trip, rider_trips, mode)
        if carpool is None:
            return None

        viewer_is_driver = a_row["driver_owner"] == owner
        if mode != "dropoff" or viewer_is_driver:
            # Whole car (getting there, or I'm the one driving home).
            _add_geometry(carpool)
            return carpool

        # A rider heading home: trim to my own drop-off.
        k = next((i for i, m in enumerate(rider_members) if m["owner"] == owner), None)
        if k is None:
            return None
        my_home = rider_trips[k].destination
        full_tl = carpool.timeline
        my_drop = full_tl[k + 1]  # [depart, drop r0, drop r1, ...] -> my drop is k+1
        # Real geometry through the actual path up to my house (event -> r0 ...
        # -> me), computed with the true intermediate waypoints then rendered
        # without their pins.
        geo_carpool = Carpool(
            driver=driver_trip.model_copy(update={"destination": my_home}),
            riders=rider_trips[: k + 1], leg_mode="dropoff",
        )
        _add_geometry(geo_carpool)
        return Carpool(
            driver=driver_trip.model_copy(update={"destination": my_home}),
            riders=[],  # no other pins — just the driver's start and my home marker
            leg_mode="dropoff",
            total_detour_minutes=carpool.total_detour_minutes,
            estimated_arrival=my_drop.time,
            timeline=[full_tl[0], my_drop],  # depart + "Drop off {me}"
            route_geometry=geo_carpool.route_geometry,
        )
    return None
