"""Routing providers: answer travel-time questions for the matcher.

The matcher depends only on the `RoutingProvider` interface (base.py), never on
a concrete implementation. Swap `HaversineRouter` (offline) for `OsrmRouter`
(real roads) without touching the matcher.
"""

from app.routing.base import RoutingProvider
from app.routing.haversine import HaversineRouter
from app.routing.osrm import OsrmError, OsrmRouter

__all__ = ["RoutingProvider", "HaversineRouter", "OsrmRouter", "OsrmError"]
