"""
Data model for the carpool matching engine.

These are plain data objects (built on Pydantic v2) with NO matching logic in
them, EXCEPT for small pure helpers on `TimeWindow` (overlaps/contains) that are
general value-object operations, not matching policy. The matcher reads these in
and produces `Carpool` results.

Vocabulary used throughout the project:
  - "trip"   : one family's intent to travel (either as a DRIVER or a RIDER).
  - "pickup window" : at the ORIGIN — the range of times this family can leave
                      home / be collected.
  - "arrival window": at the DESTINATION — the range of times they must arrive.
  - "seats"  : capacity (for a driver) or party size (for a rider). See `Trip`.

The two windows are what make scheduling checkable: inserting a rider adds a
routing detour that pushes later events back in time, and a match is only valid
if the resulting schedule still fits inside EVERYONE's pickup AND arrival
windows.
"""

from __future__ import annotations

from datetime import datetime
from enum import Enum
from typing import Literal

from pydantic import BaseModel, Field, model_validator


class Role(str, Enum):
    """Whether this trip is offering a car or asking for a seat.

    For v1 we keep these strictly separate: DRIVERs carry, RIDERs are carried.
    """

    DRIVER = "driver"
    RIDER = "rider"


class TimeWindow(BaseModel):
    """An inclusive [earliest, latest] range of acceptable times.

    Used for both the pickup window (at origin) and the arrival window (at
    destination). The helpers here are pure and reusable — the matcher uses
    them to test feasibility.
    """

    earliest: datetime
    latest: datetime

    @model_validator(mode="after")
    def _ordered(self) -> "TimeWindow":
        if self.latest < self.earliest:
            raise ValueError(
                f"window latest ({self.latest}) is before earliest ({self.earliest})"
            )
        return self

    def contains(self, t: datetime) -> bool:
        """True if time `t` falls within this window (inclusive)."""
        return self.earliest <= t <= self.latest

    def overlaps(self, other: "TimeWindow") -> bool:
        """True if this window shares any instant with `other`.

        A cheap first-pass filter: two trips can't possibly be matched if their
        arrival windows don't even overlap.
        """
        return self.earliest <= other.latest and other.earliest <= self.latest

    def __str__(self) -> str:
        return f"{self.earliest:%H:%M}-{self.latest:%H:%M}"


class Location(BaseModel):
    """A geographic point. `label` is just a human name for printing/debugging.

    Latitude is north/south (-90..90), longitude is east/west (-180..180).
    The matcher cares about lat/lng; the label is for our eyes only.
    """

    lat: float = Field(..., ge=-90, le=90)
    lng: float = Field(..., ge=-180, le=180)
    label: str = ""

    def __str__(self) -> str:
        return self.label or f"({self.lat:.4f}, {self.lng:.4f})"


class Trip(BaseModel):
    """One family's travel request.

    Both drivers and riders use this same shape; `role` distinguishes them.

    Two time windows (see module docstring):
      - pickup  : when this family can leave their ORIGIN.
      - arrival : when they must reach their DESTINATION.

    Seats and party size are SEPARATE, and both always apply — because this
    family's role is an OUTPUT of the solver, not something they declared, so
    a single number can't stand in for both:
      - `seats`      : passenger seats they can offer OTHERS if they end up
                       driving (do NOT count their own party).
      - `party_size` : how many people in this family actually need the ride
                       (usually 1; e.g. 2 if a parent rides along with a kid).
                       This is what a car's remaining seats are spent on.
    """

    id: str
    family: str  # display name for the requesting family, e.g. "The Garcias"

    # Optional user-chosen label for this event (e.g. "Soccer practice
    # carpool") — purely cosmetic, the matcher never reads it. Every display
    # spot falls back to `destination.label` when unset, so this stays
    # backwards-compatible with every trip that predates the field.
    title: str | None = None

    role: Role
    origin: Location
    destination: Location

    pickup: TimeWindow   # acceptable times to depart / be picked up at origin
    arrival: TimeWindow  # acceptable times to reach the destination

    # Seats this family can offer OTHERS if they drive.
    seats: int = Field(1, ge=1)
    # How many of this family need the ride — what a car's seats get spent on.
    party_size: int = Field(1, ge=1)

    # Rider preference: may this rider share the car with OTHER riders? When
    # False, the matcher will only place them in a car by themselves (a private
    # ride). Ignored for drivers. Defaults to True (sharing is the norm).
    share_ok: bool = True

    @model_validator(mode="after")
    def _sane(self) -> "Trip":
        if (self.origin.lat, self.origin.lng) == (
            self.destination.lat,
            self.destination.lng,
        ):
            raise ValueError(f"trip {self.id}: origin and destination are identical")
        # You must be able to arrive no earlier than you can leave.
        if self.arrival.latest < self.pickup.earliest:
            raise ValueError(
                f"trip {self.id}: arrival window ends before pickup window starts"
            )
        return self

    def __str__(self) -> str:
        return (
            f"{self.id} {self.family} [{self.role.value}] "
            f"{self.origin} -> {self.destination}, "
            f"pickup {self.pickup}, arrive {self.arrival}, seats={self.seats}"
        )


