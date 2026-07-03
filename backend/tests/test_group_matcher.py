"""
Automated checks for the group-event solver (group_matcher.assign_roles).

Same spirit as test_matcher.py: each test builds its own tiny world so the
scenario is obvious, asserting the exact behavior verified by hand.

    python -m pytest tests/test_group_matcher.py
"""

from __future__ import annotations

from datetime import datetime

from app.group_matcher import LegParticipant, assign_roles
from app.models import Location, Role, TimeWindow, Trip
from app.routing import HaversineRouter

SCHOOL = Location(lat=37.7849, lng=-122.4094, label="School")


def _t(h: int, m: int) -> datetime:
    return datetime(2026, 6, 23, h, m)


def _w(h1: int, m1: int, h2: int, m2: int) -> TimeWindow:
    return TimeWindow(earliest=_t(h1, m1), latest=_t(h2, m2))


def _trip(owner: str, lat: float, lng: float, pickup=(7, 30, 7, 55), arrival=(8, 0, 8, 30), seats=1) -> Trip:
    return Trip(
        id=owner, family=owner, role=Role.RIDER,  # role is meaningless input here — the solver decides it
        origin=Location(lat=lat, lng=lng, label=f"{owner} home"), destination=SCHOOL,
        pickup=_w(*pickup), arrival=_w(*arrival), seats=seats,
    )


def _p(owner: str, lat: float, lng: float, can_drive=False, prefers=False, **trip_kwargs) -> LegParticipant:
    return LegParticipant(owner=owner, trip=_trip(owner, lat, lng, **trip_kwargs), can_drive=can_drive, prefers_to_drive=prefers)


router = HaversineRouter()


def test_role_is_a_genuine_output_not_declared():
    """A can-drive participant who fits better as a rider ends up as a
    rider — nobody pre-declared "I am a driver"."""
    a = _p("a", 37.7560, -122.4290)  # can't drive
    b = _p("b", 37.7570, -122.4275, can_drive=True, seats=3)
    result = assign_roles(router, [a, b])

    assert len(result.cars) == 1
    assert result.cars[0].driver_owner == "b"
    assert [r.id for r in result.cars[0].carpool.riders] == ["a"]
    assert result.unmatched_owners == []


def test_most_constrained_participant_gets_priority():
    """A rider with a razor-thin pickup window who only ONE of two possible
    drivers could actually reach in time gets that slot, even processed
    alongside a flexible rider who could fit either car. `d2` is hundreds of
    km away — reaching "tight"'s door at all blows their 1-minute window,
    while `d1` (co-located) has zero detour."""
    tight = _p("tight", 37.7560, -122.4290, pickup=(7, 30, 7, 31), arrival=(7, 0, 8, 30))
    flexible = _p("flex", 37.7565, -122.4280, pickup=(6, 0, 9, 0), arrival=(6, 0, 10, 0))
    narrow_driver = _p("d1", 37.7560, -122.4290, can_drive=True, seats=2, pickup=(7, 0, 8, 0), arrival=(7, 0, 9, 0))
    wide_driver = _p("d2", 36.5000, -121.0000, can_drive=True, seats=2, pickup=(7, 0, 9, 0), arrival=(7, 0, 10, 0))

    result = assign_roles(router, [tight, flexible, narrow_driver, wide_driver])
    tight_car = next(c for c in result.cars if any(r.id == "tight" for r in c.carpool.riders))
    assert tight_car.driver_owner == "d1"  # the only driver who could ever reach "tight" in time


def test_prefers_to_drive_is_honored_outright():
    """Two co-located people can both drive; only one PREFERS to. The
    preferring one drives; the other — indifferent, and it's cheaper for
    them to just ride along right next door — becomes a rider instead of
    also opening a second car. (If neither preferred, either could have
    ended up driving; the preference is what makes this deterministic.)"""
    prefers = _p("prefers", 37.7560, -122.4290, can_drive=True, prefers=True, seats=3)
    other_driver = _p("other", 37.7562, -122.4291, can_drive=True, seats=3)
    result = assign_roles(router, [prefers, other_driver])

    assert len(result.cars) == 1
    assert result.cars[0].driver_owner == "prefers"
    assert [r.id for r in result.cars[0].carpool.riders] == ["other"]


def test_unmatched_when_nobody_can_carry_and_they_cant_drive():
    far_rider = _p("far", 37.9000, -122.6000, pickup=(7, 30, 7, 31), arrival=(7, 32, 7, 33))
    driver = _p("d", 37.7560, -122.4290, can_drive=True, seats=3, pickup=(7, 30, 7, 55), arrival=(8, 0, 8, 30))
    result = assign_roles(router, [far_rider, driver])
    assert result.unmatched_owners == ["far"]


def test_solo_can_drive_participant_gets_an_empty_car():
    alone = _p("alone", 37.7560, -122.4290, can_drive=True, seats=3)
    result = assign_roles(router, [alone])
    assert len(result.cars) == 1
    assert result.cars[0].driver_owner == "alone"
    assert result.cars[0].carpool.riders == []
