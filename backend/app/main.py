"""
HTTP surface for the carpool engine (FastAPI).

This is a THIN wrapper. It owns no scheduling math — group events collect each
family's own constraints (origin, windows, per-day "can we drive?"), and the
solver in `app.group_matcher` decides who drives each leg; this layer just
persists/serves that data and serializes the solver's proposals.

Run it locally (from backend/):

    uvicorn app.main:app --reload

Then open http://127.0.0.1:8000/docs for interactive, auto-generated API docs
(FastAPI builds these from the Pydantic models for free).

Surface: auth/profile, friends, groups (+ group chat rooms), group events
(participants, proposals/assignments, per-date skip + drive availability,
friend invites), direct chat, and geocode/route utilities.
"""

from __future__ import annotations

import json
import logging
import os
from datetime import datetime, timedelta
from uuid import uuid4

from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel, Field, field_validator

from app import db
from app.geocoding import GeocodingError, NominatimGeocoder
from app.group_matcher import LegParticipant, assign_roles
from app.matcher import (
    GRACE_MINUTES_PER_PICKUP,
    build_dropoff_timeline,
    build_timeline,
    feasible_dropoff_schedule,
    feasible_schedule,
)
from app.models import Carpool, Location, Role, TimeWindow, Trip
from app.routing import HaversineRouter, OsrmError, OsrmRouter, RoutingProvider


def _build_router() -> RoutingProvider:
    """Pick the routing backend from the environment (no code edit to swap).

        ROUTING_PROVIDER=haversine   (default) — offline straight-line math.
        ROUTING_PROVIDER=osrm                  — real roads via OSRM.
        OSRM_BASE_URL=...            — point OSRM at your own server.

    This is the single seam between "dev, offline" and "real road routing": the
    matcher and endpoints below never learn which one they got.
    """
    choice = os.getenv("ROUTING_PROVIDER", "haversine").lower()
    if choice == "osrm":
        base = os.getenv("OSRM_BASE_URL")
        return OsrmRouter(base_url=base) if base else OsrmRouter()
    return HaversineRouter()


def _build_geometry_provider() -> RoutingProvider | None:
    """Provider used ONLY to draw real road lines for matched carpools.

        ROUTE_GEOMETRY=osrm  (default) — fetch the road path from OSRM.
        ROUTE_GEOMETRY=none            — skip it; clients draw straight lines.

    Kept separate from the matching router on purpose: matching can stay on fast
    offline Haversine while the map still shows true roads, via a few OSRM calls
    on the final result. If OSRM is unreachable, we fall back to no geometry.
    """
    if os.getenv("ROUTE_GEOMETRY", "osrm").lower() == "none":
        return None
    base = os.getenv("OSRM_BASE_URL")
    return OsrmRouter(base_url=base) if base else OsrmRouter()


_router: RoutingProvider = _build_router()
_geometry: RoutingProvider | None = _build_geometry_provider()
_geocoder = NominatimGeocoder()
_log = logging.getLogger("carpool.routing")

# Stand up the database on startup.
db.init_db()


def _add_geometry(carpool: Carpool) -> None:
    """Attach the real road path to a carpool for display (best-effort).

    No-op when geometry is disabled; falls back to None (straight lines) if OSRM
    is unreachable.
    """
    if _geometry is None:
        return
    if carpool.leg_mode == "dropoff":
        # Return leg: shared boarding point -> each rider's own home -> driver's home.
        stops = [
            carpool.driver.origin,
            *(r.destination for r in carpool.riders),
            carpool.driver.destination,
        ]
    else:
        stops = [
            carpool.driver.origin,
            *(r.origin for r in carpool.riders),
            carpool.driver.destination,
        ]
    try:
        carpool.route_geometry = _geometry.route_geometry(stops)
    except OsrmError as e:
        _log.warning("OSRM route_geometry failed, drawing a straight line instead: %s", e)
        carpool.route_geometry = None


class SoloRoute(BaseModel):
    """The route a trip's own origin->destination would take, with no other
    car involved — shown when there's no confirmed carpool yet, so "no match"
    doesn't mean no route at all on the map."""

    geometry: list[tuple[float, float]] | None = None  # real road path, or None (straight line fallback)
    duration_minutes: float | None = None


def _solo_route(trip: Trip) -> SoloRoute:
    """Best-effort real route + drive time for one trip alone (no carpool)."""
    geometry = None
    if _geometry is not None:
        try:
            geometry = _geometry.route_geometry([trip.origin, trip.destination])
        except OsrmError as e:
            _log.warning("OSRM route_geometry failed, drawing a straight line instead: %s", e)
            geometry = None
    try:
        duration = _router.duration_minutes(trip.origin, trip.destination)
    except OsrmError:
        duration = None
    return SoloRoute(geometry=geometry, duration_minutes=duration)


app = FastAPI(
    title="Carpool Matching API",
    version="0.1.0",
    summary="Match riders to drivers whose route is on the way.",
)

# The Android/iOS clients (native fetch, no browser) never hit this — CORS is
# purely a browser thing — but the Expo WEB target runs the app at
# localhost:8081 and calls this API at localhost:8000, a different origin, so
# without this every `fetch()` from the web build fails with the generic
# "Failed to fetch" (the browser blocks the response before JS ever sees a
# status code). Wide open (`*`) is fine for local dev; tighten before any real
# deployment.
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)


class GeocodeResult(BaseModel):
    label: str
    lat: float
    lng: float


class GeocodeResponse(BaseModel):
    results: list[GeocodeResult]


class AuthRequest(BaseModel):
    username: str
    password: str


class AuthResponse(BaseModel):
    token: str       # the user id; used as the `owner` for their events
    username: str


class Profile(BaseModel):
    """A user's account profile: who they are, contact details, a saved home."""

    username: str | None = None
    first_name: str | None = None
    last_name: str | None = None
    age: int | None = None
    phone: str | None = None
    email: str | None = None
    license: str | None = None      # driver's license (only relevant if driving)
    car_make: str | None = None
    car_model: str | None = None
    car_color: str | None = None
    car_plate: str | None = None
    photo_base64: str | None = None  # small JPEG, base64-encoded (no data: prefix)
    home_lat: float | None = None
    home_lng: float | None = None
    home_label: str | None = None
    bio: str | None = None
    neighborhood: str | None = None
    # Chosen once via the rider/driver picker shown before the first profile
    # save; both null means "never chosen" — the client shows the picker again.
    wants_rider: bool | None = None
    wants_driver: bool | None = None
    # A preset avatar emoji, chosen once via a picker shown right after the
    # rider/driver picker; null means "never chosen" — the client shows that
    # picker again. A real `photo_base64` always wins over this where set.
    avatar_emoji: str | None = None
    # Whether redeeming THIS user's invite code (as a driver) auto-accepts
    # the resulting request. Defaults to True (the original hardcoded
    # behavior) when never explicitly set — see `db.auto_accepts_invites`.
    auto_accept_invites: bool = True


class ProfileUpdate(BaseModel):
    owner: str
    first_name: str | None = None
    last_name: str | None = None
    age: int | None = None
    phone: str | None = None
    email: str | None = None
    license: str | None = None
    car_make: str | None = None
    car_model: str | None = None
    car_color: str | None = None
    car_plate: str | None = None
    photo_base64: str | None = None
    home_lat: float | None = None
    home_lng: float | None = None
    home_label: str | None = None
    bio: str | None = None
    neighborhood: str | None = None
    wants_rider: bool | None = None
    wants_driver: bool | None = None
    auto_accept_invites: bool | None = None
    avatar_emoji: str | None = None

    @field_validator("photo_base64")
    @classmethod
    def _cap_photo_size(cls, v: str | None) -> str | None:
        # The client already compresses (quality 0.3, cropped to a small
        # square) before sending, so a legitimate photo is a few hundred KB
        # of base64 at most — this is a backstop against a buggy/malicious
        # client bloating the database with an oversized blob, not a limit
        # anyone taking a normal profile photo should ever hit.
        if v is not None and len(v) > 4_000_000:
            raise ValueError("photo is too large")
        return v

    @field_validator("avatar_emoji")
    @classmethod
    def _cap_avatar_emoji(cls, v: str | None) -> str | None:
        # A single emoji is a few chars at most (even a ZWJ sequence stays
        # well under this). Cap it so a malicious/buggy client can't store a
        # huge string that bloats every response this profile appears in.
        # The client picks from a fixed emoji list; this is a server-side
        # backstop, paired with esc() in the map WebView (CarpoolMap) which
        # is the actual XSS defense — a short unescaped value would still be
        # injectable, so both matter.
        if v is not None and len(v) > 16:
            raise ValueError("avatar is invalid")
        return v