class StopTime(BaseModel):
    """One event on a carpool's itinerary, with its estimated clock time.

    `kind` is 'depart' (driver leaves origin), 'pickup' (collect a rider),
    'dropoff' (leave a rider at their own destination — return legs, where
    everyone boards together but goes home to different places), or 'arrive'
    (the driver reaches their final stop). Times assume the driver leaves at
    the earliest feasible moment (the no-waiting model), so they are concrete
    ETAs.
    """

    kind: Literal["depart", "pickup", "dropoff", "arrive"]
    label: str          # human text, e.g. "Pick up The Lees"
    time: datetime
    # Upper end of a small grace window: each pickup may take a couple of
    # minutes, so a stop's real time is `time`..`time_latest`. None on the
    # depart stop (no preceding pickups) — clients then show a single time.
    time_latest: datetime | None = None


class Carpool(BaseModel):
    """A matcher RESULT: one driver carrying one or more riders.

    The matcher fills in `driver` and `riders`. The metric fields are optional
    for now — we'll populate them once routing is wired in (detour, ETA, etc.).
    """

    driver: Trip
    riders: list[Trip] = Field(default_factory=list)

    # How to read `riders`: 'pickup' (classic — collect everyone, one shared
    # destination) or 'dropoff' (return legs — everyone boards together at the
    # shared origin, each rider is dropped at their OWN destination in order).
    leg_mode: Literal["pickup", "dropoff"] = "pickup"

    # Filled in later, once we have a RoutingProvider:
    total_detour_minutes: float | None = None
    estimated_arrival: datetime | None = None
    # Upper end of the arrival grace window (best case = `estimated_arrival`,
    # worst case = this, allowing a few minutes per pickup). None when there are
    # no pickups to add slack.
    estimated_arrival_latest: datetime | None = None

    # Per-stop ETAs for display: depart -> each pickup -> arrive.
    timeline: list[StopTime] = Field(default_factory=list)

    # The actual road path to DRAW, as (lat, lng) points along
    # origin -> each rider -> destination. None when no geometry provider is
    # available (e.g. offline Haversine) — clients then draw straight segments.
    route_geometry: list[tuple[float, float]] | None = None

    @property
    def seats_used(self) -> int:
        # A rider consumes one seat PER PERSON in their family, not one per
        # family — `party_size`, never their own `seats` (that's the capacity
        # they'd have offered had THEY been the one driving).
        return sum(r.party_size for r in self.riders)

    @property
    def seats_remaining(self) -> int:
        return self.driver.seats - self.seats_used

    def __str__(self) -> str:
        rider_lines = "\n".join(f"    + {r}" for r in self.riders) or "    (no riders)"
        return (
            f"CARPOOL driven by {self.driver.family} ({self.driver.id}), "
            f"{self.seats_used}/{self.driver.seats} seats used:\n{rider_lines}"
        )
