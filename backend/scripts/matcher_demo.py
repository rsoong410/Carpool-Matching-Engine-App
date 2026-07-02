"""
Exercise STEP 1 of the matcher (cheap filters + feasibility) against the fake
trips, with no UI and no network.

For every rider it prints which drivers survive the cheap filters, and for each
survivor whether a single-rider pickup is actually feasible (and at what detour).

What to expect from the sample data:
  - r1 (Lees) and r2 (Okonkwos) are school-bound and on the way -> should be
    feasible with the school drivers d1/d2.
  - r3 (Smiths) is soccer-bound -> should be filtered out (different
    destination) with NO candidates at all.

    python scripts/matcher_demo.py
"""

from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.matcher import feasible_schedule, passes_cheap_filters, split_by_role  # noqa: E402
from app.routing import HaversineRouter  # noqa: E402
from scripts.sample_data import SAMPLE_TRIPS  # noqa: E402

router = HaversineRouter()
drivers, riders = split_by_role(SAMPLE_TRIPS)

print(f"{len(drivers)} drivers, {len(riders)} riders\n")

for rider in riders:
    print(f"RIDER {rider.id} {rider.family} -> {rider.destination} "
          f"(arrive {rider.arrival}, party {rider.seats})")

    # Cheap filters first; seats_remaining = driver.seats since cars start empty.
    candidates = [d for d in drivers if passes_cheap_filters(rider, d, d.seats)]
    if not candidates:
        print("    no candidate drivers (filtered out)\n")
        continue

    for driver in candidates:
        sched = feasible_schedule(router, driver, [rider])
        if sched is None:
            print(f"    {driver.id} {driver.family}: candidate, but NOT feasible")
        else:
            print(f"    {driver.id} {driver.family}: feasible, "
                  f"detour +{sched.detour_minutes:.1f} min, "
                  f"depart {sched.earliest_departure:%H:%M}-"
                  f"{sched.latest_departure:%H:%M}, "
                  f"arrive by {sched.arrival_if_earliest:%H:%M}")
    print()