class ContactOut(BaseModel):
    """A carpool member's shareable contact card (shown only to co-members)."""

    id: str          # the member's trip/event id (how the app keys members)
    username: str | None = None
    first_name: str | None = None
    last_name: str | None = None
    phone: str | None = None
    email: str | None = None
    license: str | None = None
    car_make: str | None = None
    car_model: str | None = None
    car_color: str | None = None
    car_plate: str | None = None
    photo_base64: str | None = None
    avatar_emoji: str | None = None
    bio: str | None = None
    neighborhood: str | None = None
    rating_avg: float | None = None   # this person's average rating AS A DRIVER
    rating_count: int = 0
    home_lat: float | None = None     # so the viewer can see roughly how far away they are
    home_lng: float | None = None
    # The member's real home address text (what they typed/picked), so a
    # confirmed car-mate — especially the DRIVER — can actually read where to
    # pick them up. The Trip's own origin.label is always the generic "Home"
    # placeholder server-side; this comes straight from their profile.
    home_label: str | None = None


@app.post("/signup", response_model=AuthResponse)
def signup(req: AuthRequest) -> AuthResponse:
    """Create an account. The returned token (user id) owns that user's events."""
    username = req.username.strip()
    if len(username) < 2 or len(req.password) < 4:
        raise HTTPException(422, "username must be 2+ chars and password 4+ chars")
    uid = db.create_user(username, req.password)
    if uid is None:
        raise HTTPException(409, "that username is taken")
    return AuthResponse(token=uid, username=username)


@app.post("/login", response_model=AuthResponse)
def login(req: AuthRequest) -> AuthResponse:
    uid = db.verify_user(req.username.strip(), req.password)
    if uid is None:
        raise HTTPException(401, "invalid username or password")
    return AuthResponse(token=uid, username=req.username.strip())


@app.get("/health")
def health() -> dict[str, str]:
    """Liveness probe — cheap, no engine work. Handy for the app to ping."""
    return {"status": "ok"}


@app.delete("/account")
def delete_account(owner: str) -> dict[str, bool]:
    """Delete an account. Destructive and irreversible from the user's
    perspective — the client is expected to confirm first — but
    `db.delete_user` actually soft-deletes (blanks every profile field,
    blocks login) rather than removing the `users` row, so `get_username`
    keeps resolving for the other parties' chat history. Their group-event
    participations are marked LEFT first: the events themselves belong to
    everyone who joined and must survive, just without this family in the
    participant pool.
    """
    for ge in db.list_group_events_for_owner(owner):
        db.set_participant_status(ge["id"], owner, "left")
    if not db.delete_user(owner):
        raise HTTPException(404, "no such user")
    return {"deleted": True}


@app.get("/profile", response_model=Profile)
def get_profile(owner: str) -> Profile:
    """Read my account profile (contact details + saved home)."""
    prof = db.get_profile(owner)
    if prof is None:
        raise HTTPException(404, "no such user")
    return Profile(**prof)


@app.put("/profile", response_model=Profile)
def put_profile(body: ProfileUpdate) -> Profile:
    """Update my profile. Only provided fields change."""
    if db.get_profile(body.owner) is None:
        raise HTTPException(404, "no such user")
    db.update_profile(body.owner, body.model_dump(exclude={"owner"}, exclude_none=True))
    return Profile(**db.get_profile(body.owner))


# --- Friends -----------------------------------------------------------------
# A bidirectional relationship, invited via the same code/link mechanism as
# every other invite in this app (event, group). No matching logic keys off
# friendship directly — it's a faster way to find someone to invite to a group
# or event than typing/sharing a raw code.

class FriendOut(BaseModel):
    owner: str
    username: str | None = None


class FriendsResponse(BaseModel):
    friends: list[FriendOut]


class FriendInviteResponse(BaseModel):
    code: str


@app.post("/friends/invite", response_model=FriendInviteResponse)
def invite_friend(owner: str) -> FriendInviteResponse:
    """Mint a fresh, single-use invite code for `owner` to share."""
    if db.get_profile(owner) is None:
        raise HTTPException(404, "no such user")
    return FriendInviteResponse(code=db.create_friend_invite(owner))


class RedeemFriendBody(BaseModel):
    owner: str
    code: str


@app.post("/friends/redeem", response_model=FriendOut)
def redeem_friend(body: RedeemFriendBody) -> FriendOut:
    """Redeem someone else's friend invite code, becoming friends with them."""
    inviter = db.redeem_friend_invite(body.code.strip().upper(), body.owner)
    if inviter is None:
        raise HTTPException(404, "invalid invite code, or that's your own code")
    return FriendOut(owner=inviter, username=db.get_username(inviter))


@app.get("/friends", response_model=FriendsResponse)
def list_friends(owner: str) -> FriendsResponse:
    return FriendsResponse(
        friends=[FriendOut(owner=f, username=db.get_username(f)) for f in db.list_friends(owner)]
    )


@app.delete("/friends/{friend_owner}")
def remove_friend(friend_owner: str, owner: str) -> dict[str, bool]:
    return {"removed": db.remove_friendship(owner, friend_owner)}


# --- Groups --------------------------------------------------------------
# A persistent group of people, invited via a REUSABLE code/link (unlike a
# friend/event invite, joining a group does not consume its code — many
# people join the same group over time). Posting an event to a group and
# letting every member see/join it is built in phase 3 (group_events); this
# is just the group itself: create, join, list members, leave.

class GroupMemberOut(BaseModel):
    owner: str
    username: str | None = None
    role: str  # 'owner' | 'member' — group-admin status, not a carpool role


class GroupOut(BaseModel):
    id: str
    name: str
    owner: str  # the creator's owner id
    invite_code: str
    members: list[GroupMemberOut] = []


class GroupsResponse(BaseModel):
    groups: list[GroupOut]


def _group_out(row) -> GroupOut:
    members = [
        GroupMemberOut(owner=m["owner"], username=db.get_username(m["owner"]), role=m["role"])
        for m in db.group_members(row["id"])
    ]
    return GroupOut(id=row["id"], name=row["name"], owner=row["owner"], invite_code=row["invite_code"], members=members)


class CreateGroupBody(BaseModel):
    owner: str
    name: str


@app.post("/groups", response_model=GroupOut)
def create_group(body: CreateGroupBody) -> GroupOut:
    name = body.name.strip()
    if len(name) < 2:
        raise HTTPException(422, "group name must be 2+ characters")
    group_id = uuid4().hex
    db.create_group(body.owner, group_id, name)
    return _group_out(db.get_group(group_id))


@app.get("/groups", response_model=GroupsResponse)
def list_groups(owner: str) -> GroupsResponse:
    return GroupsResponse(groups=[_group_out(g) for g in db.list_groups_for_owner(owner)])


@app.get("/groups/{group_id}", response_model=GroupOut)
def get_group(group_id: str, owner: str) -> GroupOut:
    row = db.get_group(group_id)
    if row is None or not db.is_group_member(group_id, owner):
        raise HTTPException(404, "no such group for this owner")
    return _group_out(row)


class RedeemGroupBody(BaseModel):
    owner: str
    code: str


@app.post("/groups/redeem", response_model=GroupOut)
def redeem_group(body: RedeemGroupBody) -> GroupOut:
    """Join a group via its invite code — reusable, unlike a friend/event
    code, so this never consumes it (see db.add_group_member)."""
    row = db.get_group_by_invite_code(body.code.strip().upper())
    if row is None:
        raise HTTPException(404, "invalid invite code")
    db.add_group_member(row["id"], body.owner)
    return _group_out(row)


