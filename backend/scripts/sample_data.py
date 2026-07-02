"""
Sample trips for the offline demo scripts and tests.

These now live canonically in `app/pool.py` (the standing pool of families "in
the system"); this module just re-exports them as SAMPLE_TRIPS so the existing
scripts and tests keep working unchanged.

    python scripts/sample_data.py
"""

from __future__ import annotations

import sys
from pathlib import Path

# Let this script find the `app` package whether run from backend/ or scripts/.
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.pool import POOL_TRIPS as SAMPLE_TRIPS  # noqa: E402,F401
from app.pool import PARK, SCHOOL  # noqa: E402,F401  (kept for any importers)


if __name__ == "__main__":
    print(f"Loaded {len(SAMPLE_TRIPS)} sample trips:\n")
    for trip in SAMPLE_TRIPS:
        print(" ", trip)
