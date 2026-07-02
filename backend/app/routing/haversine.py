"""Offline routing by straight-line (great-circle) distance.

This is our test/development provider: no network, no API keys, instant.
It is an APPROXIMATION — real roads are longer and slower than a straight line
— so we apply two knobs to make it more realistic:

  - average_speed_kmh : assumed driving speed (city default ~30 km/h).
  - road_factor       : multiplier for "roads aren't straight" (~1.3 typical).

These let Haversine stand in for real routing well enough to develop the matcher
against. When we switch to `OsrmRouter`, the matcher code does not change.
"""

from __future__ import annotations

import math

from app.models import Location
from app.routing.base import RoutingProvider

_EARTH_RADIUS_KM = 6371.0


def haversine_km(a: Location, b: Location) -> float:
    """Great-circle distance between two lat/lng points, in kilometres.

    The haversine formula handles the Earth's curvature. For carpool-sized
    distances the curvature barely matters, but it's the standard, correct way
    to turn two (lat, lng) pairs into a distance.
    """
    lat1, lng1 = math.radians(a.lat), math.radians(a.lng)
    lat2, lng2 = math.radians(b.lat), math.radians(b.lng)

    dlat = lat2 - lat1
    dlng = lng2 - lng1

    h = math.sin(dlat / 2) ** 2 + math.cos(lat1) * math.cos(lat2) * math.sin(dlng / 2) ** 2
    return 2 * _EARTH_RADIUS_KM * math.asin(math.sqrt(h))


class HaversineRouter(RoutingProvider):
    """Estimates driving time from straight-line distance + a speed assumption."""

    def __init__(self, average_speed_kmh: float = 30.0, road_factor: float = 1.3):
        if average_speed_kmh <= 0:
            raise ValueError("average_speed_kmh must be positive")
        self.average_speed_kmh = average_speed_kmh
        self.road_factor = road_factor

    def duration_minutes(self, a: Location, b: Location) -> float:
        straight_km = haversine_km(a, b)
        road_km = straight_km * self.road_factor
        hours = road_km / self.average_speed_kmh
        return hours * 60.0
