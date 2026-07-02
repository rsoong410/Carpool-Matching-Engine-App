"""Real road routing via OSRM (Open Source Routing Machine).

This is the production counterpart to `HaversineRouter`. It asks a real routing
engine for driving times along actual roads, so detours and feasibility reflect
reality (one-way streets, river crossings, highways) rather than straight lines.

It implements the SAME `RoutingProvider` interface, so swapping it in is a
one-line change where the provider is constructed (see app/main.py) — the
matcher and the API never learn which provider answered.

Why OSRM: it's free, open source, and needs no API key. By default we point at
the public demo server (`router.project-osrm.org`), which is fine for
development but rate-limited and best-effort — for anything real you'd run your
own OSRM instance and pass its URL as `base_url`.

Two OSRM gotchas this module handles so callers don't have to:
  1. COORDINATE ORDER is longitude,latitude (lng first) — the opposite of how we
     usually say "lat/lng". `_coords` builds the string correctly.
  2. SUCCESS is signaled by a JSON "code": "Ok" field, not merely HTTP 200. We
     check it and raise `OsrmError` otherwise.

Performance note: each query is a network round trip. The matcher calls routing
a lot (filters + feasibility + insertion trials), so against a remote OSRM this
is much slower than Haversine. `route_minutes` is overridden to fetch a whole
multi-stop route in ONE request; a caching layer could come later if needed.
"""

from __future__ import annotations

import httpx

from app.models import Location
from app.routing.base import RoutingProvider

_DEMO_SERVER = "https://router.project-osrm.org"


class OsrmError(RuntimeError):
    """Raised when OSRM cannot answer a routing query (bad code or transport)."""


class OsrmRouter(RoutingProvider):
    """Driving-time provider backed by an OSRM HTTP server."""

    def __init__(
        self,
        base_url: str = _DEMO_SERVER,
        profile: str = "driving",
        client: httpx.Client | None = None,
        timeout: float = 10.0,
    ) -> None:
        # Trailing slash trimmed so URL joining is predictable.
        self.base_url = base_url.rstrip("/")
        self.profile = profile
        self.timeout = timeout
        # An injectable client lets tests supply a MockTransport (no network).
        self._client = client or httpx.Client(timeout=timeout)

    @staticmethod
    def _coords(locations: list[Location]) -> str:
        """Build OSRM's `lng,lat;lng,lat;...` path segment (longitude FIRST)."""
        return ";".join(f"{loc.lng},{loc.lat}" for loc in locations)

    def _request(self, stops: list[Location], params: dict[str, str]) -> dict:
        """GET OSRM's /route service for `stops` and return the parsed JSON.

        Raises `OsrmError` on transport failure or a non-"Ok" response code.
        """
        url = f"{self.base_url}/route/v1/{self.profile}/{self._coords(stops)}"
        try:
            resp = self._client.get(url, params=params)
            resp.raise_for_status()
            data = resp.json()
        except httpx.HTTPError as exc:  # transport, timeout, or non-2xx status
            raise OsrmError(f"OSRM request failed: {exc}") from exc

        if data.get("code") != "Ok":
            # e.g. "NoRoute" (points unreachable) or "InvalidQuery".
            raise OsrmError(
                f"OSRM returned code={data.get('code')!r}: "
                f"{data.get('message', 'no message')}"
            )
        return data

    def _route_seconds(self, stops: list[Location]) -> float:
        """Call OSRM's /route service and return the trip duration in seconds."""
        data = self._request(stops, {"overview": "false"})
        return float(data["routes"][0]["duration"])

    def duration_minutes(self, a: Location, b: Location) -> float:
        """Driving time from `a` to `b`, in minutes (one OSRM round trip)."""
        return self._route_seconds([a, b]) / 60.0

    def route_minutes(self, stops: list[Location]) -> float:
        """Total driving time for an ordered list of stops, in ONE OSRM call.

        Overrides the base class's leg-by-leg default: OSRM can route the whole
        sequence at once, which is both faster (one request) and more accurate
        (it can account for the through-route, turn restrictions, etc.).
        """
        if len(stops) < 2:
            return 0.0
        return self._route_seconds(stops) / 60.0

    def route_geometry(self, stops: list[Location]) -> list[tuple[float, float]] | None:
        """The real road path through `stops`, as (lat, lng) points, for display.

        Asks OSRM for the full route geometry as GeoJSON. NOTE: GeoJSON
        coordinates are [longitude, latitude] (lng first), so we flip each pair
        to (lat, lng) — the order map clients expect.
        """
        if len(stops) < 2:
            return None
        data = self._request(stops, {"overview": "full", "geometries": "geojson"})
        coords = data["routes"][0]["geometry"]["coordinates"]  # [[lng, lat], ...]
        return [(lat, lng) for lng, lat in coords]
