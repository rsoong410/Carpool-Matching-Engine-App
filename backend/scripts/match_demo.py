"""
Run the full greedy matcher (STEP 2) against the fake trips — no UI, no network.

Prints each formed carpool (driver, riders, total detour, ETA) and any riders
left unmatched.

Expected from the sample data: r1 (Lees) -> Garcias and r2 (Okonkwos) -> Patels,
each to its smallest-detour driver; r3 (soccer) unmatched.

    python scripts/match_demo.py
"""

from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.matcher import match  # noqa: E402
from app.routing import HaversineRouter  # noqa: E402
from scripts.sample_data import SAMPLE_TRIPS  # noqa: E402

router = HaversineRouter()
result = match(router, SAMPLE_TRIPS)

print(f"Formed {len(result.carpools)} carpool(s):\n")
for cp in result.carpools:
    eta = cp.estimated_arrival
    print(cp)
    print(f"    total detour: {cp.total_detour_minutes:.1f} min, "
          f"earliest ETA: {eta:%H:%M}" if eta else "")
    print()

if result.unmatched:
    print("Unmatched riders:")
    for r in result.unmatched:
        print(f"    {r.id} {r.family} -> {r.destination}")
else:
    print("No unmatched riders.")