@app.delete("/groups/{group_id}/members/{member_owner}")
def remove_group_member(group_id: str, member_owner: str, owner: str) -> dict[str, bool]:
    """Leave a group (member_owner == owner) or, if you're calling this on
    someone else, only the group's owner may remove another member."""
    row = db.get_group(group_id)
    if row is None:
        raise HTTPException(404, "no such group")
    if member_owner != owner and row["owner"] != owner:
        raise HTTPException(403, "only the group owner can remove another member")
    return {"removed": db.remove_group_member(group_id, member_owner)}


# --- Group events + participants ------------------------------------------
# The shared spine (one destination + shared windows) plus one row per person
# who's joined it. Unlike a plain event's single pre-declared Trip+role, NO
# participant declares "I'm a driver" or "I'm a rider" here — each just
# submits their own origin, preferred windows, and whether they COULD drive.
# Deciding who actually drives is phase 4 (a solver reusing matcher.py's
# feasibility math); this layer is pure data: create/join/leave/opt-in.

class ParticipantIn(BaseModel):
    """What one person brings to a group event — never a pre-declared role,
    just their own constraints, as SINGLE times (the solver derives the
    interval windows): `out_earliest_leave` = the earliest they can leave
    home (required to join the outbound leg), `ret_home_by` = when they must
    be home (required to join the return leg). Cross-field checks live in
    `_validate_participant`, not here, so errors can name the problem.
    Driving is per LEG — one family may be able to take everyone there but
    not back. `ret_destination` = where they're dropped off coming back;
    None = same as their origin."""

    origin: Location
    out_earliest_leave: datetime | None = None
    ret_home_by: datetime | None = None
    ret_destination: Location | None = None
    can_drive_out: bool = False
    prefers_drive_out: bool = False
    can_drive_ret: bool = False
    prefers_drive_ret: bool = False
    seats: int = Field(1, ge=1)
    share_ok: bool = True
    join_outbound: bool = True
    join_return: bool = True


class ParticipantOut(BaseModel):
    id: str
    owner: str
    username: str | None = None
    origin: Location
    out_earliest_leave: datetime | None = None
    ret_home_by: datetime | None = None
    ret_destination: Location | None = None  # None = dropped at their origin
    can_drive_out: bool
    prefers_drive_out: bool
    can_drive_ret: bool
    prefers_drive_ret: bool
    seats: int
    share_ok: bool
    join_outbound: bool
    join_return: bool
    status: str  # 'joined' | 'left'


class AvailabilityOut(BaseModel):
    """One family's per-date drive answer — see occurrence_availability."""

    owner: str
    occ_date: str
    state: str  # 'yes' | 'no' | 'unsure'


class ExceptionOut(BaseModel):
    """One family's per-date drop-out — see occurrence_exceptions."""

    owner: str
    occ_date: str
    leg: str  # 'outbound' | 'return' | 'both'


class GroupEventOut(BaseModel):
    id: str
    group_id: str | None = None
    owner: str  # the creator's owner id
    title: str | None = None
    destination: Location
    days: list[int]
    two_way: bool
    out_arrive_by: datetime                 # the single shared "be there by" time
    ret_leave_at: datetime | None = None    # when the event lets out (two_way only)
    invite_code: str
    # False when this event was posted to a group the viewer belongs to but
    # they haven't joined (yet) — the client renders those as invitations.
    joined: bool = True
    participants: list[ParticipantOut] = []
    # Every per-date drive answer and drop-out on this event — shipped with
    # the payload so the client renders its occurrence calendar (and the
    # "can you drive tomorrow?" prompt) without any new polling.
    availability: list[AvailabilityOut] = []
    exceptions: list[ExceptionOut] = []


class GroupEventsResponse(BaseModel):
    group_events: list[GroupEventOut]


def _participant_out(row) -> ParticipantOut:
    ret_destination = None
    if row["ret_dest_lat"] is not None and row["ret_dest_lng"] is not None:
        ret_destination = Location(
            lat=row["ret_dest_lat"], lng=row["ret_dest_lng"], label=row["ret_dest_label"] or ""
        )
    return ParticipantOut(
        id=row["id"], owner=row["owner"], username=db.get_username(row["owner"]),
        origin=Location(lat=row["origin_lat"], lng=row["origin_lng"], label=row["origin_label"] or ""),
        out_earliest_leave=row["out_earliest_leave"], ret_home_by=row["ret_home_by"],
        ret_destination=ret_destination,
        can_drive_out=bool(row["can_drive_out"]), prefers_drive_out=bool(row["prefers_drive_out"]),
        can_drive_ret=bool(row["can_drive_ret"]), prefers_drive_ret=bool(row["prefers_drive_ret"]),
        seats=row["seats"], share_ok=bool(row["share_ok"]),
        join_outbound=bool(row["join_outbound"]), join_return=bool(row["join_return"]),
        status=row["status"],
    )


def _group_event_out(row, joined: bool = True) -> GroupEventOut:
    return GroupEventOut(
        id=row["id"], group_id=row["group_id"], owner=row["owner"], title=row["title"],
        destination=Location(lat=row["dest_lat"], lng=row["dest_lng"], label=row["dest_label"] or ""),
        days=json.loads(row["days"]), two_way=bool(row["two_way"]),
        out_arrive_by=row["out_arrive_by"], ret_leave_at=row["ret_leave_at"],
        invite_code=row["invite_code"], joined=joined,
        participants=[_participant_out(p) for p in db.list_participants(row["id"])],
        availability=[
            AvailabilityOut(owner=a["owner"], occ_date=a["occ_date"], state=a["state"])
            for a in db.list_availability(row["id"])
        ],
        exceptions=[
            ExceptionOut(owner=x["owner"], occ_date=x["occ_date"], leg=x["leg"])
            for x in db.list_exceptions(row["id"])
        ],
    )


def _validate_participant(body: ParticipantIn, ge_row_or_body) -> None:
    """The cross-field checks a bare Pydantic model can't express on its
    own: each leg you join needs its single time, the times must leave real
    room against the event's shared anchors, and you can't join a return leg
    the event itself doesn't have. `ge_row_or_body` is anything exposing
    `two_way` / `out_arrive_by` / `ret_leave_at` (a db row or the create
    body). Volunteering implies ability: prefers_drive_X forces can_drive_X
    (normalized in place rather than rejected — the UI's single "Volunteer"
    button sets both intents at once)."""
    two_way = bool(ge_row_or_body["two_way"] if not isinstance(ge_row_or_body, BaseModel) else ge_row_or_body.two_way)
    if isinstance(ge_row_or_body, BaseModel):
        out_arrive_by = ge_row_or_body.out_arrive_by
        ret_leave_at = ge_row_or_body.ret_leave_at
    else:
        out_arrive_by = datetime.fromisoformat(ge_row_or_body["out_arrive_by"])
        ret_leave_at = (
            datetime.fromisoformat(ge_row_or_body["ret_leave_at"]) if ge_row_or_body["ret_leave_at"] else None
        )
    if body.prefers_drive_out:
        body.can_drive_out = True
    if body.prefers_drive_ret:
        body.can_drive_ret = True
    if not body.join_outbound and not body.join_return:
        raise HTTPException(422, "join at least one of outbound or return")
    if body.join_outbound:
        if body.out_earliest_leave is None:
            raise HTTPException(422, "out_earliest_leave is required to join the outbound leg")
        if body.out_earliest_leave >= out_arrive_by:
            raise HTTPException(
                422, "your earliest leave time must be before the event's arrive-by time"
            )
    if body.join_return:
        if not two_way:
            raise HTTPException(422, "this event has no return leg to join")
        if body.ret_home_by is None:
            raise HTTPException(422, "ret_home_by is required to join the return leg")
        if ret_leave_at is not None and ret_leave_at >= body.ret_home_by:
            raise HTTPException(
                422, "your be-home-by time must be after the event's leave-at time"
            )


def _participant_fields(body: ParticipantIn) -> dict:
    return {
        "origin_lat": body.origin.lat, "origin_lng": body.origin.lng, "origin_label": body.origin.label,
        "out_earliest_leave": body.out_earliest_leave.isoformat() if body.out_earliest_leave else None,
        "ret_home_by": body.ret_home_by.isoformat() if body.ret_home_by else None,
        "ret_dest_lat": body.ret_destination.lat if body.ret_destination else None,
        "ret_dest_lng": body.ret_destination.lng if body.ret_destination else None,
        "ret_dest_label": body.ret_destination.label if body.ret_destination else None,
        "can_drive_out": int(body.can_drive_out), "prefers_drive_out": int(body.prefers_drive_out),
        "can_drive_ret": int(body.can_drive_ret), "prefers_drive_ret": int(body.prefers_drive_ret),
        "seats": body.seats, "share_ok": int(body.share_ok),
        "join_outbound": int(body.join_outbound), "join_return": int(body.join_return),
    }


