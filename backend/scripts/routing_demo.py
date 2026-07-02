"""
Show the HaversineRouter in action, with no network.

It prints:
  1. direct driving time for a driver going straight home -> school, and
  2. the time if that driver DETOURS to pick up a rider first.

The difference between the two is the "detour cost" the matcher will weigh.

    python scripts/routing_demo.py
"""

from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.routing import HaversineRouter  # noqa: E402
from scripts.sample_data import SAMPLE_TRIPS  # noqa: E402

router = HaversineRouter()  # default 30 km/h, road_factor 1.3

trips = {t.id: t for t in SAMPLE_TRIPS}
driver = trips["d1"]   # The Garcias: home -> Lincoln Elementary
rider = trips["r1"]    # The Lees: home -> Lincoln Elementary

direct = router.duration_minutes(driver.origin, driver.destination)

with_pickup = router.route_minutes(
    [driver.origin, rider.origin, driver.destination]
)

print(f"Driver {driver.family}: {driver.origin} -> {driver.destination}")
print(f"  direct drive:          {direct:5.1f} min")
print(f"  via {rider.family}'s pickup: {with_pickup:5.1f} min")
print(f"  detour added:          {with_pickup - direct:5.1f} min")
