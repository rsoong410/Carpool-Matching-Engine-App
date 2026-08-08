"""
Automated checks for the group-event solver (group_matcher.assign_roles).

Same spirit as test_matcher.py: each test builds its own tiny world so the
scenario is obvious, asserting the exact behavior verified by hand.

    python -m pytest tests/test_group_matcher.py
"""

from __future__ import annotations

from datetime import datetime, timedelta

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


def _return_trip(owner: str, home_lat: float, home_lng: float, home_by=(16, 30), seats=1) -> Trip:
    """A RETURN-leg synthetic trip: boards at SCHOOL in a shared window, must
    be at their OWN home by `home_by` — the shape _leg_participants builds."""
    return Trip(
        id=owner, family=owner, role=Role.RIDER,
        origin=SCHOOL, destination=Location(lat=home_lat, lng=home_lng, label=f"{owner} home"),
        pickup=_w(15, 0, 15, 15), arrival=TimeWindow(earliest=_t(15, 0), latest=_t(*home_by)),
        seats=seats,
    )


def test_dropoff_mode_shares_a_car_across_different_homes():
    """Return leg: three families, three different homes, one can drive —
    everyone rides home in ONE car, dropped at their own houses. Impossible
    under pickup mode (same-destination filter); the whole point of
    mode="dropoff"."""
    d = LegParticipant("d", _return_trip("d", 37.7600, -122.4300, seats=3), can_drive=True, prefers_to_drive=False)
    a = LegParticipant("a", _return_trip("a", 37.7700, -122.4200), can_drive=False, prefers_to_drive=False)
    b = LegParticipant("b", _return_trip("b", 37.7800, -122.4100), can_drive=False, prefers_to_drive=False)

    result = assign_roles(router, [d, a, b], mode="dropoff")

    assert result.unmatched_owners == []
    assert len(result.cars) == 1
    car = result.cars[0]
    assert car.driver_owner == "d"
    assert {r.id for r in car.carpool.riders} == {"a", "b"}
    assert car.carpool.leg_mode == "dropoff"
    # Timeline shape: depart the event, drop each rider, driver arrives home.
    kinds = [s.kind for s in car.carpool.timeline]
    assert kinds == ["depart", "dropoff", "dropoff", "arrive"]


def test_dropoff_mode_respects_a_riders_own_home_deadline():
    """A rider whose home deadline can't survive the detour is left out of
    the car (driving themselves if able, unmatched otherwise) instead of
    breaking everyone's schedule."""
    d = LegParticipant("d", _return_trip("d", 37.7600, -122.4300, seats=3), can_drive=True, prefers_to_drive=False)
    # Far-away home with an impossible deadline: one minute after boarding opens.
    x = LegParticipant("x", _return_trip("x", 37.8400, -122.3500, home_by=(15, 1)), can_drive=False, prefers_to_drive=False)

    result = assign_roles(router, [d, x], mode="dropoff")

    assert result.unmatched_owners == ["x"]
    assert len(result.cars) == 1  # d still drives themselves home
    assert result.cars[0].carpool.riders == []


def test_two_mutual_can_drivers_never_land_in_two_cars():
    """Regression: two neighbors who can BOTH drive (neither prefers to).
    The greedy loop used to seat each of them as a rider in the OTHER one's
    car — the same two people in two cars of one generation, which every
    downstream view then de-duplicated differently (the 'accepted rider shows
    on one screen but not another' bug). Exactly one car must come out, and
    nobody may appear twice."""
    a = _p("a", 37.7560, -122.4290, can_drive=True, seats=3)
    b = _p("b", 37.7570, -122.4275, can_drive=True, seats=3)

    result = assign_roles(router, [a, b])

    assert result.unmatched_owners == []
    assert len(result.cars) == 1
    car = result.cars[0]
    assert {car.driver_owner} | {r.id for r in car.carpool.riders} == {"a", "b"}


def test_no_owner_appears_in_two_cars_with_many_mutual_drivers():
    """Same regression, wider: several can-drive families. However the greedy
    settles, each person must appear exactly once across all cars."""
    ps = [
        _p(f"p{i}", 37.7560 + i * 0.002, -122.4290 + i * 0.002, can_drive=True, seats=2)
        for i in range(5)
    ]
    result = assign_roles(router, ps)

    seen: list[str] = list(result.unmatched_owners)
    for car in result.cars:
        seen.append(car.driver_owner)
        seen.extend(r.id for r in car.carpool.riders)
    assert sorted(seen) == sorted(p.owner for p in ps)