class CreateGroupEventBody(BaseModel):
    owner: str
    group_id: str | None = None
    title: str | None = None
    destination: Location
    days: list[int] = []
    two_way: bool = False
    out_arrive_by: datetime                 # the single shared "be there by" time
    ret_leave_at: datetime | None = None    # when the event lets out (two_way only)
    participant: ParticipantIn  # the creator's own origin/times/can-drive


@app.post("/group-events", response_model=GroupEventOut)
def create_group_event(body: CreateGroupEventBody) -> GroupEventOut:
    if body.group_id is not None and not db.is_group_member(body.group_id, body.owner):
        raise HTTPException(403, "you must be a member of this group to post an event to it")
    if body.two_way and body.ret_leave_at is None:
        raise HTTPException(422, "ret_leave_at is required for a two-way event")
    _validate_participant(body.participant, body)
    group_event_id = uuid4().hex
    db.create_group_event(
        body.owner, group_event_id, body.group_id, body.title,
        body.destination.lat, body.destination.lng, body.destination.label, body.days,
        body.two_way, body.out_arrive_by.isoformat(),
        body.ret_leave_at.isoformat() if body.ret_leave_at else None,
        _participant_fields(body.participant),
    )
    row = db.get_group_event(group_event_id)
    _auto_solve(row)
    return _group_event_out(row)


@app.get("/group-events", response_model=GroupEventsResponse)
def list_group_events(owner: str) -> GroupEventsResponse:
    return GroupEventsResponse(group_events=[
        _group_event_out(g, joined=bool(g["joined"])) for g in db.list_group_events_for_owner(owner)
    ])


class EventInviteOut(BaseModel):
    """One pending invite in the invitee's inbox — carries the FULL event so
    they can preview what they'd be joining before entering their own
    participation (same show-before-committing idea as the code-redeem
    preview)."""

    from_owner: str
    from_username: str | None = None
    group_event: GroupEventOut


class EventInvitesResponse(BaseModel):
    invites: list[EventInviteOut]


# NOTE: declared BEFORE GET /group-events/{group_event_id}, or FastAPI would
# capture the literal path segment "invites" as an event id.
@app.get("/group-events/invites", response_model=EventInvitesResponse)
def list_event_invites(owner: str) -> EventInvitesResponse:
    """Event invites waiting on MY decision, each with a full event preview."""
    invites = []
    for row in db.list_event_invites_for(owner):
        ge_row = db.get_group_event(row["group_event_id"])
        if ge_row is None:
            continue  # the event vanished — nothing to accept anymore
        invites.append(EventInviteOut(
            from_owner=row["from_owner"], from_username=db.get_username(row["from_owner"]),
            group_event=_group_event_out(ge_row),
        ))
    return EventInvitesResponse(invites=invites)


@app.get("/group-events/{group_event_id}", response_model=GroupEventOut)
def get_group_event(group_event_id: str, owner: str) -> GroupEventOut:
    row = db.get_group_event(group_event_id)
    if row is None:
        raise HTTPException(404, "no such group event for this owner")
    participant = db.get_participant(group_event_id, owner)
    if participant is not None and participant["status"] == "joined":
        return _group_event_out(row, joined=True)
    # Not (currently) a participant — a member of the event's group may
    # still PREVIEW it (that's how they decide whether to join the
    # group-posted plan). Everyone else: not yours to see.
    if row["group_id"] is not None and db.is_group_member(row["group_id"], owner):
        return _group_event_out(row, joined=False)
    raise HTTPException(404, "no such group event for this owner")


@app.delete("/group-events/{group_event_id}")
def delete_group_event(group_event_id: str, owner: str) -> dict[str, bool]:
    """Remove an event entirely — creator only. Everything hanging off it
    (participants, assignments, per-date answers, pending invites) goes
    with it; other families simply see it disappear."""
    row = db.get_group_event(group_event_id)
    if row is None:
        raise HTTPException(404, "no such group event")
    if row["owner"] != owner:
        raise HTTPException(403, "only the event's creator can delete it")
    return {"deleted": db.delete_group_event(group_event_id)}


class RedeemGroupEventBody(BaseModel):
    owner: str
    code: str
    participant: ParticipantIn


@app.post("/group-events/redeem", response_model=GroupEventOut)
def redeem_group_event(body: RedeemGroupEventBody) -> GroupEventOut:
    """Join a group event via its invite code — joining as a PARTICIPANT
    (own origin/times/can-drive); the solver decides who drives later."""
    row = db.get_group_event_by_invite_code(body.code.strip().upper())
    if row is None:
        raise HTTPException(404, "invalid invite code")
    _validate_participant(body.participant, row)
    db.upsert_participant(row["id"], body.owner, _participant_fields(body.participant))
    _auto_solve(row)
    return _group_event_out(row)


class JoinGroupEventBody(BaseModel):
    owner: str
    participant: ParticipantIn


@app.post("/group-events/{group_event_id}/join", response_model=GroupEventOut)
def join_group_event(group_event_id: str, body: JoinGroupEventBody) -> GroupEventOut:
    """Join a group event you can already see because you're a member of its
    group — no code needed, membership IS the authorization."""
    row = db.get_group_event(group_event_id)
    if row is None:
        raise HTTPException(404, "no such group event")
    if row["group_id"] is None or not db.is_group_member(row["group_id"], body.owner):
        raise HTTPException(403, "you must be a member of this event's group to join it")
    _validate_participant(body.participant, row)
    db.upsert_participant(group_event_id, body.owner, _participant_fields(body.participant))
    _auto_solve(row)
    return _group_event_out(row)


@app.patch("/group-events/{group_event_id}/participation", response_model=GroupEventOut)
def update_participation(group_event_id: str, body: JoinGroupEventBody) -> GroupEventOut:
    """Change your OWN join — different windows, can_drive, seats, or which
    leg(s) you're in. Rejects anyone not an ACTIVE participant (use join/
    redeem first) — otherwise this would silently reactivate someone who
    explicitly left as a side effect of what looks like a plain edit."""
    row = db.get_group_event(group_event_id)
    participant = db.get_participant(group_event_id, body.owner)
    if row is None:
        raise HTTPException(404, "no such group event")
    if participant is None or participant["status"] != "joined":
        raise HTTPException(404, "you haven't joined this event yet")
    _validate_participant(body.participant, row)
    db.upsert_participant(group_event_id, body.owner, _participant_fields(body.participant))
    _auto_solve(row)
    return _group_event_out(row)


class LeaveGroupEventBody(BaseModel):
    owner: str


@app.post("/group-events/{group_event_id}/leave")
def leave_group_event(group_event_id: str, body: LeaveGroupEventBody) -> dict[str, bool]:
    left = db.set_participant_status(group_event_id, body.owner, "left")
    if left:
        row = db.get_group_event(group_event_id)
        if row is not None:
            _auto_solve(row)
    return {"left": left}


class VolunteerBody(BaseModel):
    owner: str
    leg: str              # 'outbound' | 'return'
    volunteering: bool    # True = raise your hand; False = lower it


@app.post("/group-events/{group_event_id}/volunteer", response_model=GroupEventOut)
def volunteer_to_drive(group_event_id: str, body: VolunteerBody) -> GroupEventOut:
    """Raise (or lower) your hand to drive one leg. Volunteering implies
    ability — it also switches on that leg's can-drive. The assignment
    re-runs immediately; the solver honors an explicit preference outright
    (see group_matcher's policy), so a volunteer with a workable schedule
    becomes the driver."""
    if body.leg not in ("outbound", "return"):
        raise HTTPException(422, "leg must be 'outbound' or 'return'")
    row = db.get_group_event(group_event_id)
    participant = db.get_participant(group_event_id, body.owner)
    if row is None or participant is None or participant["status"] != "joined":
        raise HTTPException(404, "no such group event for this owner")
    if body.leg == "return" and not row["two_way"]:
        raise HTTPException(422, "this event has no return leg")
    fields = {}
    if body.leg == "outbound":
        fields["prefers_drive_out"] = int(body.volunteering)
        if body.volunteering:
            fields["can_drive_out"] = 1
    else:
        fields["prefers_drive_ret"] = int(body.volunteering)
        if body.volunteering:
            fields["can_drive_ret"] = 1
    db.upsert_participant(group_event_id, body.owner, fields)
    _auto_solve(row)
    return _group_event_out(row)


