"""
Tests for OsrmRouter, with NO network.

httpx.MockTransport lets us stand in for the OSRM server: we capture the request
URL (to prove we send coordinates correctly) and return canned responses (to
prove we parse them correctly). This pins the two OSRM gotchas — lng,lat order
and the "code": "Ok" success field — and the error path.

    python -m pytest tests/test_osrm.py
"""

from __future__ import annotations

import httpx
import pytest

from app.models import Location
from app.routing import OsrmError, OsrmRouter

A = Location(lat=37.7649, lng=-122.4294, label="A")
B = Location(lat=37.7849, lng=-122.4094, label="B")
C = Location(lat=37.7949, lng=-122.3994, label="C")


def _router_returning(seconds: float, captured: dict) -> OsrmRouter:
    """An OsrmRouter whose server always returns `seconds`, recording the URL."""

    def handler(request: httpx.Request) -> httpx.Response:
        captured["url"] = str(request.url)
        return httpx.Response(
            200, json={"code": "Ok", "routes": [{"duration": seconds}]}
        )

    client = httpx.Client(transport=httpx.MockTransport(handler))
    return OsrmRouter(client=client)


def test_duration_minutes_parses_and_converts_seconds():
    captured: dict = {}
    router = _router_returning(600.0, captured)  # 600 s = 10 min
    assert router.duration_minutes(A, B) == pytest.approx(10.0)


def test_sends_coordinates_as_lng_lat_in_order():
    """The hard-to-spot OSRM rule: longitude first, then latitude."""
    captured: dict = {}
    router = _router_returning(120.0, captured)
    router.duration_minutes(A, B)
    # Path segment should contain "lng,lat;lng,lat" for A then B.
    assert f"{A.lng},{A.lat};{B.lng},{B.lat}" in captured["url"]


def test_route_minutes_is_one_call_over_all_stops():
    captured: dict = {}
    router = _router_returning(900.0, captured)  # 15 min for the whole route
    total = router.route_minutes([A, B, C])
    assert total == pytest.approx(15.0)
    # All three stops present in a single request, in order.
    assert f"{A.lng},{A.lat};{B.lng},{B.lat};{C.lng},{C.lat}" in captured["url"]


def test_single_stop_is_zero_without_calling_server():
    def handler(request: httpx.Request) -> httpx.Response:  # pragma: no cover
        raise AssertionError("server should not be called for <2 stops")

    router = OsrmRouter(client=httpx.Client(transport=httpx.MockTransport(handler)))
    assert router.route_minutes([A]) == 0.0


def test_non_ok_code_raises_osrm_error():
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json={"code": "NoRoute", "message": "unreachable"})

    router = OsrmRouter(client=httpx.Client(transport=httpx.MockTransport(handler)))
    with pytest.raises(OsrmError, match="NoRoute"):
        router.duration_minutes(A, B)


def test_transport_error_is_wrapped_as_osrm_error():
    def handler(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError("boom")

    router = OsrmRouter(client=httpx.Client(transport=httpx.MockTransport(handler)))
    with pytest.raises(OsrmError):
        router.duration_minutes(A, B)


def test_is_a_drop_in_routing_provider():
    """OsrmRouter must satisfy the same interface the matcher depends on."""
    from app.routing import RoutingProvider

    assert issubclass(OsrmRouter, RoutingProvider)


def test_route_geometry_flips_geojson_lnglat_to_latlng():
    """GeoJSON is [lng, lat]; we must return (lat, lng) for map clients."""

    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            200,
            json={
                "code": "Ok",
                "routes": [
                    {"geometry": {"coordinates": [[-122.43, 37.76], [-122.41, 37.78]]}}
                ],
            },
        )

    router = OsrmRouter(client=httpx.Client(transport=httpx.MockTransport(handler)))
    geom = router.route_geometry([A, B])
    assert geom == [(37.76, -122.43), (37.78, -122.41)]


def test_route_geometry_single_stop_is_none_without_server():
    def handler(request: httpx.Request) -> httpx.Response:  # pragma: no cover
        raise AssertionError("server should not be called for <2 stops")

    router = OsrmRouter(client=httpx.Client(transport=httpx.MockTransport(handler)))
    assert router.route_geometry([A]) is None


def test_haversine_has_no_geometry():
    """Offline provider has no roads, so geometry is None (clients draw lines)."""
    from app.routing import HaversineRouter

    assert HaversineRouter().route_geometry([A, B]) is None
