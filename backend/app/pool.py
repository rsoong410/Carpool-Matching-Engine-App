"""
The pool of trips already "in the system" — the other families you get matched
against.

In the real product this is a DATABASE of trips other users have posted. For now
it's a fixed in-memory seed so the single-user app has people to match with: you
post YOUR trip, and the engine pairs it against everyone here.

Destinations are REAL, geocodable places (so when you type the same place into
the app, your coordinates line up with the pool — see the radius-based
`same_destination` in the matcher). Home coordinates are made up but plausibly
nearby.
"""

from __future__ import annotations

from datetime import datetime

from app.models import Location, Role, TimeWindow, Trip

# --- Shared destinations (real places; coords from Nominatim) -----------------
SCHOOL = Location(lat=37.76352, lng=-122.42941, label="Everett Middle School")
PARK = Location(lat=37.75972, lng=-122.42713, label="Mission Dolores Park")


def _t(h: int, m: int) -> datetime:
    return datetime(2026, 6, 23, h, m)


def _win(h1: int, m1: int, h2: int, m2: int) -> TimeWindow:
    return TimeWindow(earliest=_t(h1, m1), latest=_t(h2, m2))


POOL_TRIPS: list[Trip] = [
    # Heading to the school in the morning.
    Trip(
        id="d1", family="The Garcias", role=Role.DRIVER,
        origin=Location(lat=37.7730, lng=-122.4380, label="Garcia home"),
        destination=SCHOOL,
        pickup=_win(7, 30, 7, 50), arrival=_win(8, 0, 8, 20), seats=3,
    ),
    Trip(
        id="d2", family="The Patels", role=Role.DRIVER,
        origin=Location(lat=37.7700, lng=-122.4240, label="Patel home"),
        destination=SCHOOL,
        pickup=_win(7, 40, 7, 55), arrival=_win(8, 5, 8, 15), seats=2,
    ),
    Trip(
        id="r1", family="The Lees", role=Role.RIDER,
        origin=Location(lat=37.7715, lng=-122.4350, label="Lee home"),
        destination=SCHOOL,
        pickup=_win(7, 35, 7, 55), arrival=_win(8, 0, 8, 20), seats=1,
    ),
    Trip(
        id="r2", family="The Okonkwos", role=Role.RIDER,
        origin=Location(lat=37.7690, lng=-122.4290, label="Okonkwo home"),
        destination=SCHOOL,
        pickup=_win(7, 40, 8, 0), arrival=_win(8, 5, 8, 20), seats=2,
    ),
    # Heading to the park later — no driver goes there, so stays unmatched.
    Trip(
        id="r3", family="The Smiths", role=Role.RIDER,
        origin=Location(lat=37.7520, lng=-122.4330, label="Smith home"),
        destination=PARK,
        pickup=_win(8, 30, 8, 55), arrival=_win(9, 0, 9, 30), seats=1,
    ),
]