class InviteToEventBody(BaseModel):
    owner: str
    to_owners: list[str]  # friends to invite


@app.post("/group-events/{group_event_id}/invite")
def invite_friends_to_event(group_event_id: str, body: InviteToEventBody) -> dict[str, int]:
    """Share an event straight to chosen FRIENDS — each gets a pending invite
    they can preview and accept with their own participation (no code to
    type). Only a joined participant may invite, and only their friends."""
    ge_row = db.get_group_event(group_event_id)
    participant = db.get_participant(group_event_id, body.owner)
    if ge_row is None or participant is None or participant["status"] != "joined":
        raise HTTPException(404, "no such group event for this owner")
    for to in body.to_owners:
        if not db.are_friends(body.owner, to):
            raise HTTPException(403, f"you can only invite friends (not {db.get_username(to) or 'that account'})")
    for to in body.to_owners:
        db.create_event_invite(group_event_id, body.owner, to)
    return {"invited": len(body.to_owners)}


class RespondEventInviteBody(BaseModel):
    owner: str
    decision: str                          # 'accept' | 'decline'
    participant: ParticipantIn | None = None  # required on accept


@app.post("/group-events/{group_event_id}/invite/respond", response_model=GroupEventOut | None)
def respond_event_invite(group_event_id: str, body: RespondEventInviteBody) -> GroupEventOut | None:
    """Decide a pending event invite. Accepting requires the invitee's own
    participation (origin/windows/can-drive) and joins them exactly like
    redeeming a code — the invite row is the authorization instead of the
    code. Declining just clears it from the inbox (re-invitable later)."""
    if body.decision not in ("accept", "decline"):
        raise HTTPException(422, "decision must be 'accept' or 'decline'")
    invite = db.get_event_invite(group_event_id, body.owner)
    if invite is None or invite["status"] != "pending":
        raise HTTPException(404, "no pending invite to this event for this owner")
    if body.decision == "decline":
        db.set_event_invite_status(group_event_id, body.owner, "declined")
        return None
    if body.participant is None:
        raise HTTPException(422, "accepting requires your participation details")
    row = db.get_group_event(group_event_id)
    if row is None:
        raise HTTPException(404, "this event no longer exists")
    _validate_participant(body.participant, row)
    db.upsert_participant(group_event_id, body.owner, _participant_fields(body.participant))
    db.set_event_invite_status(group_event_id, body.owner, "accepted")
    _auto_solve(row)
    return _group_event_out(row)


# --- Propose-then-confirm: role-as-output solver ----------------------------
# See app/group_matcher.py for the actual "who drives" algorithm — this layer
# turns a group event's live participant rows into the synthetic Trips it
# needs, persists whatever it decides as a new "generation" (see
# db.create_assignment_generation), and lets each affected person accept or
# decline their own row. Nobody's role is ever chosen up front by a person;
# it's always this solver's output.

# How long after the event's shared "leave there at" the return boarding can
# still happen — everyone boards together when the event lets out, with a
# little slack for gathering the group. Too tight and a chained multi-drop
# return could go infeasible; this is the knob (see _leg_participants).
RET_PICKUP_TOLERANCE_MIN = 15


def _excepted_owners(group_event_id: str, occ_date: str | None, leg: str) -> frozenset[str]:
    """Who's dropped out ENTIRELY for this one date (not just as a driver
    candidate) — a 'both'-leg exception applies to either leg's solve.
    Empty when `occ_date` is None: the series-wide default proposal isn't
    tied to any real calendar date, so per-date drop-outs don't apply to it."""
    if occ_date is None:
        return frozenset()
    return frozenset(
        row["owner"] for row in db.exceptions_for_date(group_event_id, occ_date)
        if row["leg"] in (leg, "both")
    )


def _availability_map(group_event_id: str, occ_date: str | None) -> dict[str, str]:
    """owner -> per-date drive answer for the occurrence being solved. Empty
    when `occ_date` is None — the series-wide default proposal isn't tied to
    any real date, so per-date answers don't apply (same stance as
    `_excepted_owners`)."""
    if occ_date is None:
        return {}
    return {row["owner"]: row["state"] for row in db.availability_for_date(group_event_id, occ_date)}


def _leg_participants(
    ge_row, leg: str, exclude_as_driver: frozenset[str] = frozenset(), exclude_entirely: frozenset[str] = frozenset(),
    availability: dict[str, str] | None = None,
) -> tuple[list[LegParticipant], dict[str, str]]:
    """Build this leg's synthetic Trips from the event's live participant
    rows. Returns (participants, trip_id -> owner) — the id map is needed
    because `Trip.id` is the participant row's own id (a stable per-person
    per-event key), not their account owner id, and the solver's output
    (`LegCar.carpool.riders`) only carries Trips.

    `availability` maps owner -> per-date answer ('yes'|'no'|'unsure') for
    the occurrence being solved. It overrides the leg's static can-drive
    flag: 'no'/'unsure' means don't count on them driving that day (unsure
    IS a no for planning purposes — the day-before prompt exists to firm it
    up); 'yes' promotes even a statically-can't-drive family for that date.

    People enter SINGLE times; the interval windows the solver needs are
    derived here:
      outbound: pickup = [my earliest leave, arrive-by],
                arrival = [my earliest leave, arrive-by]
                (arrival.earliest only needs to satisfy the model validators;
                early arrival never binds anyway — Assumption 2);
      return:   pickup = [leave-at, leave-at + RET_PICKUP_TOLERANCE_MIN]
                (everyone boards when the event lets out, with a little slack
                for gathering the group),
                arrival = [leave-at, my be-home-by],
                destination = my return drop-off if set, else my origin.
    """
    dest = Location(lat=ge_row["dest_lat"], lng=ge_row["dest_lng"], label=ge_row["dest_label"] or "")
    out: list[LegParticipant] = []
    id_to_owner: dict[str, str] = {}
    for row in db.list_participants(ge_row["id"], status="joined"):
        if row["owner"] in exclude_entirely:
            continue  # dropped out of this specific date — not a candidate at all, driver or rider
        origin = Location(lat=row["origin_lat"], lng=row["origin_lng"], label=row["origin_label"] or "")
        family = db.get_username(row["owner"]) or row["owner"]
        if leg == "outbound":
            if not row["join_outbound"]:
                continue
            arrive_by = ge_row["out_arrive_by"]
            trip = Trip(
                id=row["id"], family=family, role=Role.RIDER, origin=origin, destination=dest,
                pickup=TimeWindow(earliest=row["out_earliest_leave"], latest=arrive_by),
                arrival=TimeWindow(earliest=row["out_earliest_leave"], latest=arrive_by),
                seats=row["seats"], share_ok=bool(row["share_ok"]),
            )
            leg_can = bool(row["can_drive_out"])
            leg_prefers = bool(row["prefers_drive_out"])
        else:
            if not row["join_return"]:
                continue
            home = origin
            if row["ret_dest_lat"] is not None and row["ret_dest_lng"] is not None:
                home = Location(
                    lat=row["ret_dest_lat"], lng=row["ret_dest_lng"], label=row["ret_dest_label"] or ""
                )
            leave_at = datetime.fromisoformat(ge_row["ret_leave_at"])
            trip = Trip(
                id=row["id"], family=family, role=Role.RIDER, origin=dest, destination=home,
                pickup=TimeWindow(
                    earliest=leave_at,
                    latest=leave_at + timedelta(minutes=RET_PICKUP_TOLERANCE_MIN),
                ),
                arrival=TimeWindow(earliest=leave_at, latest=row["ret_home_by"]),
                seats=row["seats"], share_ok=bool(row["share_ok"]),
            )
            leg_can = bool(row["can_drive_ret"])
            leg_prefers = bool(row["prefers_drive_ret"])
        id_to_owner[trip.id] = row["owner"]
        state = (availability or {}).get(row["owner"])
        if state == "yes":
            can_drive = True
        elif state in ("no", "unsure"):
            can_drive = False
        else:
            can_drive = leg_can
        out.append(LegParticipant(
            owner=row["owner"], trip=trip,
            can_drive=can_drive and row["owner"] not in exclude_as_driver,
            prefers_to_drive=can_drive and leg_prefers and row["owner"] not in exclude_as_driver,
        ))
    return out, id_to_owner


