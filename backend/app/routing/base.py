"""The routing abstraction the whole engine is built on.

A `RoutingProvider` answers one core question: how many minutes to drive from
point A to point B? Everything else (multi-stop trips) is built on top of that
single leg query.

Why an abstract base class?
  - The matcher calls these methods and nothing else. It does not know or care
    whether the answer came from straight-line math or a real maps API.
  - We can therefore develop and test the matcher fully offline with
    `HaversineRouter`, then flip to `OsrmRouter` (real roads) by changing the
    one line that constructs the provider.
"""

from __future__ import annotations

from abc import ABC, abstractmethod

from app.models import Location


class RoutingProvider(ABC):
    """Interface for anything that can estimate driving time between points."""

    @abstractmethod
    def duration_minutes(self, a: Location, b: Location) -> float:
        """Estimated driving time, in minutes, from `a` to `b`.

        Concrete implementations must override this. It is the ONLY method a
        provider must supply; `route_minutes` is built from it below.
        """
        raise NotImplementedError

    def route_minutes(self, stops: list[Location]) -> float:
        """Total driving time for a sequence of stops, visited in order.

        Default implementation: sum the consecutive legs. A smart provider
        (e.g. OSRM) may override this to compute the whole route in one call,
        which is faster and can account for turn restrictions — but the default
        keeps the matcher working with any provider.
        """
        if len(stops) < 2:
            return 0.0
        return sum(
            self.duration_minutes(stops[i], stops[i + 1])
            for i in range(len(stops) - 1)
        )

    def route_geometry(self, stops: list["Location"]) -> list[tuple[float, float]] | None:
        """Optional: the real road path through `stops`, as (lat, lng) points.

        For DISPLAY only — the matcher never calls this. Default returns None,
        meaning "I have no real geometry"; callers then draw straight lines
        between stops. `OsrmRouter` overrides this to return the true road
        polyline. A provider like Haversine has no roads, so it stays None.
        """
        return None
