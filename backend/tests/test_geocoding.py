"""
Tests for the Nominatim geocoder, with NO network (httpx.MockTransport).

    python -m pytest tests/test_geocoding.py
"""

from __future__ import annotations

import httpx
import pytest

from app.geocoding import GeocodingError, NominatimGeocoder


def test_search_normalizes_nominatim_results():
    """Nominatim returns lat/lon as strings; we expose floats as {lat, lng}."""

    def handler(request: httpx.Request) -> httpx.Response:
        assert "/search" in str(request.url)
        assert "q=mission" in str(request.url)
        return httpx.Response(
            200,
            json=[
                {"display_name": "Mission St, San Francisco", "lat": "37.76", "lon": "-122.42"},
                {"display_name": "Mission Bay, San Francisco", "lat": "37.77", "lon": "-122.39"},
            ],
        )

    g = NominatimGeocoder(client=httpx.Client(transport=httpx.MockTransport(handler)))
    results = g.search("mission")
    assert results == [
        {"label": "Mission St, San Francisco", "lat": 37.76, "lng": -122.42},
        {"label": "Mission Bay, San Francisco", "lat": 37.77, "lng": -122.39},
    ]


def test_blank_query_skips_the_server():
    def handler(request: httpx.Request) -> httpx.Response:  # pragma: no cover
        raise AssertionError("server should not be called for a blank query")

    g = NominatimGeocoder(client=httpx.Client(transport=httpx.MockTransport(handler)))
    assert g.search("   ") == []


def test_transport_error_becomes_geocoding_error():
    def handler(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError("boom")

    g = NominatimGeocoder(client=httpx.Client(transport=httpx.MockTransport(handler)))
    with pytest.raises(GeocodingError):
        g.search("anywhere")