class ProposedMemberOut(BaseModel):
    owner: str
    username: str | None = None
    seat_role: str    # 'driver' | 'rider' — the solver's OUTPUT
    pickup_order: int | None = None
    response: str     # 'pending' | 'accepted' | 'declined'


class ProposedCarOut(BaseModel):
    id: str  # the assignment id — respond to it via POST /assignments/{id}/respond
    driver_owner: str
    members: list[ProposedMemberOut]
    # None only when re-viewing (GET .../assignments) a stale proposal whose
    # manifest is no longer feasible given someone's CURRENT data — a fresh
    # POST .../propose always returns a real Carpool here.
    carpool: Carpool | None = None


class ProposedLegOut(BaseModel):
    generation: int
    cars: list[ProposedCarOut] = []
    unmatched_owners: list[str] = []  # joined this leg, but nobody could carry them and they can't drive


def _persisted_leg_structure(group_event_id: str, leg: str, occ_date: str | None):
    """The latest persisted generation's shape, as a comparable value:
    who drives, who sits where, in what order. None when never solved."""
    generation = db.latest_generation(group_event_id, leg, occ_date)
    if generation == 0:
        return None
    struct = []
    for a_row in db.get_assignments(group_event_id, leg, occ_date, generation):
        members = tuple(sorted(
            (m["owner"], m["seat_role"], m["pickup_order"] if m["pickup_order"] is not None else -1)
            for m in db.assignment_members(a_row["id"])
        ))
        struct.append((a_row["driver_owner"], members))
    return tuple(sorted(struct))


def _cars_structure(cars_for_db) -> tuple:
    return tuple(sorted(
        (
            car["driver_owner"],
            tuple(sorted(
                (m["owner"], m["seat_role"], m["pickup_order"] if m["pickup_order"] is not None else -1)
                for m in car["members"]
            )),
        )
        for car in cars_for_db
    ))


def _solve_and_persist_leg(
    ge_row, leg: str, occ_date: str | None, exclude_as_driver: frozenset[str] = frozenset()
) -> ProposedLegOut | None:
    """None means nobody's even joined this leg (once occurrence exceptions
    for `occ_date`, if any, are excluded) — nothing to propose."""
    exclude_entirely = _excepted_owners(ge_row["id"], occ_date, leg)
    availability = _availability_map(ge_row["id"], occ_date)
    participants, id_to_owner = _leg_participants(
        ge_row, leg, exclude_as_driver, exclude_entirely, availability
    )
    if not participants:
        return None
    # Return legs are the dropoff model: everyone boards together at the
    # event, each family is dropped at their OWN home.
    mode = "dropoff" if leg == "return" else "pickup"
    result = assign_roles(_router, participants, mode)
    cars_for_db = [
        {
            "driver_owner": car.driver_owner,
            "members": [{"owner": car.driver_owner, "seat_role": "driver", "pickup_order": None}] + [
                {"owner": id_to_owner[r.id], "seat_role": "rider", "pickup_order": idx}
                for idx, r in enumerate(car.carpool.riders)
            ],
        }
        for car in result.cars
    ]
    # Churn guard: with assignment now re-run automatically on every edit,
    # persisting a fresh generation each time would wipe everyone's
    # accept/decline responses even when NOTHING about the plan changed.
    # If the solved shape is identical to what's already persisted, keep the
    # existing generation (and everyone's answers) and just view it.
    if _cars_structure(cars_for_db) == _persisted_leg_structure(ge_row["id"], leg, occ_date):
        existing = _leg_out_from_latest_generation(ge_row, leg, occ_date)
        if existing is not None:
            existing.unmatched_owners = result.unmatched_owners
            return existing
    generation = db.create_assignment_generation(ge_row["id"], leg, occ_date, cars_for_db)
    assignment_rows = db.get_assignments(ge_row["id"], leg, occ_date, generation)
    cars_out = []
    for a_row, car in zip(assignment_rows, result.cars):
        member_rows = db.assignment_members(a_row["id"])
        cars_out.append(ProposedCarOut(
            id=a_row["id"], driver_owner=car.driver_owner, carpool=car.carpool,
            members=[
                ProposedMemberOut(
                    owner=m["owner"], username=db.get_username(m["owner"]),
                    seat_role=m["seat_role"], pickup_order=m["pickup_order"], response=m["response"],
                )
                for m in member_rows
            ],
        ))
    return ProposedLegOut(generation=generation, cars=cars_out, unmatched_owners=result.unmatched_owners)


class ProposeGroupEventBody(BaseModel):
    owner: str
    occ_date: str | None = None  # None = the series-wide default proposal


class ProposeGroupEventResponse(BaseModel):
    outbound: ProposedLegOut | None = None
    return_leg: ProposedLegOut | None = None


def _auto_solve(ge_row) -> None:
    """Re-run assignment after ANY participant-shaped change (join, leave,
    edit, volunteer, invite-accept) — the app decides who drives, nobody
    pushes a button. Solves the series-wide default for each leg, then every
    specific date that has its own answers (skips or availability), since
    those are the only dates whose outcome can differ from the default.

    Deliberately non-fatal: joining an event must never 5xx because the
    solver found nothing workable — "no feasible plan" persists as an empty
    proposal, and a genuine solver error just leaves the previous plan in
    place. O(participants² · legs · dates-with-overrides) per write with
    in-process routing — fine at this app's scale.
    """
    try:
        _solve_and_persist_leg(ge_row, "outbound", None)
        if ge_row["two_way"]:
            _solve_and_persist_leg(ge_row, "return", None)
        dates = {r["occ_date"] for r in db.list_exceptions(ge_row["id"])}
        dates |= {r["occ_date"] for r in db.list_availability(ge_row["id"])}
        for occ_date in sorted(dates):
            _solve_and_persist_leg(ge_row, "outbound", occ_date)
            if ge_row["two_way"]:
                _solve_and_persist_leg(ge_row, "return", occ_date)
    except Exception:  # noqa: BLE001 — see docstring
        pass


@app.post("/group-events/{group_event_id}/propose", response_model=ProposeGroupEventResponse)
def propose_group_event(group_event_id: str, body: ProposeGroupEventBody) -> ProposeGroupEventResponse:
    ge_row = db.get_group_event(group_event_id)
    participant = db.get_participant(group_event_id, body.owner)
    if ge_row is None or participant is None or participant["status"] != "joined":
        raise HTTPException(404, "no such group event for this owner")
    try:
        outbound = _solve_and_persist_leg(ge_row, "outbound", body.occ_date)
        return_leg = _solve_and_persist_leg(ge_row, "return", body.occ_date) if ge_row["two_way"] else None
    except ValueError as e:
        # A participant's own numbers don't form a sane window (e.g. arrival
        # before pickup) — a data problem on one person's join, not a server
        # error. Surfaced as a normal rejected request, not a 500.
        raise HTTPException(422, f"can't propose: {e}") from e
    return ProposeGroupEventResponse(outbound=outbound, return_leg=return_leg)


