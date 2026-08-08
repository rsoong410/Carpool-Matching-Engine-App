"""
Automated checks for the shared feasibility math (`app.matcher`) — the
interval-intersection check and timeline builder reused by both leg models
in `app.group_matcher` (the actual driver-assignment policy; see
test_group_matcher.py for its own tests).

    python -m pytest tests/test_matcher.py
"""

from __future__ import annotations

from datetime import datetime

from app.matcher import feasible_dropoff_schedule, feasible_schedule
from app.models import Location, Role, TimeWindow, Trip
from app.routing import HaversineRouter

SCHOOL = Location(lat=37.7849, lng=-122.4094, label="School")


# --- helpers ---------------------------------------------------------------
def _t(h: int, m: int) -> datetime:
    return datetime(2026, 6, 23, h, m)


def _w(h1: int, m1: int, h2: int, m2: int) -> TimeWindow:
    return TimeWindow(earliest=_t(h1, m1), latest=_t(h2, m2))


def _driver(id: str, lat: float, lng: float, seats: int) -> Trip:
    return Trip(
        id=id, family=f"Driver {id}", role=Role.DRIVER,
        origin=Location(lat=lat, lng=lng, label=f"{id} home"), destination=SCHOOL,
        pickup=_w(7, 30, 7, 55), arrival=_w(8, 0, 8, 30), seats=seats,
    )


def _rider(id: str, lat: float, lng: float, seats: int = 1) -> Trip:
    return Trip(
        id=id, family=f"Rider {id}", role=Role.RIDER,
        origin=Location(lat=lat, lng=lng, label=f"{id} home"), destination=SCHOOL,
        pickup=_w(7, 35, 8, 5), arrival=_w(8, 0, 8, 30), seats=seats,
    )


# --- feasibility (pickup mode) ----------------------------------------------
def test_infeasible_when_window_too_tight():
    """If arriving on time is impossible, feasibility returns None (no match)."""
    driver = _driver("D", 37.7600, -122.4300, seats=3)
    # Rider must be collected 07:35-07:40 but must ARRIVE by 07:36 — impossible
    # given any real drive time to the school.
    rider = Trip(
        id="X", family="Rider X", role=Role.RIDER,
        origin=Location(lat=37.7680, lng=-122.4230, label="X home"), destination=SCHOOL,
        pickup=_w(7, 35, 7, 40), arrival=_w(7, 35, 7, 36), seats=1,
    )
    assert feasible_schedule(HaversineRouter(), driver, [rider]) is None


def test_feasible_schedule_reports_detour_and_arrival():
    driver = _driver("D", 37.7600, -122.4300, seats=3)
    a = _rider("A", 37.7680, -122.4230)
    b = _rider("B", 37.7740, -122.4160)

    sched = feasible_schedule(HaversineRouter(), driver, [a, b])
    assert sched is not None
    assert sched.detour_minutes >= 0
    assert sched.arrival_if_earliest >= sched.earliest_departure


# --- dropoff mode (return legs: shared boarding point, per-rider homes) -----
def _home_trip(id: str, home_lat: float, home_lng: float, home_by: tuple[int, int],
               seats: int = 1, role: Role = Role.RIDER) -> Trip:
    """A RETURN-leg synthetic trip: boards at SCHOOL inside a shared window,
    must be at their OWN home by `home_by`."""
    return Trip(
        id=id, family=f"Family {id}", role=role,
        origin=SCHOOL, destination=Location(lat=home_lat, lng=home_lng, label=f"{id} home"),
        pickup=_w(15, 0, 15, 15), arrival=TimeWindow(earliest=_t(15, 0), latest=_t(*home_by)),
        seats=seats,
    )


def test_dropoff_two_different_homes_share_one_car():
    """The whole point of dropoff mode: riders with DIFFERENT homes share a car
    (the classic model's same-destination filter made this impossible)."""
    from app.matcher import (
        build_dropoff_timeline,
        passes_cheap_filters_dropoff,
    )
    driver = _home_trip("D", 37.7600, -122.4300, (16, 30), seats=3, role=Role.DRIVER)
    a = _home_trip("A", 37.7700, -122.4200, (16, 30))
    b = _home_trip("B", 37.7800, -122.4100, (16, 30))

    # Both riders pass the dropoff cheap filter despite different destinations.
    assert passes_cheap_filters_dropoff(a, driver, 3)
    assert passes_cheap_filters_dropoff(b, driver, 3)

    sched = feasible_dropoff_schedule(HaversineRouter(), driver, [a, b])
    assert sched is not None
    assert sched.detour_minutes > 0  # detouring past two homes costs something

    timeline = build_dropoff_timeline(HaversineRouter(), driver, [a, b], sched.earliest_departure)
    assert [s.kind for s in timeline] == ["depart", "dropoff", "dropoff", "arrive"]
    # ETAs are non-decreasing along the route.
    times = [s.time for s in timeline]
    assert times == sorted(times)


def test_dropoff_riders_own_deadline_binds_at_their_stop():
    """A rider whose home deadline can't be met AT THEIR DROP STOP makes the
    order infeasible — their window binds at their own offset, not the end."""
    driver = _home_trip("D", 37.7600, -122.4300, (17, 0), seats=3, role=Role.DRIVER)
    # Rider whose home is a real drive away but who must be home by 15:01 —
    # even leaving at the earliest boarding instant can't make it.
    impossible = _home_trip("X", 37.8400, -122.3500, (15, 1))
    assert feasible_dropoff_schedule(HaversineRouter(), driver, [impossible]) is None

    # Same rider with a sane deadline is fine.
    fine = _home_trip("X", 37.8400, -122.3500, (16, 30))
    assert feasible_dropoff_schedule(HaversineRouter(), driver, [fine]) is not None


def test_dropoff_cheap_filter_requires_shared_boarding_not_shared_home():
    from app.matcher import passes_cheap_filters_dropoff
    driver = _home_trip("D", 37.7600, -122.4300, (17, 0), seats=3, role=Role.DRIVER)

    # Different home (destination) is FINE.
    other_home = _home_trip("A", 37.7900, -122.4000, (17, 0))
    assert passes_cheap_filters_dropoff(other_home, driver, 3)

    # Boarding somewhere else entirely is not.
    elsewhere = Trip(
        id="E", family="Family E", role=Role.RIDER,
        origin=Location(lat=37.7000, lng=-122.5000, label="elsewhere"),
        destination=Location(lat=37.7900, lng=-122.4000, label="E home"),
        pickup=_w(15, 0, 15, 15), arrival=_w(15, 0, 17, 0), seats=1,
    )
    assert not passes_cheap_filters_dropoff(elsewhere, driver, 3)

    # A boarding window that can't overlap the driver's is not either.
    late = Trip(
        id="L", family="Family L", role=Role.RIDER,
        origin=SCHOOL, destination=Location(lat=37.7900, lng=-122.4000, label="L home"),
        pickup=_w(18, 0, 18, 30), arrival=_w(18, 0, 19, 0), seats=1,
    )
    assert not passes_cheap_filters_dropoff(late, driver, 3)
