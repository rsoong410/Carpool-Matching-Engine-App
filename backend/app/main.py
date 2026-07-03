"""
HTTP surface for the carpool engine (FastAPI).

This is a THIN wrapper. It owns no matching logic — it parses a request into the
same `Trip` objects the engine already uses, calls `match()`, and serializes the
`MatchResult` back out. The mobile app will be an equally thin client on the
other side: collect trips -> POST here -> draw the carpools.

Run it locally (from backend/):

    uvicorn app.main:app --reload

Then open http://127.0.0.1:8000/docs for interactive, auto-generated API docs
(FastAPI builds these from the Pydantic models for free).

Endpoints:
    GET  /health  -> liveness probe, {"status": "ok"}
    POST /match   -> { "trips": [...] }  ->  { "carpools": [...], "unmatched": [...] }
"""

from __future__ import annotations

import json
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
    build_timeline,
    days_overlap,
    feasible_schedule,
    match,
    same_destination,
)
from app.models import Carpool, Location, Role, TimeWindow, Trip
from app.pool import POOL_TRIPS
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

# Stand up the database and refresh the standing pool on startup.
db.init_db()
db.reseed_pool(POOL_TRIPS)


def _add_geometry(carpool: Carpool) -> None:
    """Attach the real road path to a carpool for display (best-effort).

    No-op when geometry is disabled; falls back to None (straight lines) if OSRM
    is unreachable.
    """
    if _geometry is None:
        return
    stops = [
        carpool.driver.origin,
        *(r.origin for r in carpool.riders),
        carpool.driver.destination,
    ]
    try:
        carpool.route_geometry = _geometry.route_geometry(stops)
    except OsrmError:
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
        except OsrmError:
            geometry = None
    try:
        duration = _router.duration_minutes(trip.origin, trip.destination)
    except OsrmError:
        duration = None
    return SoloRoute(geometry=geometry, duration_minutes=duration)


def _match_one(trip: Trip, pool: list[Trip]) -> tuple[Carpool | None, list[Trip]]:
    """Match one person's `trip` against `pool`; return (your carpool, others).

    "Others" are pool members heading to the same destination that you didn't end
    up carpooling with. Shared by /find-match and the /events endpoints.
    """
    result = match(_router, [*pool, trip])
    your = next(
        (
            cp
            for cp in result.carpools
            if cp.driver.id == trip.id or any(r.id == trip.id for r in cp.riders)
        ),
        None,
    )
    if your is not None:
        _add_geometry(your)
    in_carpool = {your.driver.id, *(r.id for r in your.riders)} if your else set()
    others = [
        t
        for t in pool
        if same_destination(t.destination, trip.destination) and t.id not in in_carpool
    ]
    return your, others


def _fmt_hhmm(dt: datetime) -> str:
    """datetime(2026, 6, 23, 13, 5) -> "1:05 PM" — for system chat messages
    that need to show a friendly time."""
    h = dt.hour % 12 or 12
    ap = "AM" if dt.hour < 12 else "PM"
    return f"{h}:{dt.minute:02d} {ap}"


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


class MatchRequest(BaseModel):
    """Request body for POST /match: just the pool of trips to match."""

    trips: list[Trip]


class MatchResponse(BaseModel):
    """Response body: the carpools formed and the riders left over.

    Mirrors the engine's `MatchResult`, but as a Pydantic model so FastAPI can
    serialize it (and document it) automatically.
    """

    carpools: list[Carpool]
    unmatched: list[Trip]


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


def _contact_for_trip(trip_id: str) -> ContactOut | None:
    """Resolve a carpool member (by trip id) to their contact card."""
    ev = db.get_event(trip_id)
    if ev is None:
        return None
    prof = db.get_profile(ev[0])
    if prof is None:
        return ContactOut(id=trip_id)
    rating_avg, rating_count = db.driver_rating(ev[0])
    return ContactOut(
        id=trip_id, username=prof["username"],
        first_name=prof["first_name"], last_name=prof["last_name"],
        phone=prof["phone"], email=prof["email"], license=prof["license"],
        car_make=prof["car_make"], car_model=prof["car_model"],
        car_color=prof["car_color"], car_plate=prof["car_plate"],
        photo_base64=prof["photo_base64"], avatar_emoji=prof["avatar_emoji"],
        bio=prof["bio"], neighborhood=prof["neighborhood"],
        rating_avg=rating_avg, rating_count=rating_count,
        home_lat=prof["home_lat"], home_lng=prof["home_lng"],
        home_label=prof["home_label"],
    )


def _member_contacts(carpool: Carpool, self_trip_id: str) -> list[ContactOut]:
    """Contact cards for everyone in a car except yourself."""
    out: list[ContactOut] = []
    for m in [carpool.driver, *carpool.riders]:
        if m.id == self_trip_id:
            continue
        c = _contact_for_trip(m.id)
        if c is not None:
            out.append(c)
    return out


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
    """Delete an account and every one of its events. Destructive and
    irreversible from the user's perspective — the client is expected to
    confirm first — but `db.delete_user` actually soft-deletes (blanks every
    profile field, blocks login) rather than removing the `users` row, so
    `get_username` keeps resolving for any chat thread / cancellation notice
    the chat-persistence cleanup deliberately kept around for the other
    party. Reuses `delete_event`'s existing cleanup (cancels/preserves linked
    requests) for each event first.
    """
    for eid, _days, _trip in db.list_events(owner):
        db.delete_event(owner, eid)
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
    just their own constraints. `out_pickup_*` is required to join the
    outbound leg, `ret_arrival_*` to join the return leg (validated against
    the event's `two_way` + this body's own join flags in the endpoints
    below, not here, so the error message can name the specific problem)."""

    origin: Location
    out_pickup_earliest: datetime | None = None
    out_pickup_latest: datetime | None = None
    ret_arrival_earliest: datetime | None = None
    ret_arrival_latest: datetime | None = None
    can_drive: bool = False
    prefers_to_drive: bool = False
    seats: int = Field(1, ge=1)
    share_ok: bool = True
    join_outbound: bool = True
    join_return: bool = True


class ParticipantOut(BaseModel):
    id: str
    owner: str
    username: str | None = None
    origin: Location
    out_pickup_earliest: datetime | None = None
    out_pickup_latest: datetime | None = None
    ret_arrival_earliest: datetime | None = None
    ret_arrival_latest: datetime | None = None
    can_drive: bool
    prefers_to_drive: bool
    seats: int
    share_ok: bool
    join_outbound: bool
    join_return: bool
    status: str  # 'joined' | 'left'


class GroupEventOut(BaseModel):
    id: str
    group_id: str | None = None
    owner: str  # the creator's owner id
    title: str | None = None
    destination: Location
    days: list[int]
    two_way: bool
    out_arrival_earliest: datetime
    out_arrival_latest: datetime
    ret_pickup_earliest: datetime | None = None  # set only when two_way
    ret_pickup_latest: datetime | None = None
    invite_code: str
    participants: list[ParticipantOut] = []


class GroupEventsResponse(BaseModel):
    group_events: list[GroupEventOut]


def _participant_out(row) -> ParticipantOut:
    return ParticipantOut(
        id=row["id"], owner=row["owner"], username=db.get_username(row["owner"]),
        origin=Location(lat=row["origin_lat"], lng=row["origin_lng"], label=row["origin_label"] or ""),
        out_pickup_earliest=row["out_pickup_earliest"], out_pickup_latest=row["out_pickup_latest"],
        ret_arrival_earliest=row["ret_arrival_earliest"], ret_arrival_latest=row["ret_arrival_latest"],
        can_drive=bool(row["can_drive"]), prefers_to_drive=bool(row["prefers_to_drive"]),
        seats=row["seats"], share_ok=bool(row["share_ok"]),
        join_outbound=bool(row["join_outbound"]), join_return=bool(row["join_return"]),
        status=row["status"],
    )


def _group_event_out(row) -> GroupEventOut:
    return GroupEventOut(
        id=row["id"], group_id=row["group_id"], owner=row["owner"], title=row["title"],
        destination=Location(lat=row["dest_lat"], lng=row["dest_lng"], label=row["dest_label"] or ""),
        days=json.loads(row["days"]), two_way=bool(row["two_way"]),
        out_arrival_earliest=row["out_arrival_earliest"], out_arrival_latest=row["out_arrival_latest"],
        ret_pickup_earliest=row["ret_pickup_earliest"], ret_pickup_latest=row["ret_pickup_latest"],
        invite_code=row["invite_code"],
        participants=[_participant_out(p) for p in db.list_participants(row["id"])],
    )


def _validate_participant(body: ParticipantIn, two_way: bool) -> None:
    """The cross-field checks a bare Pydantic model can't express on its
    own: each leg you join needs its own window, and you can't join a return
    leg the event itself doesn't have."""
    if not body.join_outbound and not body.join_return:
        raise HTTPException(422, "join at least one of outbound or return")
    if body.join_outbound and (body.out_pickup_earliest is None or body.out_pickup_latest is None):
        raise HTTPException(422, "out_pickup_earliest/latest are required to join the outbound leg")
    if body.join_return:
        if not two_way:
            raise HTTPException(422, "this event has no return leg to join")
        if body.ret_arrival_earliest is None or body.ret_arrival_latest is None:
            raise HTTPException(422, "ret_arrival_earliest/latest are required to join the return leg")