def _leg_out_from_latest_generation(ge_row, leg: str, occ_date: str | None) -> ProposedLegOut | None:
    """View the CURRENT (latest) proposal for a leg without re-running the
    solver — rebuilds each car's route/timeline fresh from live participant
    data (so times/ETAs stay accurate even between propose calls), but keeps
    the already-decided driver/rider/order and everyone's accept/decline
    exactly as persisted. None if nobody's proposed this leg at all yet.

    A specific `occ_date` with no date-specific override of its own (nobody
    on THIS leg skipped THIS date) falls back to the series-wide default —
    without this, asking "what does the return leg look like on the 12th"
    when only the outbound leg has ever been touched for that date would
    wrongly come back empty instead of showing the still-applicable default.
    """
    generation = db.latest_generation(ge_row["id"], leg, occ_date)
    if generation == 0 and occ_date is not None:
        occ_date = None
        generation = db.latest_generation(ge_row["id"], leg, occ_date)
    if generation == 0:
        return None
    assignment_rows = db.get_assignments(ge_row["id"], leg, occ_date, generation)
    participants, _ = _leg_participants(ge_row, leg)
    trip_by_owner = {p.owner: p.trip for p in participants}
    cars_out = []
    for a_row in assignment_rows:
        member_rows = db.assignment_members(a_row["id"])
        driver_trip = trip_by_owner.get(a_row["driver_owner"])
        rider_trips = [
            trip_by_owner[m["owner"]] for m in member_rows
            if m["seat_role"] == "rider" and m["owner"] in trip_by_owner
        ]
        carpool = None
        if driver_trip is not None:
            # Same mode split as _solve_and_persist_leg — a return leg's car
            # must be rebuilt with the dropoff math or this stale-view path
            # would silently render it as carpool=None.
            mode = "dropoff" if leg == "return" else "pickup"
            feas = feasible_dropoff_schedule if mode == "dropoff" else feasible_schedule
            timeline_fn = build_dropoff_timeline if mode == "dropoff" else build_timeline
            sched = feas(_router, driver_trip, rider_trips)
            if sched is not None:
                carpool = Carpool(
                    driver=driver_trip, riders=rider_trips, leg_mode=mode,
                    total_detour_minutes=sched.detour_minutes, estimated_arrival=sched.arrival_if_earliest,
                    estimated_arrival_latest=sched.arrival_if_earliest
                    + timedelta(minutes=GRACE_MINUTES_PER_PICKUP * len(rider_trips)),
                    timeline=timeline_fn(_router, driver_trip, rider_trips, sched.earliest_departure),
                )
        cars_out.append(ProposedCarOut(
            id=a_row["id"], driver_owner=a_row["driver_owner"], carpool=carpool,
            members=[
                ProposedMemberOut(
                    owner=m["owner"], username=db.get_username(m["owner"]),
                    seat_role=m["seat_role"], pickup_order=m["pickup_order"], response=m["response"],
                )
                for m in member_rows
            ],
        ))
    return ProposedLegOut(generation=generation, cars=cars_out, unmatched_owners=[])


@app.get("/group-events/{group_event_id}/assignments", response_model=ProposeGroupEventResponse)
def get_group_event_assignments(group_event_id: str, owner: str, occ_date: str | None = None) -> ProposeGroupEventResponse:
    """View the current proposal(s) without triggering a fresh solve — e.g.
    to open the review screen, or after a poll tick. `occ_date` views a
    specific date's override (see .../skip) instead of the series default."""
    ge_row = db.get_group_event(group_event_id)
    participant = db.get_participant(group_event_id, owner)
    if ge_row is None or participant is None or participant["status"] != "joined":
        raise HTTPException(404, "no such group event for this owner")
    return ProposeGroupEventResponse(
        outbound=_leg_out_from_latest_generation(ge_row, "outbound", occ_date),
        return_leg=_leg_out_from_latest_generation(ge_row, "return", occ_date) if ge_row["two_way"] else None,
    )


class RespondAssignmentBody(BaseModel):
    owner: str
    decision: str  # 'accept' | 'decline'


@app.post("/assignments/{assignment_id}/respond", response_model=ProposedLegOut | None)
def respond_assignment(assignment_id: str, body: RespondAssignmentBody) -> ProposedLegOut | None:
    """Accept or decline YOUR OWN row in a proposed car. Declining a proposed
    DRIVER role re-proposes that same leg/occurrence immediately, excluding
    you as a driver candidate this time (you can still end up a rider) —
    otherwise the group would be stuck on a driver who already said no with
    no path forward. Declining a rider role just records it; nothing about
    the assignment forces you to be reconsidered automatically.
    """
    if body.decision not in ("accept", "decline"):
        raise HTTPException(422, "decision must be 'accept' or 'decline'")
    assignment = db.get_assignment(assignment_id)
    if assignment is None:
        raise HTTPException(404, "no such assignment")
    member = db.get_assignment_member(assignment_id, body.owner)
    if member is None:
        raise HTTPException(404, "this assignment doesn't include you")
    status = "accepted" if body.decision == "accept" else "declined"
    db.set_assignment_member_response(assignment_id, body.owner, status)

    if status == "declined" and member["seat_role"] == "driver":
        ge_row = db.get_group_event(assignment["group_event_id"])
        if ge_row is not None:
            return _solve_and_persist_leg(
                ge_row, assignment["leg"], assignment["occ_date"], exclude_as_driver=frozenset({body.owner}),
            )
    return None


# --- Per-occurrence drop-out (skip a single date) ---------------------------
# "Not this Tuesday" without leaving the whole recurring series. Recorded as
# an exception (see db.add_occurrence_exception), then that date's leg(s) are
# immediately re-solved excluding the skipper entirely — simplest correct
# rule: dropping a RIDER can never make a schedule LESS feasible (removing a
# stop only shortens the route), so re-solving is always safe and cheap even
# when, in principle, nothing needed to change; dropping the DRIVER genuinely
# does need a fresh proposal for that date. Rather than special-case the
# rider path to skip the (harmless, always-correct) re-solve, we just always
# re-solve — one rule, not two, and it's never wrong.

class SkipOccurrenceBody(BaseModel):
    owner: str
    occ_date: str   # real ISO date, e.g. '2026-07-07'
    leg: str        # 'outbound' | 'return' | 'both'


def _resolve_affected_legs(ge_row, occ_date: str, leg: str) -> ProposeGroupEventResponse:
    """Re-solve (and persist a date-specific override for) whichever leg(s)
    this skip/unskip actually touches; the OTHER leg is just VIEWED (with
    the series-wide fallback), since nothing about it changed."""
    legs_touched = {"outbound", "return"} if leg == "both" else {leg}
    outbound = (
        _solve_and_persist_leg(ge_row, "outbound", occ_date) if "outbound" in legs_touched
        else _leg_out_from_latest_generation(ge_row, "outbound", occ_date)
    )
    return_leg = None
    if ge_row["two_way"]:
        return_leg = (
            _solve_and_persist_leg(ge_row, "return", occ_date) if "return" in legs_touched
            else _leg_out_from_latest_generation(ge_row, "return", occ_date)
        )
    return ProposeGroupEventResponse(outbound=outbound, return_leg=return_leg)


@app.post("/group-events/{group_event_id}/skip", response_model=ProposeGroupEventResponse)
def skip_occurrence(group_event_id: str, body: SkipOccurrenceBody) -> ProposeGroupEventResponse:
    if body.leg not in ("outbound", "return", "both"):
        raise HTTPException(422, "leg must be 'outbound', 'return', or 'both'")
    ge_row = db.get_group_event(group_event_id)
    participant = db.get_participant(group_event_id, body.owner)
    if ge_row is None or participant is None or participant["status"] != "joined":
        raise HTTPException(404, "no such group event for this owner")
    db.add_occurrence_exception(group_event_id, body.owner, body.occ_date, body.leg)
    return _resolve_affected_legs(ge_row, body.occ_date, body.leg)


@app.delete("/group-events/{group_event_id}/skip", response_model=ProposeGroupEventResponse)
def unskip_occurrence(group_event_id: str, owner: str, occ_date: str, leg: str) -> ProposeGroupEventResponse:
    """Un-skip — back in for that date, re-solved to include you again."""
    if leg not in ("outbound", "return", "both"):
        raise HTTPException(422, "leg must be 'outbound', 'return', or 'both'")
    ge_row = db.get_group_event(group_event_id)
    participant = db.get_participant(group_event_id, owner)
    if ge_row is None or participant is None or participant["status"] != "joined":
        raise HTTPException(404, "no such group event for this owner")
    db.remove_occurrence_exception(group_event_id, owner, occ_date, leg)
    return _resolve_affected_legs(ge_row, occ_date, leg)


class SetAvailabilityBody(BaseModel):
    owner: str
    occ_date: str   # real ISO date, e.g. '2026-07-07'
    state: str      # 'yes' | 'no' | 'unsure'