def test_fairness_gives_the_wheel_to_whoever_drove_least():
    """Two co-located neighbors, both can drive, neither prefers to, equal in
    every way except the ledger: one drove 5 legs this month, the other none.
    The one who hasn't driven gets the wheel — in BOTH orderings, so it's the
    fairness policy deciding, not the arbitrary owner-id tiebreak."""
    for names in (("worked", "fresh"), ("fresh", "worked")):
        ps = []
        for i, name in enumerate(names):
            p = _p(name, 37.7560 + i * 0.0002, -122.4290, can_drive=True, seats=3)
            p.recent_drives = 5 if name == "worked" else 0
            ps.append(p)
        result = assign_roles(router, ps)
        assert len(result.cars) == 1
        assert result.cars[0].driver_owner == "fresh", f"order {names}"


def test_fairness_penalty_never_blocks_the_only_driver():
    """Fairness is a thumb on the scale, not a veto: when the frequent driver
    is the ONLY one who can drive, they still drive."""
    worked = _p("worked", 37.7560, -122.4290, can_drive=True, seats=3)
    worked.recent_drives = 40
    rider = _p("rider", 37.7570, -122.4275)
    result = assign_roles(router, [worked, rider])
    assert len(result.cars) == 1
    assert result.cars[0].driver_owner == "worked"
    assert [r.id for r in result.cars[0].carpool.riders] == ["rider"]


def test_pin_puts_the_family_in_their_chosen_car():
    """Manual opt-in: two feasible drivers; the rider pinned the FARTHER one
    (a worse detour, so auto-assignment would never pick it). The pin wins."""
    near = _p("near", 37.7561, -122.4291, can_drive=True, seats=3)
    far = _p("far", 37.7700, -122.4100, can_drive=True, seats=3)
    rider = _p("rider", 37.7560, -122.4290)
    rider.pinned_driver = "far"
    result = assign_roles(router, [near, far, rider])
    my_car = next(c for c in result.cars if any(r.id == "rider" for r in c.carpool.riders))
    assert my_car.driver_owner == "far"


def test_infeasible_pin_falls_back_to_auto_assignment():
    """Pinning someone who can't drive this leg doesn't strand the rider —
    they're seated normally as if unpinned."""
    driver = _p("driver", 37.7561, -122.4291, can_drive=True, seats=3)
    walker = _p("walker", 37.7700, -122.4100)  # can't drive — an impossible pin target
    rider = _p("rider", 37.7560, -122.4290)
    rider.pinned_driver = "walker"
    result = assign_roles(router, [driver, walker, rider])
    my_car = next(c for c in result.cars if any(r.id == "rider" for r in c.carpool.riders))
    assert my_car.driver_owner == "driver"


def _timed_return(owner: str, home_lat: float, home_lng: float, leaves=(15, 0), wait_min=20, seats=1) -> Trip:
    """A return trip whose BOARDING window is this family's own pickup time
    plus the cluster wait — the multi-car shape _leg_participants now builds."""
    h, m = leaves
    lo = _t(h, m)
    return Trip(
        id=owner, family=owner, role=Role.RIDER,
        origin=SCHOOL, destination=Location(lat=home_lat, lng=home_lng, label=f"{owner} home"),
        pickup=TimeWindow(earliest=lo, latest=lo + timedelta(minutes=wait_min)),
        arrival=TimeWindow(earliest=lo, latest=_t(22, 0)),
        seats=seats,
    )


def test_return_times_cluster_into_separate_cars():
    """The variable-return-time pivot: kids out at 3:00, 3:15, and 6:00 (with
    a 20-minute wait tolerance). 3:00 and 3:15 share a car — the earlier
    family waits a little; 6:00 can never board with them and gets its own
    car. Nobody is unmatched."""
    early = LegParticipant("early", _timed_return("early", 37.7600, -122.4300, leaves=(15, 0), seats=3),
                           can_drive=True, prefers_to_drive=False)
    close = LegParticipant("close", _timed_return("close", 37.7610, -122.4310, leaves=(15, 15)),
                           can_drive=False, prefers_to_drive=False)
    late = LegParticipant("late", _timed_return("late", 37.7605, -122.4305, leaves=(18, 0), seats=3),
                          can_drive=True, prefers_to_drive=False)

    result = assign_roles(router, [early, close, late], mode="dropoff")

    assert result.unmatched_owners == []
    assert len(result.cars) == 2
    shared = next(c for c in result.cars if c.carpool.riders)
    solo = next(c for c in result.cars if not c.carpool.riders)
    assert shared.driver_owner == "early"
    assert [r.id for r in shared.carpool.riders] == ["close"]
    assert solo.driver_owner == "late"
    # The shared car departs when the LATER family's kid gets out (3:15) —
    # the earlier family waits; nobody leaves before their own pickup time.
    assert shared.carpool.timeline[0].time == _t(15, 15)
    assert solo.carpool.timeline[0].time == _t(18, 0)
