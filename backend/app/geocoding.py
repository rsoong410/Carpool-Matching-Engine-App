"""Address -> coordinates, via OpenStreetMap's Nominatim service (free, no key).

The app lets users type an address instead of tapping the map; this turns that
text into lat/lng. We keep it on the BACKEND (rather than calling Nominatim from
the phone) so the usage policy — a descriptive User-Agent, modest rate — lives
in one place we control, mirroring how routing is server-side.

Nominatim is fine for development. For production you'd run your own instance or
use a provider with a real SLA, but the interface here would stay the same.
"""

from __future__ import annotations

import httpx

_NOMINATIM = "https://nominatim.openstreetmap.org"
# Nominatim's policy requires an identifying User-Agent on every request.
_USER_AGENT = "carpool-matcher-dev/0.1 (educational project)"


class GeocodingError(RuntimeError):
    """Raised when the geocoding service cannot be reached or errors out."""


class NominatimGeocoder:
    """Looks up addresses against a Nominatim server."""

    def __init__(
        self,
        base_url: str = _NOMINATIM,
        client: httpx.Client | None = None,
        timeout: float = 10.0,
    ) -> None:
        self.base_url = base_url.rstrip("/")
        # Injectable client lets tests supply a MockTransport (no network).
        self._client = client or httpx.Client(
            timeout=timeout, headers={"User-Agent": _USER_AGENT}
        )

    def search(self, query: str, limit: int = 5) -> list[dict]:
        """Return up to `limit` matches as {label, lat, lng} dicts.

        An empty/blank query short-circuits to [] without calling the server.
        """
        if not query.strip():
            return []
        try:
            resp = self._client.get(
                f"{self.base_url}/search",
                params={"q": query, "format": "json", "limit": limit},
            )
            resp.raise_for_status()
            data = resp.json()
        except httpx.HTTPError as exc:
            raise GeocodingError(f"geocoding request failed: {exc}") from exc

        # Nominatim returns lat/lon as strings; normalize to our {lat, lng}.
        return [
            {"label": item["display_name"], "lat": float(item["lat"]), "lng": float(item["lon"])}
            for item in data
        ]