@app.post("/group-events/{group_event_id}/availability", response_model=ProposeGroupEventResponse)
def set_availability(group_event_id: str, body: SetAvailabilityBody) -> ProposeGroupEventResponse:
    """Answer "can you drive that day?" for one occurrence. Availability can
    change who the solver picks, so BOTH legs are re-solved for that date —
    driving is per-day, not per-leg (splitting it further wasn't asked for)."""
    if body.state not in ("yes", "no", "unsure"):
        raise HTTPException(422, "state must be 'yes', 'no', or 'unsure'")
    ge_row = db.get_group_event(group_event_id)
    participant = db.get_participant(group_event_id, body.owner)
    if ge_row is None or participant is None or participant["status"] != "joined":
        raise HTTPException(404, "no such group event for this owner")
    db.set_occurrence_availability(group_event_id, body.owner, body.occ_date, body.state)
    return _resolve_affected_legs(ge_row, body.occ_date, "both")


@app.delete("/group-events/{group_event_id}/availability", response_model=ProposeGroupEventResponse)
def clear_availability(group_event_id: str, owner: str, occ_date: str) -> ProposeGroupEventResponse:
    """Back to the static default for that date, re-solved."""
    ge_row = db.get_group_event(group_event_id)
    participant = db.get_participant(group_event_id, owner)
    if ge_row is None or participant is None or participant["status"] != "joined":
        raise HTTPException(404, "no such group event for this owner")
    db.clear_occurrence_availability(group_event_id, owner, occ_date)
    return _resolve_affected_legs(ge_row, occ_date, "both")


@app.get("/geocode", response_model=GeocodeResponse)
def geocode(q: str, limit: int = 5) -> GeocodeResponse:
    """Turn an address string into candidate coordinates for the trip form.

    On any geocoding failure we return an empty list rather than a 5xx — the
    client treats "no matches" and "lookup failed" the same (let me type again
    or tap the map instead).
    """
    try:
        return GeocodeResponse(results=_geocoder.search(q, limit))
    except GeocodingError:
        return GeocodeResponse(results=[])


# --- Persistent events (SQLite-backed) -------------------------------------
@app.get("/route-between", response_model=SoloRoute)
def route_between(o_lat: float, o_lng: float, d_lat: float, d_lng: float) -> SoloRoute:
    """Real road route + drive time between two arbitrary points, with no
    saved event required on either end — lets the new-event form's Confirm/
    Review screen show the actual route before the event even exists yet
    (a normal `_solo_route` needs a persisted Trip; this is the same
    computation taking raw coordinates instead)."""
    origin = Location(lat=o_lat, lng=o_lng)
    dest = Location(lat=d_lat, lng=d_lng)
    geometry = None
    if _geometry is not None:
        try:
            geometry = _geometry.route_geometry([origin, dest])
        except OsrmError as e:
            _log.warning("OSRM route_geometry failed, drawing a straight line instead: %s", e)
            geometry = None
    try:
        duration = _router.duration_minutes(origin, dest)
    except OsrmError:
        duration = None
    return SoloRoute(geometry=geometry, duration_minutes=duration)


class SendMessageBody(BaseModel):
    owner: str       # must be a party to the request (rider or driver)
    body: str


class ChatMessageOut(BaseModel):
    """One chat message on the NEW thread-keyed storage (`mine` = I sent it).
    `sender_username` matters in group rooms, where many people write."""

    id: str
    sender_owner: str
    sender_username: str | None = None
    body: str
    created_at: str
    mine: bool


class ChatMessagesResponse(BaseModel):
    messages: list[ChatMessageOut]


def _chat_message_out(row, owner: str) -> ChatMessageOut:
    return ChatMessageOut(
        id=row["id"], sender_owner=row["sender_owner"],
        sender_username=db.get_username(row["sender_owner"]),
        body=row["body"], created_at=row["created_at"],
        mine=row["sender_owner"] == owner,
    )


def _can_direct_chat(a: str, b: str) -> bool:
    """Two people may chat directly when they're actually connected: friends,
    co-members of a group, or joined participants of a common event. Total
    strangers can't cold-message each other."""
    return db.are_friends(a, b) or db.share_group(a, b) or db.share_group_event(a, b)


@app.get("/chats/{counterpart_owner}/messages", response_model=ChatMessagesResponse)
def get_chat_with(counterpart_owner: str, owner: str) -> ChatMessagesResponse:
    """The full conversation with one other person — a chat is a relationship
    between two people, one thread per pair, ever."""
    if not _can_direct_chat(owner, counterpart_owner):
        raise HTTPException(403, "you can only chat with friends or people in your groups/events")
    key = db.direct_thread_key(owner, counterpart_owner)
    msgs = [_chat_message_out(m, owner) for m in db.list_chat_messages("direct", key)]
    db.mark_chat_read("direct", key, owner)
    return ChatMessagesResponse(messages=msgs)


@app.post("/chats/{counterpart_owner}/messages", response_model=ChatMessageOut)
def post_chat_with(counterpart_owner: str, body: SendMessageBody) -> ChatMessageOut:
    """Send a direct message to one other person."""
    if not _can_direct_chat(body.owner, counterpart_owner):
        raise HTTPException(403, "you can only chat with friends or people in your groups/events")
    text = body.body.strip()
    if not text:
        raise HTTPException(422, "message body is empty")
    key = db.direct_thread_key(body.owner, counterpart_owner)
    row = db.add_chat_message("direct", key, body.owner, text)
    return _chat_message_out(row, body.owner)


@app.get("/groups/{group_id}/messages", response_model=ChatMessagesResponse)
def get_group_messages(group_id: str, owner: str) -> ChatMessagesResponse:
    """The group's shared chat room — members only."""
    if not db.is_group_member(group_id, owner):
        raise HTTPException(403, "you are not a member of this group")
    msgs = [_chat_message_out(m, owner) for m in db.list_chat_messages("group", group_id)]
    db.mark_chat_read("group", group_id, owner)
    return ChatMessagesResponse(messages=msgs)


@app.post("/groups/{group_id}/messages", response_model=ChatMessageOut)
def post_group_message(group_id: str, body: SendMessageBody) -> ChatMessageOut:
    """Send a message to the group's shared chat room — members only."""
    if not db.is_group_member(group_id, body.owner):
        raise HTTPException(403, "you are not a member of this group")
    text = body.body.strip()
    if not text:
        raise HTTPException(422, "message body is empty")
    row = db.add_chat_message("group", group_id, body.owner, text)
    return _chat_message_out(row, body.owner)


class ChatSummary(BaseModel):
    """One conversation in the chat inbox — a DIRECT thread (keyed by the
    other person) or a GROUP room (keyed by the group). Exactly one of
    counterpart_owner / group_id is set, per `kind`."""

    kind: str                                  # 'direct' | 'group'
    counterpart_owner: str | None = None       # direct threads
    counterpart_username: str | None = None
    group_id: str | None = None                # group rooms
    group_name: str | None = None
    last_body: str | None = None
    last_at: str | None = None
    unread: int = 0


class ChatsResponse(BaseModel):
    chats: list[ChatSummary]
    total_unread: int = 0


@app.get("/chats", response_model=ChatsResponse)
def list_chats(owner: str) -> ChatsResponse:
    """All my conversations (direct + group rooms), most recently active
    first, each with its unread count — drives the chat inbox/badge."""
    chats: list[ChatSummary] = []
    for t in db.list_chat_threads(owner):
        msgs = db.list_chat_messages(t["kind"], t["key"])
        last = msgs[-1] if msgs else None
        summary = ChatSummary(
            kind=t["kind"],
            last_body=last["body"] if last else None,
            last_at=last["created_at"] if last else None,
            unread=db.chat_unread_count(t["kind"], t["key"], owner),
        )
        if t["kind"] == "direct":
            summary.counterpart_owner = t["counterpart_owner"]
            summary.counterpart_username = db.get_username(t["counterpart_owner"])
        else:
            group = db.get_group(t["key"])
            summary.group_id = t["key"]
            summary.group_name = group["name"] if group else None
        chats.append(summary)
    return ChatsResponse(chats=chats, total_unread=sum(c.unread for c in chats))