def _participant_fields(body: ParticipantIn) -> dict:
    return {
        "origin_lat": body.origin.lat, "origin_lng": body.origin.lng, "origin_label": body.origin.label,
        "out_pickup_earliest": body.out_pickup_earliest.isoformat() if body.out_pickup_earliest else None,
        "out_pickup_latest": body.out_pickup_latest.isoformat() if body.out_pickup_latest else None,
        "ret_arrival_earliest": body.ret_arrival_earliest.isoformat() if body.ret_arrival_earliest else None,
        "ret_arrival_latest": body.ret_arrival_latest.isoformat() if body.ret_arrival_latest else None,
        "can_drive": int(body.can_drive), "prefers_to_drive": int(body.prefers_to_drive),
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
    out_arrival_earliest: datetime
    out_arrival_latest: datetime
    ret_pickup_earliest: datetime | None = None
    ret_pickup_latest: datetime | None = None
    participant: ParticipantIn  # the creator's own origin/times/can-drive


@app.post("/group-events", response_model=GroupEventOut)
def create_group_event(body: CreateGroupEventBody) -> GroupEventOut:
    if body.group_id is not None and not db.is_group_member(body.group_id, body.owner):
        raise HTTPException(403, "you must be a member of this group to post an event to it")
    if body.two_way and (body.ret_pickup_earliest is None or body.ret_pickup_latest is None):
        raise HTTPException(422, "ret_pickup_earliest/latest are required for a two-way event")
    _validate_participant(body.participant, body.two_way)
    group_event_id = uuid4().hex
    db.create_group_event(
        body.owner, group_event_id, body.group_id, body.title,
        body.destination.lat, body.destination.lng, body.destination.label, body.days,
        body.two_way, body.out_arrival_earliest.isoformat(), body.out_arrival_latest.isoformat(),
        body.ret_pickup_earliest.isoformat() if body.ret_pickup_earliest else None,
        body.ret_pickup_latest.isoformat() if body.ret_pickup_latest else None,
        _participant_fields(body.participant),
    )
    return _group_event_out(db.get_group_event(group_event_id))


@app.get("/group-events", response_model=GroupEventsResponse)
def list_group_events(owner: str) -> GroupEventsResponse:
    return GroupEventsResponse(group_events=[_group_event_out(g) for g in db.list_group_events_for_owner(owner)])


@app.get("/group-events/{group_event_id}", response_model=GroupEventOut)
def get_group_event(group_event_id: str, owner: str) -> GroupEventOut:
    row = db.get_group_event(group_event_id)
    participant = db.get_participant(group_event_id, owner)
    if row is None or participant is None or participant["status"] != "joined":
        raise HTTPException(404, "no such group event for this owner")
    return _group_event_out(row)


class RedeemGroupEventBody(BaseModel):
    owner: str
    code: str
    participant: ParticipantIn


@app.post("/group-events/redeem", response_model=GroupEventOut)
def redeem_group_event(body: RedeemGroupEventBody) -> GroupEventOut:
    """Join a group event via its invite code — same idea as /invite/redeem,
    but this joins as a PARTICIPANT (own origin/times/can-drive), not a rider
    accepting a driver's pre-declared car."""
    row = db.get_group_event_by_invite_code(body.code.strip().upper())
    if row is None:
        raise HTTPException(404, "invalid invite code")
    _validate_participant(body.participant, bool(row["two_way"]))
    db.upsert_participant(row["id"], body.owner, _participant_fields(body.participant))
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
    _validate_participant(body.participant, bool(row["two_way"]))
    db.upsert_participant(group_event_id, body.owner, _participant_fields(body.participant))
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
    _validate_participant(body.participant, bool(row["two_way"]))
    db.upsert_participant(group_event_id, body.owner, _participant_fields(body.participant))
    return _group_event_out(row)


class LeaveGroupEventBody(BaseModel):
    owner: str


@app.post("/group-events/{group_event_id}/leave")
def leave_group_event(group_event_id: str, body: LeaveGroupEventBody) -> dict[str, bool]:
    return {"left": db.set_participant_status(group_event_id, body.owner, "left")}


# --- Propose-then-confirm: role-as-output solver ----------------------------
# See app/group_matcher.py for the actual "who drives" algorithm — this layer
# turns a group event's live participant rows into the synthetic Trips it
# needs, persists whatever it decides as a new "generation" (see
# db.create_assignment_generation), and lets each affected person accept or
# decline their own row. Nobody's role is ever chosen up front by a person;
# it's always this solver's output.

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


def _leg_participants(
    ge_row, leg: str, exclude_as_driver: frozenset[str] = frozenset(), exclude_entirely: frozenset[str] = frozenset(),
) -> tuple[list[LegParticipant], dict[str, str]]:
    """Build this leg's synthetic Trips from the event's live participant
    rows. Returns (participants, trip_id -> owner) — the id map is needed
    because `Trip.id` is the participant row's own id (a stable per-person
    per-event key), not their account owner id, and the solver's output
    (`LegCar.carpool.riders`) only carries Trips."""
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
            trip = Trip(
                id=row["id"], family=family, role=Role.RIDER, origin=origin, destination=dest,
                pickup=TimeWindow(earliest=row["out_pickup_earliest"], latest=row["out_pickup_latest"]),
                arrival=TimeWindow(earliest=ge_row["out_arrival_earliest"], latest=ge_row["out_arrival_latest"]),
                seats=row["seats"], share_ok=bool(row["share_ok"]),
            )
        else:
            if not row["join_return"]:
                continue
            trip = Trip(
                id=row["id"], family=family, role=Role.RIDER, origin=dest, destination=origin,
                pickup=TimeWindow(earliest=ge_row["ret_pickup_earliest"], latest=ge_row["ret_pickup_latest"]),
                arrival=TimeWindow(earliest=row["ret_arrival_earliest"], latest=row["ret_arrival_latest"]),
                seats=row["seats"], share_ok=bool(row["share_ok"]),
            )
        id_to_owner[trip.id] = row["owner"]
        out.append(LegParticipant(
            owner=row["owner"], trip=trip,
            can_drive=bool(row["can_drive"]) and row["owner"] not in exclude_as_driver,
            prefers_to_drive=bool(row["prefers_to_drive"]) and row["owner"] not in exclude_as_driver,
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


def _solve_and_persist_leg(
    ge_row, leg: str, occ_date: str | None, exclude_as_driver: frozenset[str] = frozenset()
) -> ProposedLegOut | None:
    """None means nobody's even joined this leg (once occurrence exceptions
    for `occ_date`, if any, are excluded) — nothing to propose."""
    exclude_entirely = _excepted_owners(ge_row["id"], occ_date, leg)
    participants, id_to_owner = _leg_participants(ge_row, leg, exclude_as_driver, exclude_entirely)
    if not participants:
        return None
    result = assign_roles(_router, participants)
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
            sched = feasible_schedule(_router, driver_trip, rider_trips)
            if sched is not None:
                carpool = Carpool(
                    driver=driver_trip, riders=rider_trips,
                    total_detour_minutes=sched.detour_minutes, estimated_arrival=sched.arrival_if_earliest,
                    estimated_arrival_latest=sched.arrival_if_earliest
                    + timedelta(minutes=GRACE_MINUTES_PER_PICKUP * len(rider_trips)),
                    timeline=build_timeline(_router, driver_trip, rider_trips, sched.earliest_departure),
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


@app.post("/match", response_model=MatchResponse)
def post_match(req: MatchRequest) -> MatchResponse:
    """Run the greedy matcher over the posted trips and return the result.

    Invalid trips (bad coordinates, arrival before pickup, identical
    origin/destination, ...) are rejected by the `Trip` validators before we get
    here, which FastAPI reports as a 422 with the offending field — so this
    handler only ever sees well-formed input.
    """
    result = match(_router, req.trips)
    for cp in result.carpools:
        _add_geometry(cp)
    return MatchResponse(carpools=result.carpools, unmatched=result.unmatched)


class FindMatchRequest(BaseModel):
    """POST /find-match body: the single trip the current user is posting."""

    trip: Trip


class FindMatchResponse(BaseModel):
    """The result from ONE user's point of view.

    - `your_carpool`: the carpool you ended up in (as driver or rider), or null.
    - `others_to_destination`: other people heading to your destination that you
      are NOT carpooling with — the "others going your way" you can see.
    """

    matched: bool
    your_carpool: Carpool | None = None
    others_to_destination: list[Trip] = []


@app.post("/find-match", response_model=FindMatchResponse)
def find_match(req: FindMatchRequest) -> FindMatchResponse:
    """Match the user's own trip against the standing pool of other families.

    Unlike /match (which is the raw engine over a given pool), this is the
    single-user view: we add YOUR trip to the server-side pool, run the matcher,
    and return only what concerns you — your carpool, plus others bound for the
    same destination.
    """
    your_carpool, others = _match_one(req.trip, POOL_TRIPS)
    return FindMatchResponse(
        matched=your_carpool is not None,
        your_carpool=your_carpool,
        others_to_destination=others,
    )


# --- Persistent events (SQLite-backed) -------------------------------------
class OutgoingRequest(BaseModel):
    """One driver a rider has asked, and where that ask stands. A rider can have
    several of these pending at once (asking multiple drivers); when one accepts,
    the rest are auto-cancelled."""

    request_id: str
    driver_event_id: str
    driver_username: str | None = None
    counterpart_owner: str | None = None   # the driver's account id — chat is keyed by this, not request_id
    status: str                        # 'pending' | 'accepted' | 'declined'
    preview_carpool: Carpool | None = None  # the route/timeline if this driver accepts
    # Contact cards (photo/avatar_emoji) for the driver + any other riders
    # already in preview_carpool — so the preview map can show everyone's
    # real avatar instead of falling back to a generic pin.
    contacts: list[ContactOut] = []


class ChatTarget(BaseModel):
    """Someone I can chat with about this event, with this thread's unread count."""

    request_id: str
    counterpart_owner: str | None = None   # chat is keyed by this, not request_id
    username: str | None = None
    unread: int = 0
    status: str = "pending"            # 'pending' | 'accepted' — are they confirmed yet?


class DriverLocation(BaseModel):
    """A driver's last-reported live position while en route."""

    lat: float
    lng: float
    updated_at: str     # ISO timestamp


class PendingInvite(BaseModel):
    """A driver-initiated invite still awaiting the rider's reply, with the
    request id so the driver can withdraw it (see `pending_invites`, which is
    just the display strings; this is what the "cancel invitation" UI needs)."""

    request_id: str
    username: str | None = None


class EventOut(BaseModel):
    """A stored event plus its current match — what the app renders.

    For RIDER events, `outgoing_requests` lists every driver they've asked (a
    rider may ask several at once). `request_status` summarises them: 'accepted'
    if one came through, else 'pending' if any are outstanding, else null.
    `request_id`/`driver_username` point at the accepted ride when there is one
    (else the single pending ask, or null when several are pending).
    """

    id: str
    days: list[int]
    trip: Trip
    matched: bool
    your_carpool: Carpool | None = None
    others_to_destination: list[Trip] = []
    request_status: str | None = None
    request_id: str | None = None      # the rider's active request (to cancel it)
    driver_username: str | None = None
    outgoing_requests: list[OutgoingRequest] = []  # rider: all drivers asked
    incoming_invites: list[OutgoingRequest] = []  # rider: driver-initiated invites awaiting MY decision
    contacts: list[ContactOut] = []    # contact cards for your car-mates
    chat_targets: list[ChatTarget] = []  # people you can message about this event
    invite_count: int = 0              # rider: pending driver invitations to decide (== len(incoming_invites))
    pending_invites: list[str] = []    # driver: riders invited, awaiting their reply
    pending_invite_requests: list[PendingInvite] = []  # same, with request_id (to cancel one)
    driver_location: DriverLocation | None = None  # rider: their confirmed driver's live position
    my_rating: int | None = None       # rider: stars they already gave this driver (if any)
    is_private: bool = False           # hidden from candidate matching when true
    invite_code: str | None = None     # every event has one — share to let someone join directly
    invite_redeemed_by: list[str] = []  # usernames who joined via this event's invite code
    accepted_request_ids: dict[str, str] = {}  # driver: rider_event_id -> request_id (to cancel just them)
    solo_route: SoloRoute | None = None  # this trip's own route, when there's no confirmed carpool yet
    pending_request_count: int = 0  # driver: riders who've asked ME, awaiting MY accept/decline
    completed_early: bool = False  # owner manually marked this ride done (see POST /events/{id}/complete)


class EventsResponse(BaseModel):
    events: list[EventOut]


class CreateEventRequest(BaseModel):
    owner: str          # the user's device id
    days: list[int]     # repeat weekdays (0=Sun..6=Sat); [] = one-time
    trip: Trip
    is_private: bool = False  # hidden from candidate matching; joinable only via invite code


def _confirmed_carpool(
    driver_trip: Trip, rider_trips: list[Trip], with_geometry: bool = True
) -> Carpool | None:
    """Build the carpool for a specific driver + a specific set of riders.

    Reuses the real engine (so we inherit feasibility, ordering, per-stop ETAs and
    the pickup grace window), but restricted to exactly these people — this is how
    a CONFIRMED carpool is assembled from accepted requests, rather than letting
    the matcher freely group whoever fits. `with_geometry=False` skips the OSRM
    road-path fetch (used for text-only previews that never hit a map).
    """
    if not rider_trips:
        return None
    result = match(_router, [driver_trip, *rider_trips])
    cp = next((c for c in result.carpools if c.driver.id == driver_trip.id), None)
    if cp is not None and with_geometry:
        _add_geometry(cp)
    return cp


def _carpool_for_order(
    driver_trip: Trip, riders_in_order: list[Trip], with_geometry: bool = True
) -> Carpool | None:
    """Build the carpool for riders in EXACTLY the given pickup order.

    Unlike `_confirmed_carpool` (which hands the riders to the greedy matcher and
    lets it re-optimize their order), this checks feasibility for the order as
    given — it's how a driver previews "what if I pick them up in THIS sequence"
    rather than the engine's own cheapest-insertion choice.
    """
    sched = feasible_schedule(_router, driver_trip, riders_in_order)
    if sched is None:
        return None
    cp = Carpool(
        driver=driver_trip,
        riders=riders_in_order,
        total_detour_minutes=sched.detour_minutes,
        estimated_arrival=sched.arrival_if_earliest,
        estimated_arrival_latest=sched.arrival_if_earliest
        + timedelta(minutes=GRACE_MINUTES_PER_PICKUP * len(riders_in_order)),
        timeline=build_timeline(_router, driver_trip, riders_in_order, sched.earliest_departure),
    )
    if with_geometry:
        _add_geometry(cp)
    return cp


def _carpool_for_saved_order(driver_trip: Trip, accepted: list[Trip], event_id: str) -> Carpool | None:
    """The confirmed carpool, honoring a driver-chosen pickup order if one was
    saved (`POST /events/{id}/reorder`).

    The saved order may reference riders who are no longer accepted (one
    cancelled, or declined after the order was saved) — those are dropped, and
    any accepted rider NOT in the saved order (a more recent accept) is appended
    at the end. Falls back to the matcher's own cheapest-insertion order when
    there's no saved order, the saved one is now empty, or it's no longer
    feasible with the current riders.
    """
    order = db.get_pickup_order(event_id)
    if order:
        by_id = {r.id: r for r in accepted}
        ordered = [by_id[rid] for rid in order if rid in by_id]
        ordered += [r for r in accepted if r.id not in order]
        if ordered:
            cp = _carpool_for_order(driver_trip, ordered, with_geometry=True)
            if cp is not None:
                return cp
    return _confirmed_carpool(driver_trip, accepted)


def _compatible_addition(driver_trip: Trip, current: list[Trip], new_rider: Trip) -> bool:
    """Can `new_rider` be added to a car of `current` riders (seats + sharing)?

    Mirrors the matcher's rules without re-optimizing: a private-ride rider can't
    join an occupied car (or one whose riders also opted out), and the party must
    fit the remaining seats.
    """
    if current and (not new_rider.share_ok or any(not c.share_ok for c in current)):
        return False
    return driver_trip.seats - sum(c.seats for c in current) >= new_rider.seats


def _fits_with_current(
    driver_trip: Trip, current: list[Trip], new_rider: Trip, with_geometry: bool = False
) -> Carpool | None:
    """Can `new_rider` be seated ALONGSIDE `current` without disturbing who's
    already there?

    Deliberately NOT `_confirmed_carpool(driver_trip, [*current, new_rider])`
    — that hands the whole set to the free-form greedy matcher, which
    re-optimizes from scratch and can just as easily reshuffle who ends up
    seated, including silently dropping someone who was already accepted (in
    favor of the new candidate) rather than rejecting the new candidate.
    Riders already accepted have a real claim on their seat; only the
    insertion POSITION of the newcomer is up for grabs. Tries every position
    in `current`'s existing order (the same cheapest-insertion search the
    matcher itself does, just scoped to keep `current`'s relative order
    fixed) and returns the cheapest feasible one, or None if none fit.
    """
    if not _compatible_addition(driver_trip, current, new_rider):
        return None
    best: Carpool | None = None
    for pos in range(len(current) + 1):
        trial = current[:pos] + [new_rider] + current[pos:]
        cp = _carpool_for_order(driver_trip, trial, with_geometry=with_geometry)
        if cp is not None and (best is None or (cp.total_detour_minutes or 0.0) < (best.total_detour_minutes or 0.0)):
            best = cp
    return best


def _accept_preview(req_row) -> tuple[Carpool | None, float | None]:
    """What the driver's car would look like IF they accept this request.

    Returns (preview_carpool, added_minutes) — the timeline including the new
    rider, and how many extra detour minutes they add over the current confirmed
    route. The preview carries real road geometry so its route draws on the map
    (e.g. the dashed amber pending overlay) as actual roads, not straight lines.
    """
    driver_ev = db.get_event(req_row["driver_event_id"])
    rider_ev = db.get_event(req_row["rider_event_id"])
    if driver_ev is None or rider_ev is None:
        return None, None
    driver_trip = _named(driver_ev[0], driver_ev[2])
    current = _riders_from_requests(db.requests_by_driver_event(req_row["driver_event_id"], "accepted"))
    new_rider = _named(rider_ev[0], rider_ev[2])
    current_cp = _confirmed_carpool(driver_trip, current, with_geometry=False)
    # `_fits_with_current`, not `_confirmed_carpool([*current, new_rider])` —
    # accepting must not silently reshuffle or drop anyone already accepted
    # in favor of the new candidate; see its docstring.
    preview_cp = _fits_with_current(driver_trip, current, new_rider, with_geometry=True)
    cur_detour = current_cp.total_detour_minutes if current_cp and current_cp.total_detour_minutes else 0.0
    added = None
    if preview_cp is not None and preview_cp.total_detour_minutes is not None:
        added = preview_cp.total_detour_minutes - cur_detour
    return preview_cp, added


def _others_to_dest(trip: Trip, days: list[int], owner: str, carpool: Carpool | None) -> list[Trip]:
    """Other people who could ACTUALLY become a new match for me — same
    feasibility check `/candidates`/`/rider-candidates` use (seats, share_ok,
    and a real departure time that fits both schedules), not just "same
    destination, compatible day." That looser check used to let the badge
    say e.g. "2 rider matches" while the real candidate list came back
    empty, since destination+day overlap alone says nothing about whether a
    schedule that fits both sides actually exists.

    Also excludes anyone already linked to me by an active (pending or
    accepted) request — they're not a NEW match opportunity, they're already
    accounted for elsewhere (the pending-invite list, an outstanding ask, or
    my own confirmed carpool).

    Restricted to the OPPOSITE role — a rider only cares about drivers heading
    their way (and vice versa); two riders or two drivers can never actually
    carpool with each other.

    Stamped with usernames so the UI never mislabels someone as "You". These are
    surfaced as a COUNT only (we don't plot strangers' homes on the map).
    """
    in_cp: set[str] = set()
    if carpool is not None:
        in_cp = {carpool.driver.id, *(r.id for r in carpool.riders)}
    is_driver = trip.role == Role.DRIVER
    opposite_role = Role.RIDER if is_driver else Role.DRIVER
    # My own already-accepted riders, if I'm the driver in this comparison —
    # fixed for the whole loop, unlike the candidate driver's own accepted
    # riders below (which differ per candidate).
    my_accepted = (
        _riders_from_requests(db.requests_by_driver_event(trip.id, "accepted")) if is_driver else []
    )
    out: list[Trip] = []
    for _id, t_owner, t_days, t in db.events_excluding_owner_with_days(owner):
        if t.role != opposite_role:
            continue
        if not same_destination(t.destination, trip.destination):
            continue
        if t.id == trip.id or t.id in in_cp:
            continue
        if not days_overlap(days, trip, t_days, t):
            continue
        rider_event_id, driver_event_id = (t.id, trip.id) if is_driver else (trip.id, t.id)
        link = db.request_between(rider_event_id, driver_event_id)
        if link is not None and link["status"] in ("pending", "accepted"):
            continue
        # A rider already riding with SOME OTHER driver isn't a real match
        # opportunity for me either, even though they've never asked or been
        # asked by me specifically (the `link` check above only catches a
        # direct relationship with ME). A driver, unlike a rider, can still
        # be a real candidate with existing accepted riders — that's exactly
        # what `_compatible_addition`/the seat-fit check below already
        # decides — so this only applies when the candidate is a rider.
        if is_driver and any(r["status"] == "accepted" for r in db.outgoing_for_rider_event(t.id)):
            continue
        named_t = _named(t_owner, t)
        if is_driver:
            driver_trip, rider_trip, current = trip, named_t, my_accepted
        else:
            driver_trip, rider_trip = named_t, trip
            current = _riders_from_requests(db.requests_by_driver_event(t.id, "accepted"))
        if not _compatible_addition(driver_trip, current, rider_trip):
            continue
        preview = _confirmed_carpool(driver_trip, [*current, rider_trip], with_geometry=False)
        if preview is None or not any(r.id == rider_trip.id for r in preview.riders):
            continue
        out.append(named_t)
    return out


def _named(owner: str, trip: Trip) -> Trip:
    """Stamp the owner's real username as the trip's `family` for display.

    Keeps the engine working on the stored trip while ensuring the other party
    sees a username (not the client's placeholder "You"). Seed-pool trips have no
    user, so they keep their fixed family name.
    """
    return trip.model_copy(update={"family": db.get_username(owner) or trip.family})


def _riders_from_requests(rows) -> list[Trip]:
    """Resolve request rows to the rider trips they reference (skipping deleted)."""
    trips: list[Trip] = []
    for r in rows:
        ev = db.get_event(r["rider_event_id"])
        if ev is not None:
            trips.append(_named(ev[0], ev[2]))
    return trips


def _chat_target(r, owner: str) -> ChatTarget:
    """Build a ChatTarget from a request row, from `owner`'s perspective."""
    counterpart = r["driver_owner"] if owner == r["rider_owner"] else r["rider_owner"]
    return ChatTarget(
        request_id=r["id"], counterpart_owner=counterpart, username=db.get_username(counterpart),
        unread=db.unread_count_between(owner, counterpart), status=r["status"],
    )


def _event_out(event_id: str, owner: str, days: list[int], trip: Trip) -> EventOut:
    """One event with its CURRENT, request-aware state.

    Driver: the carpool shows only riders who have ACCEPTED-status requests.
    Rider: we track the request lifecycle — a pending request shows a tentative
    carpool (you + the proposed driver); an accepted one shows the real shared
    carpool; declined/none show no carpool.
    """
    is_private, invite_code = db.get_event_privacy(event_id)
    redeemed_by = [n for n in (db.get_username(o) for o in db.invite_redeemers(event_id)) if n]
    completed_early = db.is_completed_early(event_id)
    if trip.role == Role.DRIVER:
        accepted_rows = db.requests_by_driver_event(event_id, "accepted")
        accepted = _riders_from_requests(accepted_rows)
        cp = _carpool_for_saved_order(_named(owner, trip), accepted, event_id)
        invite_rows = db.pending_invites_by_driver(event_id)
        invited = [db.get_username(r["rider_owner"]) or "a rider" for r in invite_rows]
        invited_requests = [
            PendingInvite(request_id=r["id"], username=db.get_username(r["rider_owner"]))
            for r in invite_rows
        ]
        pending_rows = db.requests_by_driver_event(event_id, "pending")
        # Chat with every rider linked to this car (pending ask or accepted).
        targets = [_chat_target(r, owner) for r in pending_rows + accepted_rows]
        # Only RIDER-initiated asks are a decision waiting on the driver — a
        # driver-initiated invite is ALSO 'pending' until the rider answers,
        # but that's waiting on the RIDER, not something that should make the
        # driver's own event read as "unconfirmed."
        pending_rider_count = sum(1 for r in pending_rows if r["initiated_by"] == "rider")
        # rider_event_id -> request_id, so the driver can cancel ONE specific
        # accepted rider (not the whole car) from the member list.
        accepted_request_ids = {r["rider_event_id"]: r["id"] for r in accepted_rows}
        return EventOut(
            id=event_id, days=days, trip=trip,
            matched=cp is not None, your_carpool=cp,
            others_to_destination=_others_to_dest(trip, days, owner, cp),
            request_status=None, driver_username=None,
            contacts=_member_contacts(cp, event_id) if cp else [],
            chat_targets=targets,
            pending_invites=invited,
            pending_invite_requests=invited_requests,
            is_private=is_private, invite_code=invite_code, invite_redeemed_by=redeemed_by,
            accepted_request_ids=accepted_request_ids,
            solo_route=_solo_route(trip) if cp is None else None,
            pending_request_count=pending_rider_count,
            completed_early=completed_early,
        )

    # --- rider ---
    # The rider PICKS driver(s) (see GET .../candidates + POST /requests). They may
    # ask SEVERAL drivers at once; `outgoing` lists each ask. Until they ask anyone
    # — or after all asks resolve away — there's no active request.
    invite_rows = db.pending_invites_for_rider(event_id)
    invite_count = len(invite_rows)
    # Driver-initiated invites this rider hasn't decided on yet, in the same
    # shape as `outgoing_requests` so the event detail can show a real card
    # (driver, route preview, accept/decline) instead of the event having
    # nothing to show beyond the "N ride offers" badge — that badge used to
    # be a dead end pointing at the request list above, since `outgoing_rows`
    # deliberately excludes driver-initiated rows (see its docstring).
    incoming_invites = []
    for r in invite_rows:
        cp = _accept_preview(r)[0]
        incoming_invites.append(OutgoingRequest(
            request_id=r["id"], driver_event_id=r["driver_event_id"],
            driver_username=db.get_username(r["driver_owner"]), counterpart_owner=r["driver_owner"],
            status=r["status"],
            preview_carpool=cp,
            contacts=_member_contacts(cp, event_id) if cp else [],
        ))
    outgoing_rows = db.outgoing_for_rider_event(event_id)
    outgoing = []
    for r in outgoing_rows:
        # Full route preview for each PENDING ask, so the rider sees a real
        # itinerary (not just a name) for everyone they're waiting on.
        cp = _accept_preview(r)[0] if r["status"] == "pending" else None
        outgoing.append(OutgoingRequest(
            request_id=r["id"], driver_event_id=r["driver_event_id"],
            driver_username=db.get_username(r["driver_owner"]), counterpart_owner=r["driver_owner"],
            status=r["status"],
            preview_carpool=cp,
            contacts=_member_contacts(cp, event_id) if cp else [],
        ))
    accepted = next((r for r in outgoing_rows if r["status"] == "accepted"), None)
    pending = [r for r in outgoing_rows if r["status"] == "pending"]
    # The "primary" request the scalar fields point at: the accepted ride if any,
    # else the lone outstanding ask (null when several are pending — use the list).
    primary = accepted or (outgoing_rows[0] if len(outgoing_rows) == 1 else None)
    overall = (
        "accepted" if accepted
        else "pending" if pending
        else "declined" if outgoing_rows
        else None
    )

    if not outgoing_rows:
        return EventOut(
            id=event_id, days=days, trip=trip,
            matched=False, your_carpool=None,
            others_to_destination=_others_to_dest(trip, days, owner, None),
            request_status=None, driver_username=None,
            outgoing_requests=[], incoming_invites=incoming_invites, invite_count=invite_count,
            is_private=is_private, invite_code=invite_code, invite_redeemed_by=redeemed_by,
            solo_route=_solo_route(trip),
            completed_early=completed_early,
        )

    your: Carpool | None = None
    # Which car to preview on the map: the accepted ride, else a pending ask.
    show = accepted or (pending[0] if pending else None)
    if show is not None:
        driver_ev = db.get_event(show["driver_event_id"])
        if driver_ev is not None:
            driver_trip = _named(driver_ev[0], driver_ev[2])
            if show["status"] == "accepted":
                riders = _riders_from_requests(
                    db.requests_by_driver_event(show["driver_event_id"], "accepted")
                )
            else:
                current = _riders_from_requests(
                    db.requests_by_driver_event(show["driver_event_id"], "accepted")
                )
                riders = [*current, _named(owner, trip)]  # tentative: you + driver's existing accepted riders
            your = _confirmed_carpool(driver_trip, riders)
    # Chat with each driver I've asked (pending or accepted; declined drops off).
    targets = [_chat_target(r, owner) for r in outgoing_rows if r["status"] in ("pending", "accepted")]
    # Live tracking and rating only matter once the ride is real (not a tentative pick).
    loc = db.get_driver_location(accepted["driver_event_id"]) if accepted else None
    my_rating = db.my_rating_for_request(accepted["id"], owner) if accepted else None
    return EventOut(
        id=event_id, days=days, trip=trip,
        matched=accepted is not None and your is not None,
        your_carpool=your,
        others_to_destination=_others_to_dest(trip, days, owner, your),
        request_status=overall,
        request_id=primary["id"] if primary else None,
        driver_username=db.get_username(primary["driver_owner"]) if primary else None,
        outgoing_requests=outgoing,
        incoming_invites=incoming_invites,
        # Contacts only once the ride is confirmed (accepted).
        contacts=_member_contacts(your, event_id) if (your and accepted) else [],
        chat_targets=targets,
        invite_count=invite_count,
        driver_location=DriverLocation(**loc) if loc else None,
        my_rating=my_rating,
        is_private=is_private, invite_code=invite_code, invite_redeemed_by=redeemed_by,
        solo_route=_solo_route(trip) if your is None else None,
        completed_early=completed_early,
    )


@app.get("/events", response_model=EventsResponse)
def get_events(owner: str) -> EventsResponse:
    """List `owner`'s saved events, each with its freshly-computed match."""
    db.expire_stale_pending_requests()
    return EventsResponse(
        events=[_event_out(eid, owner, days, trip) for eid, days, trip in db.list_events(owner)]
    )


@app.post("/events", response_model=EventOut)
def create_event(req: CreateEventRequest) -> EventOut:
    """Persist a new event for `owner` and return it with its match.

    We assign the event id and stamp it onto the trip, so matching can find
    "your" carpool by that id.
    """
    event_id = uuid4().hex
    # Stamp the real username as the trip's `family`, so the OTHER party sees who
    # is driving / being picked up (the client always sends a placeholder "You").
    family = db.get_username(req.owner) or req.trip.family
    trip = req.trip.model_copy(update={"id": event_id, "family": family})
    db.add_event(req.owner, event_id, req.days, trip, is_private=req.is_private)
    # A rider event starts with no request — the rider then browses candidate
    # drivers (GET .../candidates) and sends a request to the one they pick.
    return _event_out(event_id, req.owner, req.days, trip)


class UpdateEventRequest(BaseModel):
    owner: str
    days: list[int]
    trip: Trip
    is_private: bool = False


@app.put("/events/{event_id}", response_model=EventOut)
def update_event(event_id: str, req: UpdateEventRequest) -> EventOut:
    """Edit one of `owner`'s existing DRIVER events in place — same id and
    invite code, new days/trip/visibility. Riders can't edit at all (see the
    403 below) — only a driver, since their car is what everyone else's
    seat/route actually depends on.

    Any already-accepted rider who the edit would break — a different day,
    not enough seats, a time window that no longer fits, or a different
    destination — blocks the whole edit with a 409 instead of silently
    saving something that strands them. Pending (not yet accepted) requests
    are left alone either way; the next time anyone fetches the event/
    request, `_event_out`/`_accept_preview` recompute feasibility against the
    EDITED trip, so a pending ask that no longer fits just stops showing a
    route rather than needing any cleanup here.

    Also flags every currently-accepted request linking this event so the
    COUNTERPART gets a "this ride's details changed" notice (see
    `GET /requests/edit-notices`) — the underlying data was already live for
    them on their next fetch either way (this event is always re-read fresh),
    but nothing surfaced the fact that something actually changed unless they
    happened to reopen it and compare against memory.
    """
    ev = db.get_event(event_id)
    if ev is None or ev[0] != req.owner:
        raise HTTPException(404, "no such event for this owner")
    if ev[2].role != Role.DRIVER:
        # Editing used to be allowed on either side, but a rider's edit never
        # actually re-checked the driver they were already riding with (or
        # vice versa the other direction) — see the seat-capacity check
        # below, which now covers the driver side properly. Rather than
        # having two asymmetric, partially-validated edit paths, only the
        # driver — the one whose car everyone else's seat/route depends
        # on — can edit an existing event at all. A rider who needs a
        # different time/destination/party size cancels and creates a new one.
        raise HTTPException(403, "only a driver can edit an existing event")
    family = db.get_username(req.owner) or req.trip.family
    trip = req.trip.model_copy(update={"id": event_id, "family": family})

    # Re-validate against everyone already ACCEPTED before persisting the
    # edit — previously only seats were checked (and only in one direction),
    # so a driver could silently break an already-accepted rider's fit by
    # changing the time, destination, or recurrence with no error raised
    # anywhere. Now ANY change that a currently-accepted rider can no longer
    # actually make (different day, seats, time window, or destination) is
    # rejected outright rather than saved.
    accepted_rows = db.requests_by_driver_event(event_id, "accepted")
    accepted_with_days: list[tuple[list[int], Trip]] = []
    for r in accepted_rows:
        r_ev = db.get_event(r["rider_event_id"])
        if r_ev is not None:
            accepted_with_days.append((r_ev[1], _named(r_ev[0], r_ev[2])))
    if accepted_with_days:
        mismatched = [t.family for d, t in accepted_with_days if not days_overlap(req.days, trip, d, t)]
        if mismatched:
            raise HTTPException(
                409,
                f"{', '.join(mismatched)} no longer shares a day with this schedule — can't save this edit",
            )
        riders = [t for _, t in accepted_with_days]
        new_cp = _confirmed_carpool(trip, riders, with_geometry=False)
        seated_ids = {r.id for r in new_cp.riders} if new_cp else set()
        dropped = [t.family for t in riders if t.id not in seated_ids]
        if dropped:
            raise HTTPException(
                409,
                f"{', '.join(dropped)} no longer fits this trip (time, seats, or destination) — "
                "can't save this edit",
            )

    if not db.update_event(req.owner, event_id, req.days, trip, req.is_private):
        raise HTTPException(404, "no such event for this owner")
    db.mark_requests_edited_for_event(event_id, "driver")
    return _event_out(event_id, req.owner, req.days, trip)


@app.delete("/events/{event_id}")
def remove_event(event_id: str, owner: str) -> dict[str, bool]:
    """Delete one of `owner`'s events."""
    return {"deleted": db.delete_event(owner, event_id)}


class CompleteEventRequest(BaseModel):
    owner: str


@app.post("/events/{event_id}/complete")
def complete_event(event_id: str, body: CompleteEventRequest) -> dict[str, bool]:
    """"Mark ride as done" — a per-owner, LOCAL action only. There's no
    shared carpool object (each side has its own independent event row,
    linked only by a request), so this just moves the CALLER'S OWN event
    into their OWN History early — the same thing that already happens
    automatically once the event's time window passes (`isPastEvent`
    client-side), just triggered manually instead of waiting. Does NOT
    cancel the ride, delete the request, or touch the other party's event —
    they age into their own History independently, on their own action or
    their own window passing.

    Also records this on every currently-accepted request linking the
    event, so the counterpart(s) get a "they marked it done — you too?"
    prompt (`GET /requests/done-confirmations`) — informational only, never
    a cascade (see that endpoint's docstring for why this matters for a
    driver with several riders).
    """
    ev = db.get_event(event_id)
    if ev is None or ev[0] != body.owner:
        raise HTTPException(404, "no such event for this owner")
    role = "driver" if ev[2].role == Role.DRIVER else "rider"
    ok = db.mark_event_completed(event_id, body.owner)
    if not ok:
        raise HTTPException(404, "no such event for this owner")
    db.mark_requests_done_for_event(event_id, role)
    # A still-pending ask/invite has no real match to preserve — leaving it
    # pending would let it be accepted later against an event that's no
    # longer live (already in History), producing an "accepted" request with
    # no real ride behind it on this side. See cancel_pending_requests_for_event.
    db.cancel_pending_requests_for_event(event_id, body.owner)
    return {"ok": True}


class DoneConfirmation(BaseModel):
    """A "they marked their ride done — is it done for you too?" prompt."""

    request_id: str
    my_event_id: str  # whichever of MY events this accepted request links — pass to POST /events/{id}/complete
    counterpart_username: str | None = None


@app.get("/requests/done-confirmations", response_model=list[DoneConfirmation])
def get_done_confirmations(owner: str) -> list[DoneConfirmation]:
    """Rides where the COUNTERPART marked their own side done and `owner`
    hasn't decided yet (mark done too, or dismiss) — one entry per linked
    ride, never aggregated, so responding to one never touches any other."""
    out = []
    for r in db.done_confirmations_for(owner):
        is_driver = r["driver_owner"] == owner
        my_event_id = r["driver_event_id"] if is_driver else r["rider_event_id"]
        counterpart_owner = r["rider_owner"] if is_driver else r["driver_owner"]
        out.append(DoneConfirmation(
            request_id=r["id"], my_event_id=my_event_id,
            counterpart_username=db.get_username(counterpart_owner),
        ))
    return out


class DismissDoneNoticeRequest(BaseModel):
    owner: str


@app.post("/requests/{request_id}/dismiss-done-notice")
def dismiss_done_notice(request_id: str, body: DismissDoneNoticeRequest) -> dict[str, bool]:
    """Clear a "ride done?" prompt without marking your own side done."""
    ok = db.dismiss_done_notice(request_id, body.owner)
    if not ok:
        raise HTTPException(404, "no such request for this owner")
    return {"ok": True}


class EditNotice(BaseModel):
    """A "this ride's details changed" prompt — the counterpart edited their
    linked event (new time, fewer seats, different destination, ...)."""

    request_id: str
    my_event_id: str  # whichever of MY events this accepted request links
    counterpart_username: str | None = None


@app.get("/requests/edit-notices", response_model=list[EditNotice])
def get_edit_notices(owner: str) -> list[EditNotice]:
    """Rides where the COUNTERPART just edited their own linked event and
    `owner` hasn't dismissed the notice yet — one entry per linked ride."""
    out = []
    for r in db.edit_notices_for(owner):
        is_driver = r["driver_owner"] == owner
        my_event_id = r["driver_event_id"] if is_driver else r["rider_event_id"]
        counterpart_owner = r["rider_owner"] if is_driver else r["driver_owner"]
        out.append(EditNotice(
            request_id=r["id"], my_event_id=my_event_id,
            counterpart_username=db.get_username(counterpart_owner),
        ))
    return out


class DismissEditNoticeRequest(BaseModel):
    owner: str


@app.post("/requests/{request_id}/dismiss-edit-notice")
def dismiss_edit_notice(request_id: str, body: DismissEditNoticeRequest) -> dict[str, bool]:
    """Clear a "this ride changed" notice."""
    ok = db.dismiss_edit_notice(request_id, body.owner)
    if not ok:
        raise HTTPException(404, "no such request for this owner")
    return {"ok": True}


# --- candidate drivers (rider picks who to ask) ----------------------------
class CandidateDriver(BaseModel):
    """A driver a rider could ask, with the cost of riding along."""

    driver_event_id: str
    driver_username: str | None = None
    added_minutes: float | None = None       # detour this rider adds to that car
    preview_carpool: Carpool | None = None   # the route if this driver took them
    contact: ContactOut | None = None        # the driver's contact card
    # Contact cards (photo/avatar_emoji) for everyone else in preview_carpool
    # besides the viewer themselves — e.g. other already-accepted riders —
    # so the preview map can show every pin's real avatar, not just the
    # single `contact` above.
    contacts: list[ContactOut] = []


class CandidatesResponse(BaseModel):
    candidates: list[CandidateDriver]


@app.get("/events/{event_id}/candidates", response_model=CandidatesResponse)
def event_candidates(event_id: str, owner: str) -> CandidatesResponse:
    """Drivers who could feasibly carry this rider event, cheapest detour first.

    For each candidate we build the would-be car (driver + their already-accepted
    riders + this rider) and report the added detour and preview route, so the
    rider can choose who to ask.
    """
    ev = db.get_event(event_id)
    if ev is None or ev[0] != owner:
        raise HTTPException(404, "no such event for this owner")
    if ev[2].role != Role.RIDER:
        return CandidatesResponse(candidates=[])
    my_days = ev[1]
    me = _named(owner, ev[2])

    out: list[CandidateDriver] = []
    for d_id, d_owner, d_days, d_trip in db.events_excluding_owner_with_days(owner):
        if d_trip.role != Role.DRIVER:
            continue
        # Skip drivers this rider has already asked (or been accepted by).
        link = db.request_between(event_id, d_id)
        if link is not None and link["status"] in ("pending", "accepted"):
            continue
        driver_trip = _named(d_owner, d_trip)
        # Recurrence-aware: a driver who never drives a day this rider
        # actually travels (e.g. weekday-only rider, weekend-only driver)
        # can't be a candidate at all.
        if not days_overlap(my_days, me, d_days, d_trip):
            continue
        current = _riders_from_requests(db.requests_by_driver_event(d_id, "accepted"))
        if not _compatible_addition(driver_trip, current, me):
            continue  # seats full, or a private-ride conflict with the new rider
        cur_cp = _confirmed_carpool(driver_trip, current, with_geometry=False)
        preview = _confirmed_carpool(driver_trip, [*current, me], with_geometry=False)
        # Feasible only if the preview actually seats me.
        if preview is None or not any(r.id == me.id for r in preview.riders):
            continue
        cur_detour = cur_cp.total_detour_minutes if cur_cp and cur_cp.total_detour_minutes else 0.0
        added = (preview.total_detour_minutes or 0.0) - cur_detour
        out.append(
            CandidateDriver(
                driver_event_id=d_id,
                driver_username=db.get_username(d_owner),
                added_minutes=added,
                preview_carpool=preview,
                contact=_contact_for_trip(d_id),
                contacts=_member_contacts(preview, me.id),
            )
        )
    out.sort(key=lambda c: (c.added_minutes if c.added_minutes is not None else 1e9))
    return CandidatesResponse(candidates=out)


class SendRequestBody(BaseModel):
    owner: str                       # the INITIATOR
    rider_event_id: str
    driver_event_id: str
    message: str | None = None       # optional note to the other party
    initiated_by: str = "rider"      # "rider" asks a driver, "driver" invites a rider


def _create_request_checked(
    owner: str, rider_event_id: str, driver_event_id: str,
    initiated_by: str, message: str | None, via_invite_code: str | None = None,
) -> str:
    """Shared validation + creation for a rider↔driver link, used by both the
    normal candidate-list ask/invite flow (`POST /requests`) and invite-code
    redemption (`POST /invite/redeem`)."""
    rider_ev = db.get_event(rider_event_id)
    driver_ev = db.get_event(driver_event_id)
    if rider_ev is None or rider_ev[2].role != Role.RIDER:
        raise HTTPException(404, "no such rider event")
    if driver_ev is None or driver_ev[2].role != Role.DRIVER:
        raise HTTPException(404, "no such driver event")
    # The initiator must own their side.
    initiator_owner = rider_ev[0] if initiated_by == "rider" else driver_ev[0]
    if initiator_owner != owner:
        raise HTTPException(403, "you can only send requests for your own event")
    # Recurrence-aware: a Monday-only rider and a weekend-only driver could
    # never actually share a ride, even via invite code.
    if not days_overlap(rider_ev[1], rider_ev[2], driver_ev[1], driver_ev[2]):
        raise HTTPException(409, "these two never fall on the same day")
    # Don't duplicate an already-active link between this pair.
    existing = db.request_between(rider_event_id, driver_event_id)
    if existing is not None and existing["status"] in ("pending", "accepted"):
        raise HTTPException(409, "there is already an active request between these two")
    # A rider may ask several drivers at once, but not once they have a ride.
    if db.has_accepted_for_rider_event(rider_event_id):
        raise HTTPException(409, "this rider already has a confirmed ride")
    rid = db.create_request(
        rider_ev[0], rider_event_id, driver_ev[0], driver_event_id, message, initiated_by, via_invite_code,
    )
    # A system message announcing the request/invite itself, so the chat
    # thread always has a record of how this ride came together — not just
    # whatever optional note was attached, which may be empty.
    dest_label = rider_ev[2].destination.label or "your destination"
    verb = "invited you to ride to" if initiated_by == "driver" else "requested a ride to"
    db.add_message(rid, owner, f"📨 {verb} {dest_label}")
    # The optional note opens the chat thread, so it lives in the conversation
    # (not just on the request card) and the other party can reply to it.
    if message and message.strip():
        db.add_message(rid, owner, message.strip())
    return rid


@app.post("/requests")
def send_request(body: SendRequestBody) -> dict[str, str]:
    """Send a ride request (rider→driver) or invitation (driver→rider)."""
    if body.initiated_by not in ("rider", "driver"):
        raise HTTPException(422, "initiated_by must be 'rider' or 'driver'")
    rid = _create_request_checked(
        body.owner, body.rider_event_id, body.driver_event_id, body.initiated_by, body.message,
    )
    return {"request_id": rid}


class RedeemInviteBody(BaseModel):
    owner: str           # the person redeeming the code (must own `my_event_id`)
    code: str
    my_event_id: str     # the redeemer's own event to link up with the invite
    message: str | None = None


class RedeemInviteResponse(BaseModel):
    request_id: str
    driver_event_id: str
    rider_event_id: str
    accepted: bool  # redeeming auto-accepts — the driver explicitly shared this code


class InvitePreview(BaseModel):
    """What a code is FOR, before committing to anything — lets the redeemer's
    form prefill destination/time/visibility instead of guessing or reusing an
    unrelated event of their own."""

    driver_username: str | None = None
    trip: Trip            # the driver's trip (destination, pickup/arrival windows, seats)
    days: list[int]        # the driver's recurrence, so the new rider event matches it
    is_private: bool
    preview_carpool: Carpool | None = None  # the driver's CURRENT car (confirmed riders only), with real route geometry
    # The driver's own solo route — populated whenever `preview_carpool` isn't
    # (no accepted riders yet), so a freshly-shared code still shows a real
    # route instead of nothing at all; the driver's own trip is real/happening
    # regardless of riders, same rule used everywhere else in the app.
    solo_route: SoloRoute | None = None
    # Contact cards (photo/avatar_emoji included) for everyone `preview_carpool`
    # or `solo_route` draws a pin for — the driver, plus any already-accepted
    # riders — keyed by trip id client-side. `Trip` itself carries no
    # photo/avatar, so without this the map fell back to a plain initial.
    contacts: list[ContactOut] = []
    # How many seats are still free in the driver's car right now (total seats
    # minus what already-accepted riders occupy). 0 means the car is full — the
    # client blocks "Continue" at the preview screen rather than letting the
    # redeemer fill out a whole form for a ride that can't seat anyone.
    seats_available: int = 0


@app.get("/invite/preview", response_model=InvitePreview)
def invite_preview(code: str, owner: str) -> InvitePreview:
    """Look up a code's driver event WITHOUT redeeming it, so the app can show
    "who/where/when" and prefill a freshly-created rider event to actually
    match the trip (same destination, same time window, same recurrence) —
    rather than guessing which of the redeemer's existing events applies.

    Rejects the redeemer's OWN code right here, before they've gone to the
    trouble of confirming a prefilled form, instead of only catching it at
    `POST /invite/redeem` after that whole detour (the old behavior).
    """
    target = db.get_event_by_invite_code(code.strip().upper())
    if target is None:
        raise HTTPException(404, "invalid invite code")
    target_id, target_owner, target_trip = target
    if target_owner == owner:
        raise HTTPException(400, "that's your own invite code")
    if target_trip.role != Role.DRIVER:
        raise HTTPException(400, "only a driver's invite code can be redeemed")
    # `normalized_trip` (unlike `target_trip` above, straight from the code
    # lookup) has a RECURRING trip re-dated to the shared anchor — the same
    # normalization `_riders_from_requests` applies to each accepted rider's
    # trip below, needed for the two to land on the same calendar date and
    # actually match (see `_normalize_recurring_trip`'s docstring).
    _owner, days, normalized_trip = db.get_event(target_id)
    is_private, _code = db.get_event_privacy(target_id)
    # The driver's real, CURRENT car (already-accepted riders only — the
    # redeemer hasn't joined yet, so they're deliberately not in this list)
    # so the redeemer sees the actual route/itinerary they'd be joining, not
    # just the destination/time text.
    accepted_rows = db.requests_by_driver_event(target_id, "accepted")
    accepted = _riders_from_requests(accepted_rows)
    preview_cp = _confirmed_carpool(_named(target_owner, normalized_trip), accepted, with_geometry=True) if accepted else None
    # No confirmed riders yet (the common case right after sharing a fresh
    # code) — still show the driver's own real route rather than nothing,
    # same "your own trip is real regardless of riders" rule used everywhere
    # else (see isConfirmedEvent).
    solo = _solo_route(normalized_trip) if preview_cp is None else None
    contact_ids = [target_id] + [r["rider_event_id"] for r in accepted_rows]
    contacts = [c for c in (_contact_for_trip(cid) for cid in contact_ids) if c is not None]
    seats_available = max(0, normalized_trip.seats - sum(r.seats for r in accepted))
    return InvitePreview(
        driver_username=db.get_username(target_owner), trip=target_trip, days=days, is_private=is_private,
        preview_carpool=preview_cp, solo_route=solo, contacts=contacts,
        seats_available=seats_available,
    )


class InviteRoutePreviewResponse(BaseModel):
    """The REAL combined route/itinerary a redeemer would get by joining this
    code's driver, computed from their chosen home — before they've submitted
    anything. Lets the Confirm screen show what accepting the invite actually
    looks like (route + timeline), not just a generic solo commute."""

    feasible: bool
    carpool: Carpool | None = None
    reason: str | None = None
    # Driver + already-accepted riders' contact cards (photo/avatar_emoji),
    # for the preview map — Trip itself carries neither.
    contacts: list[ContactOut] = []


@app.get("/invite/route-preview", response_model=InviteRoutePreviewResponse)
def invite_route_preview(
    code: str, owner: str, home_lat: float, home_lng: float,
    home_label: str | None = None, seats: int = 1, share_ok: bool = True,
) -> InviteRoutePreviewResponse:
    """Preview the combined route the redeemer would actually get, from their
    chosen home — before the rider event is even created. Builds a synthetic
    (never persisted) rider Trip whose pickup/arrival windows are copied
    straight from the driver's own trip, exactly like the real rider event
    `POST /invite/redeem` goes on to create (see the client's
    `prefillFromDriverTrip`) — so this preview matches what redeeming
    actually produces, not an approximation.
    """
    code = code.strip().upper()
    target = db.get_event_by_invite_code(code)
    if target is None:
        raise HTTPException(404, "invalid invite code")
    target_id, target_owner, target_trip = target
    if target_owner == owner:
        raise HTTPException(400, "that's your own invite code")
    if target_trip.role != Role.DRIVER:
        raise HTTPException(400, "only a driver's invite code can be redeemed")
    _owner, _days, normalized_trip = db.get_event(target_id)
    accepted_rows = db.requests_by_driver_event(target_id, "accepted")
    accepted = _riders_from_requests(accepted_rows)
    driver_trip = _named(target_owner, normalized_trip)
    synthetic_rider = normalized_trip.model_copy(update={
        "id": "preview", "family": db.get_username(owner) or "You", "role": Role.RIDER,
        "origin": Location(lat=home_lat, lng=home_lng, label=home_label),
        "seats": seats, "share_ok": share_ok,
    })
    preview_cp = _fits_with_current(driver_trip, accepted, synthetic_rider, with_geometry=True)
    contact_ids = [target_id] + [r["rider_event_id"] for r in accepted_rows]
    contacts = [c for c in (_contact_for_trip(cid) for cid in contact_ids) if c is not None]
    if preview_cp is None:
        return InviteRoutePreviewResponse(
            feasible=False,
            reason="no departure time fits your pickup and arrival windows alongside this driver's car",
            contacts=contacts,
        )
    return InviteRoutePreviewResponse(feasible=True, carpool=preview_cp, contacts=contacts)


@app.post("/invite/redeem", response_model=RedeemInviteResponse)
def redeem_invite(body: RedeemInviteBody) -> RedeemInviteResponse:
    """Join a DRIVER's event directly via its invite code, instead of the
    normal candidate-matching flow. Only drivers share codes (a rider sharing
    one wouldn't make sense — there's nothing to "join" on their side), so the
    redeemer's own event must be a rider event — see `GET /invite/preview` for
    prefilling that event so it actually matches the driver's trip.

    By default, immediately accepts the resulting request — the driver
    explicitly shared this code with this specific person, so there's
    normally no separate decision left to make (unlike browsing candidates,
    where the driver hasn't agreed to anything yet). A driver who's turned
    OFF `auto_accept_invites` (see the Preferences settings) instead gets it
    as a normal pending request in their incoming list, same as anyone who
    found them via candidate matching. The driver can see the code was used
    via `EventOut.invite_redeemed_by` either way.
    """
    code = body.code.strip().upper()
    target = db.get_event_by_invite_code(code)
    if target is None:
        raise HTTPException(404, "invalid invite code")
    target_id, target_owner, target_trip = target
    if target_trip.role != Role.DRIVER:
        raise HTTPException(400, "only a driver's invite code can be redeemed")
    my_ev = db.get_event(body.my_event_id)
    if my_ev is None or my_ev[0] != body.owner:
        raise HTTPException(404, "no such event for this owner")
    my_owner, _my_days, my_trip = my_ev
    if my_trip.role != Role.RIDER:
        raise HTTPException(400, "redeeming a driver's code requires one of your rider events")
    if target_owner == body.owner:
        raise HTTPException(400, "that's your own invite code")
    # Re-validate that this rider actually fits the driver's car alongside
    # everyone already accepted — the SAME feasibility gate the normal accept
    # path runs (see respond_request). Redeeming auto-accepts, so skipping this
    # produced a genuinely broken state: when the redeemer's home/time couldn't
    # be worked into the driver's route, the matcher (unable to seat everyone)
    # silently dropped the redeemer from the confirmed car — leaving them
    # looking at the driver's OTHER rider as if it were their own ride, able to
    # cancel/modify a trip they were never actually in. Refuse up front instead,
    # matching the "no departure time fits…" the redeem preview already showed.
    #
    # Use db.get_event(target_id), NOT the `target_trip` from
    # get_event_by_invite_code: the latter returns the raw stored datetimes,
    # while get_event normalizes a recurring event's dates to the shared anchor
    # day the rest of the app (and my_trip, fetched the same way) uses. Mixing
    # the two put the driver on a different calendar day than the rider and made
    # every recurring redeem look infeasible.
    driver_ev_norm = db.get_event(target_id)
    driver_trip = _named(target_owner, driver_ev_norm[2]) if driver_ev_norm else _named(target_owner, target_trip)
    current = _riders_from_requests(db.requests_by_driver_event(target_id, "accepted"))
    if _fits_with_current(driver_trip, current, _named(my_owner, my_trip)) is None:
        raise HTTPException(
            409,
            "your home and times don't fit this driver's route — there's no "
            "schedule that still picks everyone up in their window",
        )
    rider_event_id, driver_event_id, initiated_by = body.my_event_id, target_id, "rider"
    rid = _create_request_checked(
        body.owner, rider_event_id, driver_event_id, initiated_by, body.message, via_invite_code=code,
    )
    auto_accept = db.auto_accepts_invites(target_owner)
    if auto_accept:
        db.set_request_status(rid, target_owner, "accepted")
        # One confirmation line only — the chat already has a persistent
        # "View latest request" button at the top, so the extra tappable
        # EVENT_CARD_TEXT message just doubled up every accept (see the
        # chat-spam cleanup).
        db.add_message(rid, target_owner, "✅ Ride accepted!")
        db.cancel_sibling_requests(rider_event_id, rid)
    return RedeemInviteResponse(
        request_id=rid, driver_event_id=driver_event_id, rider_event_id=rider_event_id, accepted=auto_accept,
    )


@app.get("/preview-route", response_model=CandidateDriver)
def preview_route(owner: str, rider_event_id: str, driver_event_id: str) -> CandidateDriver:
    """The would-be carpool for one specific (rider, driver) pair, WITH road geometry.

    Candidate lists deliberately skip the OSRM road-path fetch (it's per-candidate
    and expensive). When the user drills into the confirm step for ONE choice, the
    client asks here for the same preview but with real `route_geometry`, so the
    mini-map draws the actual route instead of straight lines. `owner` must be a
    party to the pair (the rider or the driver).
    """
    rider_ev = db.get_event(rider_event_id)
    driver_ev = db.get_event(driver_event_id)
    if rider_ev is None or rider_ev[2].role != Role.RIDER:
        raise HTTPException(404, "no such rider event")
    if driver_ev is None or driver_ev[2].role != Role.DRIVER:
        raise HTTPException(404, "no such driver event")
    if owner not in (rider_ev[0], driver_ev[0]):
        raise HTTPException(403, "you must be a party to this pair")
    driver_trip = _named(driver_ev[0], driver_ev[2])
    rider = _named(rider_ev[0], rider_ev[2])
    current = _riders_from_requests(db.requests_by_driver_event(driver_event_id, "accepted"))
    cur_cp = _confirmed_carpool(driver_trip, current, with_geometry=False)
    cur_detour = cur_cp.total_detour_minutes if cur_cp and cur_cp.total_detour_minutes else 0.0
    preview = _confirmed_carpool(driver_trip, [*current, rider], with_geometry=True)
    if preview is None or not any(r.id == rider.id for r in preview.riders):
        raise HTTPException(409, "this rider no longer fits that car")
    # `owner` is whichever party is looking at this preview — exclude THEM
    # from `contacts` (they already know their own avatar) rather than
    # always excluding the rider, so this works whether a rider is
    # confirming a request or a driver is confirming an invite.
    self_id = rider_event_id if owner == rider_ev[0] else driver_event_id
    return CandidateDriver(
        driver_event_id=driver_event_id,
        driver_username=db.get_username(driver_ev[0]),
        added_minutes=(preview.total_detour_minutes or 0.0) - cur_detour,
        preview_carpool=preview,
        contact=_contact_for_trip(driver_event_id),
        contacts=_member_contacts(preview, self_id),
    )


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
        except OsrmError:
            geometry = None
    try:
        duration = _router.duration_minutes(origin, dest)
    except OsrmError:
        duration = None
    return SoloRoute(geometry=geometry, duration_minutes=duration)


@app.get("/events/{event_id}/rider-candidates", response_model=CandidatesResponse)
def event_rider_candidates(event_id: str, owner: str) -> CandidatesResponse:
    """Riders a driver could invite: people heading the driver's way who fit, with
    the detour they'd add. Mirror of /candidates, from the driver's side."""
    ev = db.get_event(event_id)
    if ev is None or ev[0] != owner:
        raise HTTPException(404, "no such event for this owner")
    if ev[2].role != Role.DRIVER:
        return CandidatesResponse(candidates=[])
    my_days = ev[1]
    driver_trip = _named(owner, ev[2])
    current = _riders_from_requests(db.requests_by_driver_event(event_id, "accepted"))
    cur_cp = _confirmed_carpool(driver_trip, current, with_geometry=False)
    cur_detour = cur_cp.total_detour_minutes if cur_cp and cur_cp.total_detour_minutes else 0.0

    out: list[CandidateDriver] = []
    for r_id, r_owner, r_days, r_trip in db.events_excluding_owner_with_days(owner):
        if r_trip.role != Role.RIDER:
            continue
        # Skip riders already linked to this driver (invited/asked/riding).
        link = db.request_between(r_id, event_id)
        if link is not None and link["status"] in ("pending", "accepted"):
            continue
        rider = _named(r_owner, r_trip)
        # Recurrence-aware: a rider who never travels a day this driver
        # actually drives can't be a candidate at all.
        if not days_overlap(my_days, driver_trip, r_days, r_trip):
            continue
        if not _compatible_addition(driver_trip, current, rider):
            continue
        preview = _confirmed_carpool(driver_trip, [*current, rider], with_geometry=False)
        if preview is None or not any(rr.id == rider.id for rr in preview.riders):
            continue
        out.append(
            CandidateDriver(
                driver_event_id=r_id,  # here this carries the RIDER event id
                driver_username=db.get_username(r_owner),
                added_minutes=(preview.total_detour_minutes or 0.0) - cur_detour,
                preview_carpool=preview,
                contact=_contact_for_trip(r_id),
                contacts=_member_contacts(preview, driver_trip.id),
            )
        )
    out.sort(key=lambda c: (c.added_minutes if c.added_minutes is not None else 1e9))
    return CandidatesResponse(candidates=out)


class MultiPreviewResponse(BaseModel):
    """The combined route for several riders, in a chosen pickup order."""

    feasible: bool
    carpool: Carpool | None = None
    reason: str | None = None       # why it's infeasible, when feasible is False


@app.get("/events/{event_id}/multi-preview", response_model=MultiPreviewResponse)
def multi_preview(event_id: str, owner: str, rider_event_ids: str) -> MultiPreviewResponse:
    """Preview the combined route for several of a driver's linked riders, in a
    chosen pickup order — so a driver weighing several pending requests can see
    what taking more than one together looks like, and compare pickup orders,
    before deciding who to accept. `rider_event_ids` is a comma-separated list
    of RIDER event ids in the desired pickup order; each must already be linked
    to this driver event by a pending or accepted request.
    """
    ev = db.get_event(event_id)
    if ev is None or ev[0] != owner:
        raise HTTPException(404, "no such event for this owner")
    if ev[2].role != Role.DRIVER:
        raise HTTPException(400, "only a driver event can preview multiple riders")
    ids = [i for i in rider_event_ids.split(",") if i]
    if len(ids) < 2:
        raise HTTPException(422, "give at least two rider event ids to compare an order")

    driver_trip = _named(owner, ev[2])
    riders: list[Trip] = []
    for rid in ids:
        link = db.request_between(rid, event_id)
        if link is None or link["status"] not in ("pending", "accepted"):
            raise HTTPException(404, f"rider {rid} is not linked to this driver event")
        r_ev = db.get_event(rid)
        if r_ev is None:
            raise HTTPException(404, f"no such rider event {rid}")
        riders.append(_named(r_ev[0], r_ev[2]))

    if sum(r.seats for r in riders) > driver_trip.seats:
        return MultiPreviewResponse(feasible=False, reason="not enough seats for everyone in this order")
    if any(not r.share_ok for r in riders):
        return MultiPreviewResponse(feasible=False, reason="one of these riders opted out of sharing a car")

    cp = _carpool_for_order(driver_trip, riders, with_geometry=True)
    if cp is None:
        return MultiPreviewResponse(
            feasible=False,
            reason="no departure time fits everyone's pickup and arrival windows in this order",
        )
    return MultiPreviewResponse(feasible=True, carpool=cp)


class ReorderRequest(BaseModel):
    owner: str                       # must be the driver
    rider_event_ids: list[str]       # EXACTLY the currently-accepted riders, in the new order


@app.post("/events/{event_id}/reorder", response_model=MultiPreviewResponse)
def reorder_pickups(event_id: str, body: ReorderRequest) -> MultiPreviewResponse:
    """Commit a new pickup order for a driver's CONFIRMED carpool.

    Unlike `/multi-preview` (which never persists anything), this actually
    changes the itinerary everyone sees going forward — meant to be called after
    the driver has previewed an order they like. Refuses (without saving) if the
    new order isn't feasible, or doesn't list exactly the currently-accepted
    riders (no dropping or adding someone through this endpoint).
    """
    ev = db.get_event(event_id)
    if ev is None or ev[0] != body.owner:
        raise HTTPException(404, "no such event for this owner")
    if ev[2].role != Role.DRIVER:
        raise HTTPException(400, "only a driver event can reorder pickups")

    accepted_rows = db.requests_by_driver_event(event_id, "accepted")
    accepted_ids = {r["rider_event_id"] for r in accepted_rows}
    if set(body.rider_event_ids) != accepted_ids or len(body.rider_event_ids) != len(accepted_ids):
        raise HTTPException(422, "must list exactly the currently accepted riders, once each")

    driver_trip = _named(body.owner, ev[2])
    riders: list[Trip] = []
    for rid in body.rider_event_ids:
        r_ev = db.get_event(rid)
        if r_ev is None:
            raise HTTPException(404, f"no such rider event {rid}")
        riders.append(_named(r_ev[0], r_ev[2]))

    cp = _carpool_for_order(driver_trip, riders, with_geometry=True)
    if cp is None:
        return MultiPreviewResponse(
            feasible=False,
            reason="no departure time fits everyone's pickup and arrival windows in this order",
        )
    db.set_pickup_order(event_id, body.rider_event_ids)
    # Notify every accepted rider — their pickup time/position just changed,
    # not just an abstract "order" the driver can see.
    eta_text = f" New ETA {_fmt_hhmm(cp.estimated_arrival)}." if cp.estimated_arrival else ""
    for r in accepted_rows:
        db.add_message(r["id"], body.owner, f"🔄 Pickup order updated.{eta_text}")
    return MultiPreviewResponse(feasible=True, carpool=cp)


class LocationUpdate(BaseModel):
    owner: str       # must be the driver
    lat: float
    lng: float


@app.post("/events/{event_id}/location")
def post_location(event_id: str, body: LocationUpdate) -> dict[str, bool]:
    """A driver reports their current position while en route.

    Riders confirmed to this car see it as a live pin (`EventOut.driver_location`,
    polled like everything else — no push, just the existing 8s refresh).
    """
    ev = db.get_event(event_id)
    if ev is None or ev[0] != body.owner:
        raise HTTPException(404, "no such event for this owner")
    if ev[2].role != Role.DRIVER:
        raise HTTPException(400, "only a driver event can share a location")
    db.set_driver_location(event_id, body.lat, body.lng)
    return {"ok": True}


# --- ride requests (accept / decline) --------------------------------------
class RequestOut(BaseModel):
    """One request, from `owner`'s point of view (pending decision, or a
    cancellation notice — see `_request_out`).

    `initiated_by` says who started it, for display only. `counterpart_*` is
    always the OTHER party relative to `owner` (computed from `owner`'s actual
    row membership — rider or driver — not from who initiated, so this is
    correct whether `owner` is the decider OR the initiator, e.g. when reading
    a cancellation notice about a ride they themselves asked for).
    """

    id: str
    status: str
    initiated_by: str = "rider"
    rider_username: str | None = None
    driver_username: str | None = None
    counterpart_username: str | None = None
    counterpart_owner: str | None = None      # the other party's account id — chat is keyed by this
    cancelled_by_username: str | None = None  # who backed out, when status='cancelled'
    rider_event_id: str
    driver_event_id: str
    trip: Trip            # the counterpart's trip
    message: str | None = None              # optional note from whoever acted
    contact: ContactOut | None = None       # the counterpart's contact card
    # Decision support: what accepting would do.
    added_minutes: float | None = None      # extra detour this rider adds
    preview_carpool: Carpool | None = None  # the timeline if they accept


class RequestsResponse(BaseModel):
    requests: list[RequestOut]


def _request_out(r, owner: str) -> RequestOut | None:
    """Build an `owner`-facing RequestOut — the OTHER party is always the
    counterpart, regardless of who initiated or who's deciding."""
    rider_event = db.get_event(r["rider_event_id"])
    driver_event = db.get_event(r["driver_event_id"])
    if rider_event is None or driver_event is None:
        return None  # a side deleted their event; skip the stale request
    preview, added = _accept_preview(r)
    rider_username = db.get_username(r["rider_owner"])
    driver_username = db.get_username(r["driver_owner"])
    if owner == r["rider_owner"]:
        counter_username, counter_owner, counter_trip, counter_event_id = (
            driver_username, r["driver_owner"], _named(driver_event[0], driver_event[2]), r["driver_event_id"]
        )
    else:
        counter_username, counter_owner, counter_trip, counter_event_id = (
            rider_username, r["rider_owner"], _named(rider_event[0], rider_event[2]), r["rider_event_id"]
        )
    cancelled_by_username = db.get_username(r["cancelled_by"]) if r["cancelled_by"] else None
    return RequestOut(
        id=r["id"], status=r["status"], initiated_by=r["initiated_by"],
        rider_username=rider_username, driver_username=driver_username,
        counterpart_username=counter_username, counterpart_owner=counter_owner,
        cancelled_by_username=cancelled_by_username,
        rider_event_id=r["rider_event_id"], driver_event_id=r["driver_event_id"],
        trip=counter_trip, message=r["message"],
        contact=_contact_for_trip(counter_event_id),
        added_minutes=added, preview_carpool=preview,
    )


@app.get("/requests/incoming", response_model=RequestsResponse)
def incoming_requests(owner: str, status: str = "pending") -> RequestsResponse:
    """Requests `owner` needs to act on: pending decisions (rider asks, or
    driver invitations) for most statuses, or — for `status='cancelled'` —
    cancellation NOTICES about rides cancelled by the OTHER party (symmetric:
    either party can cancel an accepted ride now, so this isn't decider-only).
    """
    rows = (
        db.cancellation_notices_for(owner) if status == "cancelled"
        else db.requests_to_decide(owner, status)
    )
    out = [_request_out(r, owner) for r in rows]
    return RequestsResponse(requests=[r for r in out if r is not None])


@app.get("/requests/{request_id}", response_model=RequestOut)
def get_request(request_id: str, owner: str) -> RequestOut:
    """One request, from `owner`'s point of view — used to jump straight from
    a chat thread to its request detail (a chat is always about exactly one
    request, regardless of its current status). Registered AFTER
    `/requests/incoming` — a path-param route here would otherwise swallow
    that literal path too (`request_id="incoming"`)."""
    r = db.get_request(request_id)
    if r is None or owner not in (r["rider_owner"], r["driver_owner"]):
        raise HTTPException(404, "no such request for this owner")
    out = _request_out(r, owner)
    if out is None:
        raise HTTPException(404, "no such request for this owner")
    return out


class RespondRequest(BaseModel):
    owner: str                       # must be the driver the request was sent to
    decision: str                    # "accept" | "decline"


@app.post("/requests/{request_id}/respond")
def respond_request(request_id: str, req: RespondRequest) -> dict[str, bool]:
    """Driver accepts or declines a ride request (or a rider accepts/declines
    a driver-initiated invite — same endpoint, either direction).

    Accepting is re-validated against feasibility right here, not just
    trusted from whatever preview the client last fetched: two requests can
    each look individually fine against an EMPTY or partially-full car, but
    still not both fit together once combined (a detour that's fine alone
    eats into the next rider's own pickup window, etc.). Without this check,
    accepting a second overlapping request used to silently drop one of the
    two accepted riders out of the driver's actual matched car the next time
    it was recomputed — both sides still showed "accepted," but only one of
    them was really getting picked up.
    """
    if req.decision not in ("accept", "decline"):
        raise HTTPException(422, "decision must be 'accept' or 'decline'")
    if req.decision == "accept":
        r = db.get_request(request_id)
        if r is None:
            raise HTTPException(404, "no such request for this driver")
        # A request only ever moves pending -> accepted. Re-accepting one
        # that's since been declined, cancelled, or already accepted would
        # skip the feasibility re-check below (which is deliberately scoped
        # to the pending->accepted transition) and could resurrect a stale
        # link against a car that's since filled up or an event that's gone
        # — e.g. a driver who declines a rider, fills the car with others,
        # then taps a stale "accept" would silently overfill it. Reject any
        # non-pending accept outright. (set_request_status enforces the same
        # 'pending' guard at the DB level, so two racing accepts can't both
        # win either.)
        if r["status"] != "pending":
            raise HTTPException(409, "this request is no longer pending — it can't be accepted")
        driver_ev = db.get_event(r["driver_event_id"])
        rider_ev = db.get_event(r["rider_event_id"])
        # Belt-and-suspenders alongside `cancel_pending_requests_for_event`
        # (which auto-declines a pending request the moment either side's
        # event is marked done): reject an accept here too, in case a stale
        # pending request somehow survived — accepting against an event
        # that's already moved to History would produce exactly the ghost
        # match this whole check exists to prevent (one side "accepted"
        # with nothing real on the other end).
        if db.is_completed_early(r["driver_event_id"]) or db.is_completed_early(r["rider_event_id"]):
            raise HTTPException(409, "this ride was already marked done on one side and can no longer be accepted")
        if driver_ev is not None and rider_ev is not None:
            driver_trip = _named(driver_ev[0], driver_ev[2])
            new_rider = _named(rider_ev[0], rider_ev[2])
            current = _riders_from_requests(
                db.requests_by_driver_event(r["driver_event_id"], "accepted")
            )
            if _fits_with_current(driver_trip, current, new_rider) is None:
                raise HTTPException(
                    409,
                    "accepting this would no longer fit your current car — "
                    "check your other accepted riders' schedules first",
                )
    status = "accepted" if req.decision == "accept" else "declined"
    ok = db.set_request_status(request_id, req.owner, status)
    if not ok:
        raise HTTPException(404, "no such request for this driver")
    cancelled = 0
    if status == "accepted":
        # A single system line announcing the accept, so the chat has a record
        # of the ride actually being confirmed. The redundant tappable
        # EVENT_CARD_TEXT card that used to follow it was removed — the chat
        # already carries a persistent "View latest request" button, so the
        # extra message just flooded the thread on every accept.
        db.add_message(request_id, req.owner, "✅ Ride accepted!")
        # The rider got a ride — withdraw their other outstanding asks so two
        # drivers don't both hold a seat for them.
        r = db.get_request(request_id)
        if r is not None:
            cancelled = db.cancel_sibling_requests(r["rider_event_id"], request_id)
    return {"ok": True, "siblings_cancelled": cancelled}


class CancelRequest(BaseModel):
    owner: str                  # whoever is cancelling (rider or driver — see below)
    message: str | None = None  # optional note left for the other party


@app.post("/requests/{request_id}/cancel")
def cancel_request(request_id: str, body: CancelRequest) -> dict[str, bool]:
    """Cancel a ride. While PENDING, only the INITIATOR may withdraw their own
    outstanding ask/invite. Once ACCEPTED, EITHER party may back out — a
    driver dropping a confirmed rider matters just as much as the rider
    cancelling on the driver.

    This genuinely updates the trip: the rider drops out of any confirmed car
    (carpools are rebuilt from accepted requests, so the seat is freed and the
    driver's itinerary updates on their next poll). An optional note is left
    for the other party, who sees a cancellation notice
    (`GET /requests/incoming?status=cancelled`) regardless of who initiated
    the original request.
    """
    r = db.get_request(request_id)
    was_accepted = r is not None and r["status"] == "accepted"
    ok = db.cancel_request(request_id, body.owner, body.message)
    if not ok:
        raise HTTPException(404, "no cancellable request for this owner")
    # A system message in the chat, so there's a record of the cancellation
    # itself — not just whatever optional note came with it (which may be
    # empty). Only for an actually-confirmed ride; a withdrawn PENDING ask
    # never had a ride to lose, so it doesn't merit the same "❌" treatment.
    if was_accepted:
        db.add_message(request_id, body.owner, "❌ Ride cancelled.")
        # Anyone ELSE still in the same car has a real stake in this too —
        # the cancellation just changed their seat-mates and likely their
        # ETA, not just the driver's and the cancelling party's own thread.
        driver_event_id = r["driver_event_id"]
        driver_ev = db.get_event(driver_event_id)
        remaining = [
            row for row in db.requests_by_driver_event(driver_event_id, "accepted")
            if row["id"] != request_id
        ]
        if driver_ev is not None and remaining:
            driver_trip = _named(driver_ev[0], driver_ev[2])
            cp = _confirmed_carpool(driver_trip, _riders_from_requests(remaining), with_geometry=False)
            eta_text = f" New ETA {_fmt_hhmm(cp.estimated_arrival)}." if cp and cp.estimated_arrival else ""
            # Whoever got dropped is always the RIDER on the original
            # request, regardless of which party (rider or driver) actually
            # initiated the cancel.
            dropped_name = db.get_username(r["rider_owner"]) or "A rider"
            for row in remaining:
                db.add_message(row["id"], driver_ev[0], f"ℹ️ {dropped_name} is no longer in this car.{eta_text}")
    return {"ok": True}


@app.delete("/requests/{request_id}")
def dismiss_request(request_id: str, owner: str) -> dict[str, bool]:
    """Either party removes a request row (e.g. a driver clearing a cancel notice)."""
    return {"deleted": db.delete_request(request_id, owner)}


class RateRequest(BaseModel):
    owner: str   # must be the rider on this request
    stars: int   # 1..5


@app.post("/requests/{request_id}/rate")
def rate_request(request_id: str, body: RateRequest) -> dict[str, bool]:
    """A rider rates the driver after a confirmed ride. One rating per ride;
    rating again replaces the previous value."""
    if not (1 <= body.stars <= 5):
        raise HTTPException(422, "stars must be between 1 and 5")
    r = db.get_request(request_id)
    if r is None or r["rider_owner"] != body.owner:
        raise HTTPException(404, "no such request for this rider")
    if r["status"] != "accepted":
        raise HTTPException(400, "you can only rate a confirmed ride")
    db.rate_driver(request_id, body.owner, r["driver_owner"], body.stars)
    return {"ok": True}


# --- chat (messages on a request thread) -----------------------------------
class MessageOut(BaseModel):
    """One chat message, from the reader's point of view (`mine` = I sent it)."""

    id: str
    request_id: str            # which specific request this message was posted on
    sender_username: str | None = None
    body: str
    created_at: str
    mine: bool


class MessagesResponse(BaseModel):
    messages: list[MessageOut]


class SendMessageBody(BaseModel):
    owner: str       # must be a party to the request (rider or driver)
    body: str


def _require_party(request_id: str, owner: str):
    """Fetch the request and ensure `owner` is the rider or driver on it (else 403/404)."""
    r = db.get_request(request_id)
    if r is None:
        raise HTTPException(404, "no such request")
    if owner not in (r["rider_owner"], r["driver_owner"]):
        raise HTTPException(403, "you are not part of this conversation")
    return r


def _message_out(row, owner: str) -> MessageOut:
    return MessageOut(
        id=row["id"], request_id=row["request_id"], sender_username=db.get_username(row["sender_owner"]),
        body=row["body"], created_at=row["created_at"],
        mine=row["sender_owner"] == owner,
    )


@app.get("/requests/{request_id}/messages", response_model=MessagesResponse)
def get_messages(request_id: str, owner: str) -> MessagesResponse:
    """The chat thread for a request — readable by its rider and driver only.

    Works for a PENDING request (so a rider can ask "can you leave 5 min earlier?"
    before the driver accepts) as well as a confirmed ride.
    """
    _require_party(request_id, owner)
    msgs = [_message_out(m, owner) for m in db.list_messages(request_id)]
    db.mark_read(request_id, owner)  # opening the thread clears its unread badge
    return MessagesResponse(messages=msgs)


@app.post("/requests/{request_id}/messages", response_model=MessageOut)
def post_message(request_id: str, body: SendMessageBody) -> MessageOut:
    """Send a chat message on a request thread (rider or driver)."""
    _require_party(request_id, body.owner)
    text = body.body.strip()
    if not text:
        raise HTTPException(422, "message body is empty")
    row = db.add_message(request_id, body.owner, text)
    return _message_out(row, body.owner)


@app.get("/chats/{counterpart_owner}/messages", response_model=MessagesResponse)
def get_chat_with(counterpart_owner: str, owner: str) -> MessagesResponse:
    """The FULL conversation with one other account, spanning every ride
    request that ever linked the two of you — a chat is a relationship
    between two people, not a single ride, so asking the same driver again
    later continues this same thread instead of starting a new empty one.
    """
    msgs = [_message_out(m, owner) for m in db.messages_between_owners(owner, counterpart_owner)]
    db.mark_read_between(owner, counterpart_owner)
    return MessagesResponse(messages=msgs)


@app.post("/chats/{counterpart_owner}/messages", response_model=MessageOut)
def post_chat_with(counterpart_owner: str, body: SendMessageBody) -> MessageOut:
    """Send a message in the conversation with one other account — attaches
    to whichever request between you is most recent (chat needs some request
    row to live on; which one is an implementation detail the reader never
    sees, since messages are always read back as one combined thread)."""
    request_id = db.latest_request_id_between(body.owner, counterpart_owner)
    if request_id is None:
        raise HTTPException(404, "no request has ever linked these two accounts")
    text = body.body.strip()
    if not text:
        raise HTTPException(422, "message body is empty")
    row = db.add_message(request_id, body.owner, text)
    return _message_out(row, body.owner)


class ChatSummary(BaseModel):
    """One conversation in the chat inbox — keyed by the OTHER ACCOUNT, not
    by any single ride request (see the chat-by-counterpart functions in
    db.py). Asking the same person again later continues this same entry
    instead of starting a new, empty-looking one."""

    counterpart_owner: str
    counterpart_username: str | None = None
    status: str                       # the most recent linking request's status
    last_body: str | None = None
    last_at: str | None = None
    unread: int = 0


class ChatsResponse(BaseModel):
    chats: list[ChatSummary]
    total_unread: int = 0


@app.get("/chats", response_model=ChatsResponse)
def list_chats(owner: str) -> ChatsResponse:
    """All my conversations, most recently active first, each with its
    unread count — drives the chat inbox/badge. One entry per COUNTERPART
    (combining every request that ever linked the two of us), not per
    individual ride request.
    """
    seen: set[str] = set()
    chats: list[ChatSummary] = []
    for r in db.requests_for_owner(owner):  # newest request first
        counterpart = r["driver_owner"] if owner == r["rider_owner"] else r["rider_owner"]
        if counterpart in seen:
            continue
        seen.add(counterpart)
        # The most recent MESSAGE might actually be on an older request with
        # this same counterpart (e.g. they just replied in an older thread),
        # so look across every request between us, not just this newest one.
        all_msgs = db.messages_between_owners(owner, counterpart)
        if not all_msgs:
            continue  # no messages with this person at all — not a conversation
        last = all_msgs[-1]
        chats.append(ChatSummary(
            counterpart_owner=counterpart,
            counterpart_username=db.get_username(counterpart),
            status=r["status"],
            last_body=last["body"], last_at=last["created_at"],
            unread=db.unread_count_between(owner, counterpart),
        ))
    chats.sort(key=lambda c: c.last_at or "", reverse=True)
    return ChatsResponse(chats=chats, total_unread=sum(c.unread for c in chats))
