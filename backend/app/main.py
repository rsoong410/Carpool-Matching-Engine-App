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
from app.models import Carpool, Location, Role, TimeWindow, Trip
# The planning layer (split out of this file): routing setup, leg-participant
# building, solve/persist/freeze orchestration, and the plan view paths.
from app.planning import (
    ProposedLegOut,
    ProposeGroupEventResponse,
    _add_geometry,
    _auto_solve,
    _cluster_wait_min,
    _decorate_solver_inputs,
    _effective_ret_leave,
    _geometry,
    _leg_out_from_latest_generation,
    _leg_participants,
    _leg_passed,
    _legs_view,
    _ret_time_overrides,
    _router,
    _solve_and_persist_leg,
    _viewer_leg_carpool,
)
from app.routing import OsrmError


_geocoder = NominatimGeocoder()
_log = logging.getLogger("carpool.routing")

# Stand up the database on startup.
db.init_db()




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


@app.delete("/groups/{group_id}")
def delete_group(group_id: str, owner: str) -> dict[str, bool]:
    """Delete a whole group — owner only. Its membership + group chat go with
    it; events posted to the group are detached (they survive as code-only
    events), so nobody loses a ride they'd joined."""
    row = db.get_group(group_id)
    if row is None:
        raise HTTPException(404, "no such group")
    if row["owner"] != owner:
        raise HTTPException(403, "only the group's owner can delete it")
    return {"deleted": db.delete_group(group_id)}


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
    # MY family's return pickup time ("my kid gets out at 6:00") — return
    # times vary per family now. None = the event's default lets-out time
    # (ret_leave_at on the event). The solver clusters families whose times
    # are within the event's cluster_wait_min of each other into shared cars.
    ret_leave_at: datetime | None = None
    ret_destination: Location | None = None
    can_drive_out: bool = False
    prefers_drive_out: bool = False
    can_drive_ret: bool = False
    prefers_drive_ret: bool = False
    # Seats you'd OFFER others if you drive; party_size = how many of you need
    # the ride. Distinct on purpose — the solver decides your role, so one
    # number can't mean both (see models.Trip).
    seats: int = Field(1, ge=1)
    party_size: int = Field(1, ge=1)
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
    ret_leave_at: datetime | None = None     # their own return pickup time; None = event default
    ret_destination: Location | None = None  # None = dropped at their origin
    can_drive_out: bool
    prefers_drive_out: bool
    can_drive_ret: bool
    prefers_drive_ret: bool
    seats: int
    party_size: int
    share_ok: bool
    join_outbound: bool
    join_return: bool
    status: str  # 'joined' | 'left'
    photo_base64: str | None = None  # so every map/participant list can show a real look
    avatar_emoji: str | None = None  # fallback when there's no photo
    # Fairness surface: legs this family has actually driven in the last 30
    # days (across ALL their events — total household load). The solver uses
    # the same ledger to prefer drivers who haven't pulled a shift lately.
    drives_this_month: int = 0


class AvailabilityOut(BaseModel):
    """One family's per-date drive answer — see occurrence_availability.
    `state` is the OUTBOUND leg's drive answer, `state_ret` the RETURN leg's
    — independent questions, independent answers."""

    owner: str
    occ_date: str
    state: str | None = None      # 'yes' | 'no' | 'unsure' | null = unanswered
    state_ret: str | None = None  # same, for the return leg
    ride_leg: str | None = None
    ride_count: int | None = None
    seats_offered: int | None = None       # open seats driving the outbound
    seats_offered_ret: int | None = None   # open seats driving the return
    # Per-DATE return pickup time ("Tuesday my kid gets out at 6:00") — the
    # weekly prompt writes these; overrides the participant's own default.
    ret_leave_at: datetime | None = None
    # Per-DATE outbound earliest-leave ("Wednesday we can't leave before 7:40").
    out_earliest_leave: datetime | None = None


class ExceptionOut(BaseModel):
    """One family's per-date drop-out — see occurrence_exceptions."""

    owner: str
    occ_date: str
    leg: str  # 'outbound' | 'return' | 'both'


class CarPinOut(BaseModel):
    """One family's manual car choice ("put me in Sarah's car") — see
    car_pins. A pin is a hard preference the solver honors when feasible;
    the UI can compare against the solved plan to show "couldn't seat you
    with them"."""

    owner: str
    leg: str  # 'outbound' | 'return'
    occ_date: str | None = None  # None = every occurrence
    target_driver_owner: str
    target_driver_username: str | None = None


class JoinRequestOut(BaseModel):
    """A pending request to join a leg, awaiting the affected driver's yes.
    Shipped on GroupEventOut so the REQUESTER sees their own "waiting" state and
    the APPROVER (the affected driver) sees the incoming ask."""

    id: str
    requester_owner: str
    requester_username: str | None = None
    leg: str  # 'outbound' | 'return'
    approver_owner: str
    seats: int
    party_size: int = 1  # how many of them need the ride
    can_drive: bool
    # The requester's chosen times — let the approver preview the would-be
    # route (POST /join-preview) before saying yes.
    out_earliest_leave: datetime | None = None
    ret_home_by: datetime | None = None
    ret_leave_at: datetime | None = None  # their own return pickup time; None = event default


class DriveRequestOut(BaseModel):
    """A pending request from a rider to take over DRIVING a leg — the current
    driver (`approver_owner`) must accept the switch. `from_now_on` = also become
    the persistent default driver, not just for this one occurrence."""

    id: str
    requester_owner: str
    requester_username: str | None = None
    leg: str  # 'outbound' | 'return'
    approver_owner: str
    approver_username: str | None = None
    from_now_on: bool
    occ_date: str | None = None


class GroupEventOut(BaseModel):
    id: str
    group_id: str | None = None
    owner: str  # the creator's owner id
    title: str | None = None
    emoji: str | None = None  # chosen event emoji (replaces 🏁 in the UI)
    destination: Location
    days: list[int]
    two_way: bool
    out_arrive_by: datetime                 # the single shared "be there by" time
    ret_leave_at: datetime | None = None    # DEFAULT lets-out time (two_way only) —
                                            # each family may override with their own
    # Return-leg clustering knob: families whose pickup times are within this
    # many minutes of each other may share a car (the earlier one waits).
    cluster_wait_min: int = 20
    created_at: datetime                     # when the event was created — a recurring
                                             # series has no occurrences before this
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
    join_requests: list[JoinRequestOut] = []
    drive_requests: list[DriveRequestOut] = []
    # Every manual "I want to ride in X's car" pin on the event — the client
    # marks the chosen car and offers "back to auto-assign".
    car_pins: list[CarPinOut] = []


class GroupEventsResponse(BaseModel):
    group_events: list[GroupEventOut]


def _participant_out(
    row,
    drive_counts: dict[str, int] | None = None,
    usernames: dict[str, str | None] | None = None,
    profiles: dict[str, dict] | None = None,
) -> ParticipantOut:
    """`usernames`/`profiles` are batch lookups the caller already made (one
    query for the whole event) — falling back to per-row queries only when
    absent, so no call site quietly regresses to N+1."""
    ret_destination = None
    if row["ret_dest_lat"] is not None and row["ret_dest_lng"] is not None:
        ret_destination = Location(
            lat=row["ret_dest_lat"], lng=row["ret_dest_lng"], label=row["ret_dest_label"] or ""
        )
    profile = profiles.get(row["owner"]) if profiles is not None else db.get_profile(row["owner"])
    username = usernames.get(row["owner"]) if usernames is not None else db.get_username(row["owner"])
    return ParticipantOut(
        id=row["id"], owner=row["owner"], username=username,
        origin=Location(lat=row["origin_lat"], lng=row["origin_lng"], label=row["origin_label"] or ""),
        out_earliest_leave=row["out_earliest_leave"], ret_home_by=row["ret_home_by"],
        ret_leave_at=(row["ret_leave_at"] if "ret_leave_at" in row.keys() else None),
        ret_destination=ret_destination,
        can_drive_out=bool(row["can_drive_out"]), prefers_drive_out=bool(row["prefers_drive_out"]),
        can_drive_ret=bool(row["can_drive_ret"]), prefers_drive_ret=bool(row["prefers_drive_ret"]),
        seats=row["seats"],
        party_size=(row["party_size"] if "party_size" in row.keys() and row["party_size"] else 1),
        share_ok=bool(row["share_ok"]),
        join_outbound=bool(row["join_outbound"]), join_return=bool(row["join_return"]),
        status=row["status"],
        photo_base64=profile["photo_base64"] if profile else None,
        avatar_emoji=profile["avatar_emoji"] if profile else None,
        drives_this_month=(drive_counts or {}).get(row["owner"], 0),
    )


def _group_event_out(row, joined: bool = True) -> GroupEventOut:
    participants = db.list_participants(row["id"])
    joins = db.list_join_requests(row["id"])
    drives = db.list_drive_requests(row["id"])
    pins = db.list_car_pins(row["id"])
    # This runs for EVERY event on EVERY 8s poll — so every per-person lookup
    # is batched into one query per kind (names, profiles, fairness counts)
    # instead of a connection per person (the old N+1, flagged in HANDOFF).
    month_ago = (datetime.now().date() - timedelta(days=30)).isoformat()
    counts = db.drive_counts([p["owner"] for p in participants], month_ago)
    profiles = db.get_profiles([p["owner"] for p in participants])
    usernames = db.get_usernames(
        [p["owner"] for p in participants]
        + [j["requester_owner"] for j in joins]
        + [d["requester_owner"] for d in drives] + [d["approver_owner"] for d in drives]
        + [c["target_driver_owner"] for c in pins]
    )
    return GroupEventOut(
        id=row["id"], group_id=row["group_id"], owner=row["owner"], title=row["title"],
        emoji=row["emoji"] if "emoji" in row.keys() else None,
        destination=Location(lat=row["dest_lat"], lng=row["dest_lng"], label=row["dest_label"] or ""),
        days=json.loads(row["days"]), two_way=bool(row["two_way"]),
        out_arrive_by=row["out_arrive_by"], ret_leave_at=row["ret_leave_at"],
        cluster_wait_min=(row["cluster_wait_min"] if "cluster_wait_min" in row.keys() else 20),
        created_at=row["created_at"],
        invite_code=row["invite_code"], joined=joined,
        participants=[_participant_out(p, counts, usernames, profiles) for p in participants],
        availability=[
            AvailabilityOut(
                owner=a["owner"], occ_date=a["occ_date"], state=a["state"], state_ret=a["state_ret"],
                ride_leg=a["ride_leg"], ride_count=a["ride_count"], seats_offered=a["seats_offered"],
                seats_offered_ret=(a["seats_offered_ret"] if "seats_offered_ret" in a.keys() else None),
                ret_leave_at=(a["ret_leave_at"] if "ret_leave_at" in a.keys() else None),
                out_earliest_leave=(a["out_earliest_leave"] if "out_earliest_leave" in a.keys() else None),
            )
            for a in db.list_availability(row["id"])
        ],
        exceptions=[
            ExceptionOut(owner=x["owner"], occ_date=x["occ_date"], leg=x["leg"])
            for x in db.list_exceptions(row["id"])
        ],
        join_requests=[
            JoinRequestOut(
                id=j["id"], requester_owner=j["requester_owner"],
                requester_username=usernames.get(j["requester_owner"]),
                leg=j["leg"], approver_owner=j["approver_owner"],
                seats=j["seats"], party_size=(j["party_size"] or 1), can_drive=bool(j["can_drive"]),
                out_earliest_leave=j["out_earliest_leave"], ret_home_by=j["ret_home_by"],
                ret_leave_at=(j["ret_leave_at"] if "ret_leave_at" in j.keys() else None),
            )
            for j in joins
        ],
        drive_requests=[
            DriveRequestOut(
                id=d["id"], requester_owner=d["requester_owner"],
                requester_username=usernames.get(d["requester_owner"]),
                leg=d["leg"], approver_owner=d["approver_owner"],
                approver_username=usernames.get(d["approver_owner"]),
                from_now_on=bool(d["from_now_on"]), occ_date=d["occ_date"],
            )
            for d in drives
        ],
        car_pins=[
            CarPinOut(
                owner=c["owner"], leg=c["leg"], occ_date=c["occ_date"],
                target_driver_owner=c["target_driver_owner"],
                target_driver_username=usernames.get(c["target_driver_owner"]),
            )
            for c in pins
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
    # `out_earliest_leave` / `ret_home_by` left blank means "no preference" —
    # fully unconstrained on that side, not an error. `_leg_participants`
    # fills in a wide-open bound when the stored value is None.
    if body.join_outbound:
        if body.out_earliest_leave is not None and body.out_earliest_leave >= out_arrive_by:
            raise HTTPException(
                422, "your earliest leave time must be before the event's arrive-by time"
            )
    if body.join_return:
        if not two_way:
            raise HTTPException(422, "this event has no return leg to join")
        # A family's OWN return pickup time (None = the event's default
        # lets-out time) can't come before the event even starts, and their
        # be-home-by must leave room after whichever pickup time applies.
        # Times compare by TIME-OF-DAY — the solver re-anchors everything
        # onto the event's anchor date, so the date half of what the client
        # sent is presentation, not meaning.
        if body.ret_leave_at is not None and body.ret_leave_at.time() < out_arrive_by.time():
            raise HTTPException(
                422, "your return pickup time can't be before the event's arrive-by time"
            )
        my_leave_at = body.ret_leave_at or ret_leave_at
        if (
            body.ret_home_by is not None and my_leave_at is not None
            and my_leave_at.time() >= body.ret_home_by.time()
        ):
            raise HTTPException(
                422, "your be-home-by time must be after your return pickup time"
            )


def _participant_fields(body: ParticipantIn) -> dict:
    return {
        "origin_lat": body.origin.lat, "origin_lng": body.origin.lng, "origin_label": body.origin.label,
        "out_earliest_leave": body.out_earliest_leave.isoformat() if body.out_earliest_leave else None,
        "ret_home_by": body.ret_home_by.isoformat() if body.ret_home_by else None,
        "ret_leave_at": body.ret_leave_at.isoformat() if body.ret_leave_at else None,
        "ret_dest_lat": body.ret_destination.lat if body.ret_destination else None,
        "ret_dest_lng": body.ret_destination.lng if body.ret_destination else None,
        "ret_dest_label": body.ret_destination.label if body.ret_destination else None,
        "can_drive_out": int(body.can_drive_out), "prefers_drive_out": int(body.prefers_drive_out),
        "can_drive_ret": int(body.can_drive_ret), "prefers_drive_ret": int(body.prefers_drive_ret),
        "seats": body.seats, "party_size": body.party_size, "share_ok": int(body.share_ok),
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
    ret_leave_at: datetime | None = None    # the DEFAULT lets-out time (two_way only)
    # Return clustering knob: families whose pickup times fall within this
    # many minutes of each other may share a car. 0 = exact-time matches only.
    cluster_wait_min: int = Field(20, ge=0, le=240)
    emoji: str | None = None                # replaces the 🏁 flag on map/itinerary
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
        _participant_fields(body.participant), body.emoji, body.cluster_wait_min,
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


class UpdateGroupEventBody(BaseModel):
    owner: str
    title: str | None = None
    destination: Location
    days: list[int] = []
    two_way: bool = False
    out_arrive_by: datetime
    ret_leave_at: datetime | None = None
    # None = keep the event's current value (so a client that doesn't send
    # the field can't silently reset a tuned knob back to the default).
    cluster_wait_min: int | None = Field(None, ge=0, le=240)
    emoji: str | None = None


@app.patch("/group-events/{group_event_id}", response_model=GroupEventOut)
def update_group_event_endpoint(group_event_id: str, body: UpdateGroupEventBody) -> GroupEventOut:
    """Edit the event's own plan (place, days, times, two-way) — creator only.
    Participants keep their own participation; the whole thing is re-solved
    afterward since a changed place/time can change who fits with whom."""
    row = db.get_group_event(group_event_id)
    if row is None:
        raise HTTPException(404, "no such group event")
    if row["owner"] != body.owner:
        raise HTTPException(403, "only the event's creator can edit it")
    if body.two_way and body.ret_leave_at is None:
        raise HTTPException(422, "ret_leave_at is required for a two-way event")
    db.update_group_event(
        group_event_id, body.title, body.destination.lat, body.destination.lng,
        body.destination.label, body.days, body.two_way, body.out_arrive_by.isoformat(),
        body.ret_leave_at.isoformat() if body.ret_leave_at else None, body.emoji,
        body.cluster_wait_min if body.cluster_wait_min is not None else row["cluster_wait_min"],
    )
    updated = db.get_group_event(group_event_id)
    _auto_solve(updated)
    return _group_event_out(updated)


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


class JoinPreviewBody(BaseModel):
    owner: str
    leg: str  # 'outbound' | 'return'
    out_earliest_leave: datetime | None = None  # outbound only
    ret_home_by: datetime | None = None         # return only
    # Return only: MY OWN boarding time ("my kid gets out at 6:00").
    # None = my standing time if I have one, else the event default.
    ret_leave_at: datetime | None = None
    seats: int = 1        # seats you'd offer OTHERS if you drive this leg
    party_size: int = 1   # how many of you need the ride
    can_drive: bool = False


def _synthetic_leg_participant(ge_row, leg: str, row, body: JoinPreviewBody) -> tuple[LegParticipant, str]:
    """Build ONE LegParticipant for `row`'s owner as if they joined `leg` with
    the inputs in `body` — mirrors _leg_participants' per-row logic but with the
    caller's would-be answers instead of the persisted ones. Returns
    (participant, trip_id) so the caller can find their car in the solve. Used
    only for the non-persisting join PREVIEW."""
    dest = Location(lat=ge_row["dest_lat"], lng=ge_row["dest_lng"], label=ge_row["dest_label"] or "")
    origin = Location(lat=row["origin_lat"], lng=row["origin_lng"], label=row["origin_label"] or "")
    family = db.get_username(row["owner"]) or row["owner"]
    if leg == "outbound":
        arrive_by = ge_row["out_arrive_by"]
        earliest_leave = (
            body.out_earliest_leave.isoformat() if body.out_earliest_leave
            else (datetime.fromisoformat(arrive_by) - timedelta(hours=6)).isoformat()
        )
        trip = Trip(
            id=row["id"], family=family, role=Role.RIDER, origin=origin, destination=dest,
            pickup=TimeWindow(earliest=earliest_leave, latest=arrive_by),
            arrival=TimeWindow(earliest=earliest_leave, latest=arrive_by),
            seats=max(1, body.seats), party_size=max(1, body.party_size), share_ok=bool(row["share_ok"]),
        )
    else:
        home = origin
        if row["ret_dest_lat"] is not None and row["ret_dest_lng"] is not None:
            home = Location(lat=row["ret_dest_lat"], lng=row["ret_dest_lng"], label=row["ret_dest_label"] or "")
        # Their would-be boarding time: the request's own > their standing
        # time > the event default — same precedence (and same anchor-date
        # normalization) as _effective_ret_leave.
        if body.ret_leave_at is not None:
            anchor = (ge_row["ret_leave_at"] or ge_row["out_arrive_by"])[:10]
            leave_at = datetime.fromisoformat(f"{anchor}T{body.ret_leave_at.strftime('%H:%M:%S')}")
        else:
            leave_at = _effective_ret_leave(ge_row, row)
        home_by = body.ret_home_by.isoformat() if body.ret_home_by else (leave_at + timedelta(hours=6)).isoformat()
        if datetime.fromisoformat(home_by) <= leave_at:
            home_by = (leave_at + timedelta(hours=6)).isoformat()
        trip = Trip(
            id=row["id"], family=family, role=Role.RIDER, origin=dest, destination=home,
            pickup=TimeWindow(earliest=leave_at, latest=leave_at + timedelta(minutes=_cluster_wait_min(ge_row))),
            arrival=TimeWindow(earliest=leave_at, latest=home_by),
            seats=max(1, body.seats), party_size=max(1, body.party_size), share_ok=bool(row["share_ok"]),
        )
    return LegParticipant(owner=row["owner"], trip=trip, can_drive=body.can_drive, prefers_to_drive=False), trip.id


def _committed_leg_roles(ge_row, leg: str) -> tuple[set[str], set[str]]:
    """Who currently DRIVES and who's currently ASSIGNED (in any car) on the
    latest persisted generation of this leg (series default), restricted to
    still-live participants. Used to detect whether admitting a newcomer would
    displace any of them."""
    gen = db.latest_generation(ge_row["id"], leg, None)
    if gen == 0:
        return set(), set()
    live = {p.owner for p in _leg_participants(ge_row, leg)[0]}
    drivers: set[str] = set()
    assigned: set[str] = set()
    for a in db.get_assignments(ge_row["id"], leg, None, gen):
        # A car whose DRIVER is no longer live is defunct — its riders aren't
        # actually seated (they have no driver), so they must NOT count as
        # "currently assigned". Counting them was why a join could be wrongly
        # refused as "would bump someone" when in fact there was no driver.
        if a["driver_owner"] not in live:
            continue
        for m in db.assignment_members(a["id"]):
            if m["owner"] not in live:
                continue
            assigned.add(m["owner"])
            if m["seat_role"] == "driver":
                drivers.add(m["owner"])
    return drivers, assigned


def _validate_join_body(body: JoinPreviewBody, ge_row) -> None:
    """The same cross-field time checks `_validate_participant` does, but for a
    per-leg join. Without these an out-of-range time (e.g. "I can leave at
    9:30" for an 8:20 arrive-by) built a backwards TimeWindow and blew up as a
    500 — the join/preview endpoints must reject it as a readable 422 instead."""
    if body.leg == "outbound":
        arrive_by = datetime.fromisoformat(ge_row["out_arrive_by"])
        if body.out_earliest_leave is not None and body.out_earliest_leave >= arrive_by:
            raise HTTPException(
                422,
                f"your earliest leave time must be before the event's arrive-by time ({_hhmm(arrive_by)})",
            )
    else:
        arrive_by = datetime.fromisoformat(ge_row["out_arrive_by"])
        if body.ret_leave_at is not None and body.ret_leave_at.time() < arrive_by.time():
            raise HTTPException(
                422,
                f"your return pickup time can't be before the event starts ({_hhmm(arrive_by)})",
            )
        leave_at = body.ret_leave_at or (
            datetime.fromisoformat(ge_row["ret_leave_at"]) if ge_row["ret_leave_at"] else None
        )
        if body.ret_home_by is not None and leave_at is not None and leave_at.time() >= body.ret_home_by.time():
            raise HTTPException(
                422,
                f"your be-home-by time must be after your return pickup time ({_hhmm(leave_at)})",
            )


def _hhmm(dt: datetime) -> str:
    """'7:45 AM' — for user-facing validation messages."""
    h = dt.hour % 12 or 12
    return f"{h}:{dt.minute:02d} {'AM' if dt.hour < 12 else 'PM'}"


def _solve_leg_with_requester(ge_row, body: JoinPreviewBody, row) -> tuple[Carpool | None, str | None, bool, bool]:
    """Solve `leg` as if the requester joined with `body`'s inputs, WITHOUT
    persisting. Returns (their would-be car with geometry, approver_owner,
    booted):

    - `approver_owner` is who must say yes: the driver taking them on as a
      passenger, OR — when the best plan makes the REQUESTER the driver — the
      current driver they'd bump down to a rider. None when nobody's burdened
      (they'd drive a fresh solo car, or nobody could carry them).
    - `booted` is True only if admitting them would DROP a current member
      ENTIRELY (not merely hand off the wheel) — that's refused outright.

    (None, None, booted) if nobody's car (incl. their own) carries them."""
    mode = "dropoff" if body.leg == "return" else "pickup"
    # Everyone currently on the leg, MINUS the requester (they may be a
    # backed-out participant still in the roster), plus the synthetic "me."
    participants, id_to_owner = _leg_participants(ge_row, body.leg)
    participants = [p for p in participants if p.owner != body.owner]
    synth, synth_id = _synthetic_leg_participant(ge_row, body.leg, row, body)
    participants.append(synth)
    id_to_owner[synth_id] = body.owner

    # Same fairness/pin inputs a real solve would use — the preview must be
    # the plan an approval actually commits.
    _decorate_solver_inputs(ge_row, body.leg, None, participants)
    result = assign_roles(_router, participants, mode)
    new_drivers = {c.driver_owner for c in result.cars}
    new_assigned: set[str] = set()
    for c in result.cars:
        new_assigned.add(c.driver_owner)
        new_assigned.update(id_to_owner.get(r.id) for r in c.carpool.riders)
    cur_drivers, cur_assigned = _committed_leg_roles(ge_row, body.leg)
    booted = bool(cur_assigned - new_assigned)   # dropped entirely — never allowed
    demoted = cur_drivers - new_drivers          # former drivers now just riding — OK w/ their yes

    for car in result.cars:
        rider_owners = {id_to_owner.get(r.id) for r in car.carpool.riders}
        if car.driver_owner == body.owner or body.owner in rider_owners:
            _add_geometry(car.carpool)
            requester_drives = car.driver_owner == body.owner
            if requester_drives:
                # Requester drives — the approver is a driver they displaced.
                # Prefer one now riding in THIS car; else any demoted driver.
                approver = next((o for o in rider_owners if o in demoted), None)
                if approver is None and demoted:
                    approver = sorted(demoted)[0]
            else:
                # Requester rides — the car's driver takes them on.
                approver = car.driver_owner
            return car.carpool, approver, booted, requester_drives
    return None, None, booted, False


@app.post("/group-events/{group_event_id}/join-preview", response_model=Carpool | None)
def join_preview(group_event_id: str, body: JoinPreviewBody) -> Carpool | None:
    """The route/itinerary you'd get IF you joined this leg with these inputs —
    solved fresh WITH you added, but never persisted. Returns the car you'd end
    up in (with road geometry), or null if nobody could carry you. Powers the
    "route if accepted" preview on the request-to-join screen."""
    ge_row = db.get_group_event(group_event_id)
    if ge_row is None:
        raise HTTPException(404, "no such group event")
    if body.leg not in ("outbound", "return"):
        raise HTTPException(422, "leg must be 'outbound' or 'return'")
    if body.leg == "return" and not ge_row["two_way"]:
        raise HTTPException(422, "this event has no return leg")
    row = db.get_participant(group_event_id, body.owner)
    if row is None:
        raise HTTPException(404, "you haven't joined this event yet")
    _validate_join_body(body, ge_row)
    carpool, _approver, booted, req_drives = _solve_leg_with_requester(ge_row, body, row)
    # Hide the route only when a plain RIDER join would drop a seated family
    # (rare, and not worth showing). A join where the requester DRIVES is always
    # offered — taking over the wheel legitimately reshuffles the plan.
    return None if (booted and not req_drives) else carpool


def _commit_join(ge_row, row, body: JoinPreviewBody) -> None:
    """Actually put the requester on the leg with their chosen inputs, keeping
    the OTHER leg's membership as-is, then re-solve everything."""
    leg = body.leg
    fields = {
        "seats": max(1, body.seats),
        "party_size": max(1, body.party_size),
        "join_outbound": 1 if leg == "outbound" else int(bool(row["join_outbound"])),
        "join_return": 1 if leg == "return" else int(bool(row["join_return"])),
    }
    if leg == "outbound":
        fields["out_earliest_leave"] = body.out_earliest_leave.isoformat() if body.out_earliest_leave else None
        fields["can_drive_out"] = int(body.can_drive)
    else:
        fields["ret_home_by"] = body.ret_home_by.isoformat() if body.ret_home_by else None
        fields["ret_leave_at"] = body.ret_leave_at.isoformat() if body.ret_leave_at else None
        fields["can_drive_ret"] = int(body.can_drive)
    db.upsert_participant(ge_row["id"], body.owner, fields)
    _auto_solve(ge_row)


@app.post("/group-events/{group_event_id}/join-request")
def create_join_request_endpoint(group_event_id: str, body: JoinPreviewBody) -> dict:
    """Ask to join a leg. If admitting you would put you in an EXISTING driver's
    car, that driver must approve first (a pending join_request is created and
    you stay OUT of the route until they say yes). If nobody's car is affected
    — you'd drive yourself, or there's simply no driver to burden — it's
    committed immediately. Returns {status: 'pending'|'approved'}."""
    ge_row = db.get_group_event(group_event_id)
    if ge_row is None:
        raise HTTPException(404, "no such group event")
    if body.leg not in ("outbound", "return"):
        raise HTTPException(422, "leg must be 'outbound' or 'return'")
    if body.leg == "return" and not ge_row["two_way"]:
        raise HTTPException(422, "this event has no return leg")
    row = db.get_participant(group_event_id, body.owner)
    if row is None:
        raise HTTPException(404, "you haven't joined this event yet")
    _validate_join_body(body, ge_row)

    _carpool, approver_owner, booted, req_drives = _solve_leg_with_requester(ge_row, body, row)
    # A plain RIDER join that would knock a seated family out is refused. But a
    # join where the requester DRIVES (taking over the wheel) is allowed even if
    # it reshuffles — the current driver they'd bump approves it, and anyone the
    # new plan can't seat just becomes "looking for a driver," not blocked.
    if booted and not req_drives:
        raise HTTPException(
            409,
            "Joining would bump someone out of this carpool entirely. Ask them to make room, "
            "or start your own ride.",
        )
    # Approver = whoever's burdened: the driver taking you on, OR the current
    # driver you'd bump to a rider (join-as-driver). If nobody's burdened —
    # you'd drive a fresh car, or nobody could carry you — commit immediately.
    if approver_owner is None or approver_owner == body.owner:
        _commit_join(ge_row, row, body)
        return {"status": "approved"}
    db.create_join_request(
        group_event_id, body.owner, body.leg, approver_owner,
        body.out_earliest_leave.isoformat() if body.out_earliest_leave else None,
        body.ret_home_by.isoformat() if body.ret_home_by else None,
        max(1, body.seats), body.can_drive, max(1, body.party_size),
        body.ret_leave_at.isoformat() if body.ret_leave_at else None,
    )
    return {"status": "pending"}


class RespondJoinRequestBody(BaseModel):
    owner: str
    decision: str  # 'approve' | 'reject'


@app.post("/group-events/{group_event_id}/join-request/{request_id}/respond", response_model=GroupEventOut)
def respond_join_request(group_event_id: str, request_id: str, body: RespondJoinRequestBody) -> GroupEventOut:
    """The affected driver (or the event creator) approves/rejects a pending
    join. Approve ALWAYS admits the requester and re-solves (if no car can take
    them, they're in but unmatched — the leg shows "Looking for a driver");
    reject just drops the request. Either way the request row is cleared, so
    the card always clears and Accept always visibly does something."""
    if body.decision not in ("approve", "reject"):
        raise HTTPException(422, "decision must be 'approve' or 'reject'")
    ge_row = db.get_group_event(group_event_id)
    req = db.get_join_request(request_id)
    if ge_row is None or req is None or req["group_event_id"] != group_event_id:
        raise HTTPException(404, "no such join request")
    if body.owner not in (req["approver_owner"], ge_row["owner"]):
        raise HTTPException(403, "only the affected driver or the event creator can decide this")
    if body.decision == "approve":
        row = db.get_participant(group_event_id, req["requester_owner"])
        if row is None:
            raise HTTPException(404, "the requester is no longer a participant")
        preview = JoinPreviewBody(
            owner=req["requester_owner"], leg=req["leg"],
            out_earliest_leave=req["out_earliest_leave"], ret_home_by=req["ret_home_by"],
            ret_leave_at=(req["ret_leave_at"] if "ret_leave_at" in req.keys() else None),
            seats=req["seats"], party_size=(req["party_size"] or 1), can_drive=bool(req["can_drive"]),
        )
        # Approve ALWAYS admits them. It used to UNDO the join and keep the
        # request pending whenever the re-solve couldn't seat them — which made
        # tapping "Accept" look like it did nothing at all (the request stayed,
        # the plan was unchanged). Now they're in either way: if no car can take
        # them yet they simply show up as unmatched, and the leg renders the
        # "⏳ Looking for a driver" state — a visible, actionable outcome.
        _commit_join(ge_row, row, preview)
    db.delete_join_request(request_id)
    return _group_event_out(db.get_group_event(group_event_id))


# --- Request to DRIVE a leg (take over from the current driver) --------------

def _driver_of_my_car(ge_row, leg: str, owner: str, occ_date: str | None) -> str | None:
    """The driver owner of the car `owner` currently rides in on this leg (the
    person they'd be asking to hand over the wheel), or None."""
    generation = db.latest_generation(ge_row["id"], leg, occ_date)
    if generation == 0 and occ_date is not None:
        occ_date = None
        generation = db.latest_generation(ge_row["id"], leg, occ_date)
    if generation == 0:
        return None
    for a in db.get_assignments(ge_row["id"], leg, occ_date, generation):
        if any(m["owner"] == owner for m in db.assignment_members(a["id"])):
            return a["driver_owner"]
    return None


def _carpool_if_requester_drives(
    ge_row, leg: str, requester_owner: str, occ_date: str | None = None,
) -> Carpool | None:
    """The car that would form if `requester_owner` took over driving THIS leg —
    the SAME people who are in their current car stay together, just with the
    requester now at the wheel and the old driver riding along. Not persisted;
    powers the switch preview both parties see.

    We keep the current car's roster (rather than re-solving the whole event)
    because a plain re-solve would hand a second able driver their own car and
    drop them from the requester's route — the exact "the person I'm switching
    with vanishes from the map" bug. Forcing everyone else to ride guarantees the
    switch is previewed as an in-place hand-over."""
    mode = "dropoff" if leg == "return" else "pickup"
    participants, _ = _leg_participants(
        ge_row, leg, ret_overrides=_ret_time_overrides(ge_row["id"], occ_date)
    )
    part_by_owner = {p.owner: p for p in participants}
    if requester_owner not in part_by_owner:
        return None

    # Who is currently in the requester's car on this leg? (Falls back to the
    # whole leg if there's no persisted assignment yet.)
    generation = db.latest_generation(ge_row["id"], leg, occ_date)
    if generation == 0 and occ_date is not None:
        occ_date = None
        generation = db.latest_generation(ge_row["id"], leg, occ_date)
    car_owners: list[str] | None = None
    if generation != 0:
        for a_row in db.get_assignments(ge_row["id"], leg, occ_date, generation):
            members = db.assignment_members(a_row["id"])
            if any(m["owner"] == requester_owner for m in members):
                car_owners = [m["owner"] for m in members if m["owner"] in part_by_owner]
                break
    if car_owners is None:
        car_owners = [p.owner for p in participants]

    # Requester drives; everyone else in that car is forced to ride with them.
    forced = [
        LegParticipant(
            owner=o, trip=part_by_owner[o].trip,
            can_drive=(o == requester_owner), prefers_to_drive=(o == requester_owner),
        )
        for o in car_owners
    ]
    result = assign_roles(_router, forced, mode)
    for car in result.cars:
        if car.driver_owner == requester_owner:
            _add_geometry(car.carpool)
            return car.carpool
    return None


class DriveRequestBody(BaseModel):
    owner: str
    leg: str  # 'outbound' | 'return'
    from_now_on: bool = False
    occ_date: str | None = None  # the occurrence this switch is for (one-time)


@app.post("/group-events/{group_event_id}/drive-request")
def create_drive_request_endpoint(group_event_id: str, body: DriveRequestBody) -> dict:
    """A rider asks to take over DRIVING a leg. The current driver of their car
    must accept. Returns {status:'pending'} — or 400 if there's no other driver
    to take over from (you'd already be driving, or nobody is)."""
    ge_row = db.get_group_event(group_event_id)
    if ge_row is None:
        raise HTTPException(404, "no such group event")
    if body.leg not in ("outbound", "return"):
        raise HTTPException(422, "leg must be 'outbound' or 'return'")
    if db.get_participant(group_event_id, body.owner) is None:
        raise HTTPException(404, "you haven't joined this event yet")
    current_driver = _driver_of_my_car(ge_row, body.leg, body.owner, body.occ_date)
    if current_driver is None or current_driver == body.owner:
        raise HTTPException(400, "there's no other driver on this leg to take over from")
    db.create_drive_request(
        group_event_id, body.owner, body.leg, current_driver, body.from_now_on, body.occ_date,
    )
    return {"status": "pending"}


@app.get("/group-events/{group_event_id}/drive-preview", response_model=Carpool | None)
def drive_preview(group_event_id: str, request_id: str) -> Carpool | None:
    """The route/itinerary that would result if the drive request's requester
    took the wheel — shown to the approver before they accept."""
    ge_row = db.get_group_event(group_event_id)
    req = db.get_drive_request(request_id)
    if ge_row is None or req is None or req["group_event_id"] != group_event_id:
        raise HTTPException(404, "no such drive request")
    return _carpool_if_requester_drives(ge_row, req["leg"], req["requester_owner"], req["occ_date"])


@app.get("/group-events/{group_event_id}/would-drive", response_model=Carpool | None)
def would_drive_preview(group_event_id: str, owner: str, leg: str) -> Carpool | None:
    """The route/itinerary that WOULD result if `owner` drove `leg` — a preview
    BEFORE they send a switch request ("want to see what that looks like?")."""
    ge_row = db.get_group_event(group_event_id)
    if ge_row is None:
        raise HTTPException(404, "no such group event")
    if leg not in ("outbound", "return"):
        raise HTTPException(422, "leg must be 'outbound' or 'return'")
    return _carpool_if_requester_drives(ge_row, leg, owner)


@app.post("/group-events/{group_event_id}/drive-request/{request_id}/respond", response_model=GroupEventOut)
def respond_drive_request(group_event_id: str, request_id: str, body: RespondJoinRequestBody) -> GroupEventOut:
    """The current driver (or the event creator) accepts/rejects a switch.
    Accept + from_now_on → the requester becomes the persistent default driver
    (prefers_drive), the old driver steps back. Accept for a single occurrence →
    a per-date drive override (requester yes / old driver no) for that date.
    Either way the request row is cleared."""
    if body.decision not in ("approve", "reject"):
        raise HTTPException(422, "decision must be 'approve' or 'reject'")
    ge_row = db.get_group_event(group_event_id)
    req = db.get_drive_request(request_id)
    if ge_row is None or req is None or req["group_event_id"] != group_event_id:
        raise HTTPException(404, "no such drive request")
    if body.owner not in (req["approver_owner"], ge_row["owner"]):
        raise HTTPException(403, "only the current driver or the event creator can decide this")
    if body.decision == "approve":
        leg = req["leg"]
        requester = req["requester_owner"]
        approver = req["approver_owner"]
        if req["from_now_on"] or not req["occ_date"]:
            # Persistent hand-over: the requester prefers to drive this leg from
            # now on; the old driver steps back to a plain rider preference.
            can_col = "can_drive_out" if leg == "outbound" else "can_drive_ret"
            pref_col = "prefers_drive_out" if leg == "outbound" else "prefers_drive_ret"
            join_col = "join_outbound" if leg == "outbound" else "join_return"
            db.upsert_participant(group_event_id, requester, {can_col: 1, pref_col: 1, join_col: 1})
            db.upsert_participant(group_event_id, approver, {pref_col: 0})
            _auto_solve(ge_row)
        else:
            # Just this occurrence: a per-date drive override.
            db.set_occurrence_availability(group_event_id, requester, req["occ_date"], leg, "yes")
            db.set_occurrence_availability(group_event_id, approver, req["occ_date"], leg, "no")
            _solve_and_persist_leg(ge_row, leg, req["occ_date"])
    db.delete_drive_request(request_id)
    return _group_event_out(db.get_group_event(group_event_id))


@app.delete("/group-events/{group_event_id}/drive-request/{request_id}", response_model=GroupEventOut)
def cancel_drive_request(group_event_id: str, request_id: str, owner: str) -> GroupEventOut:
    """The REQUESTER withdraws their own pending drive-switch (before it's
    answered). Only the person who asked can cancel; nothing to re-solve since
    a pending request never changed the plan."""
    ge_row = db.get_group_event(group_event_id)
    req = db.get_drive_request(request_id)
    if ge_row is None or req is None or req["group_event_id"] != group_event_id:
        raise HTTPException(404, "no such drive request")
    if owner != req["requester_owner"]:
        raise HTTPException(403, "only the person who asked can cancel this request")
    db.delete_drive_request(request_id)
    return _group_event_out(db.get_group_event(group_event_id))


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


class ProposeGroupEventBody(BaseModel):
    owner: str
    occ_date: str | None = None  # None = the series-wide default proposal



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



@app.get("/group-events/{group_event_id}/assignments", response_model=ProposeGroupEventResponse)
def get_group_event_assignments(group_event_id: str, owner: str, occ_date: str | None = None) -> ProposeGroupEventResponse:
    """View the current proposal(s) without triggering a fresh solve — e.g.
    to open the review screen, or after a poll tick. `occ_date` views a
    specific date's override (see .../skip) instead of the series default."""
    ge_row = db.get_group_event(group_event_id)
    participant = db.get_participant(group_event_id, owner)
    if ge_row is None or participant is None or participant["status"] != "joined":
        raise HTTPException(404, "no such group event for this owner")
    return _legs_view(ge_row, occ_date)



@app.get("/group-events/{group_event_id}/my-route", response_model=Carpool | None)
def my_leg_route(group_event_id: str, owner: str, leg: str, occ_date: str | None = None) -> Carpool | None:
    """The route/itinerary to draw for ME on one leg, from my own point of view
    (a return-leg rider's view stops at their own drop-off) — real road geometry,
    no duplicate markers. None if I'm not in a car on this leg."""
    ge_row = db.get_group_event(group_event_id)
    if ge_row is None:
        raise HTTPException(404, "no such group event")
    if leg not in ("outbound", "return"):
        raise HTTPException(422, "leg must be 'outbound' or 'return'")
    return _viewer_leg_carpool(ge_row, owner, leg, occ_date)


class RespondAssignmentBody(BaseModel):
    owner: str
    decision: str  # 'accept' | 'decline'
    # Driver-only nuance on decline: "I can't DRIVE, but I can still ride."
    # Turns off their can-drive for the leg (someone else takes the wheel if
    # anyone can) instead of removing them from the leg entirely.
    still_ride: bool = False
    # 'series' (default) = the change sticks going forward (static flags).
    # 'occurrence' = JUST this date, via a per-date override, leaving the
    # series default untouched — needs `occ_date`.
    scope: str = "series"
    occ_date: str | None = None


@app.post("/assignments/{assignment_id}/respond", response_model=ProposedLegOut | None)
def respond_assignment(assignment_id: str, body: RespondAssignmentBody) -> ProposedLegOut | None:
    """Accept or decline YOUR OWN row in a proposed car.

    Declining ("Can't do this ride") means you're not doing that leg — driver
    OR rider: your leg-join flag is toggled off and everything is re-solved,
    so you're removed from the route/map/roster everywhere. Re-join later via
    the leg's "Request to join" (or by editing your participation).

    The driver case used to only re-solve the one occurrence being viewed
    with an ephemeral exclude-as-driver — which the very next auto-solve
    forgot (reinstating the driver who said no), and which left the OLD
    generation in place as a ghost route whenever nobody else could drive
    (an empty solve persisted zero rows). Backing out is backing out.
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

    if status == "declined":
        ge_row = db.get_group_event(assignment["group_event_id"])
        gid = assignment["group_event_id"]
        if ge_row is not None:
            leg = assignment["leg"]
            # JUST this date — a per-date override, series default untouched.
            if body.scope == "occurrence" and body.occ_date:
                if body.still_ride and member["seat_role"] == "driver":
                    # Can't drive THAT DATE (still ride) — availability 'no'.
                    db.set_occurrence_availability(gid, body.owner, body.occ_date, leg, "no")
                else:
                    # Not on this leg THAT DATE at all — a per-date skip.
                    db.add_occurrence_exception(gid, body.owner, body.occ_date, leg)
                _solve_and_persist_leg(ge_row, leg, body.occ_date)
                return _leg_out_from_latest_generation(ge_row, leg, body.occ_date)
            # GOING FORWARD (series) — the static flags.
            if body.still_ride and member["seat_role"] == "driver":
                # "I can't drive, but I can still ride": stop being a driver
                # candidate for this leg (durably — can-drive off, hand down),
                # stay joined as a rider. The re-solve hands the wheel to
                # whoever else can drive; if nobody can, the leg empties into
                # the looking-for-a-driver state.
                can_col = "can_drive_out" if leg == "outbound" else "can_drive_ret"
                pref_col = "prefers_drive_out" if leg == "outbound" else "prefers_drive_ret"
                db.upsert_participant(gid, body.owner, {can_col: 0, pref_col: 0})
            else:
                # Drop them from this leg entirely. Re-solve EVERY generation
                # (series default + each dated one) via _auto_solve, not just
                # the one occ_date being viewed — otherwise the main screen
                # (series default) and the detail sheet (a specific date)
                # could disagree, showing them still in a car on one view
                # after they'd backed out on another.
                leg_col = "join_outbound" if leg == "outbound" else "join_return"
                db.upsert_participant(gid, body.owner, {leg_col: 0})
            _auto_solve(ge_row)
            return _leg_out_from_latest_generation(ge_row, leg, assignment["occ_date"])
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
    leg: str        # 'outbound' | 'return' — which drive question this answers
    state: str      # 'yes' | 'no' | 'unsure'
    # The day sheet's riding details — leg/count display-only for now;
    # the per-date TIMES (pickup, earliest-leave) ARE solver inputs (the same
    # overrides the weekly prompt writes).
    ride_leg: str | None = None
    ride_count: int | None = None
    seats_offered: int | None = None
    seats_offered_ret: int | None = None
    ret_leave_at: datetime | None = None       # this day's pick-up time
    out_earliest_leave: datetime | None = None  # this day's earliest-leave


@app.post("/group-events/{group_event_id}/availability", response_model=ProposeGroupEventResponse)
def set_availability(group_event_id: str, body: SetAvailabilityBody) -> ProposeGroupEventResponse:
    """Answer "can you drive there?" or "can you drive back?" for one
    occurrence — independent questions, independent answers (`leg` picks
    which). Only that leg is re-solved; the other's plan is untouched."""
    if body.leg not in ("outbound", "return"):
        raise HTTPException(422, "leg must be 'outbound' or 'return'")
    if body.state not in ("yes", "no", "unsure"):
        raise HTTPException(422, "state must be 'yes', 'no', or 'unsure'")
    if body.ride_leg is not None and body.ride_leg not in ("outbound", "return", "both"):
        raise HTTPException(422, "ride_leg must be 'outbound', 'return', or 'both'")
    ge_row = db.get_group_event(group_event_id)
    participant = db.get_participant(group_event_id, body.owner)
    if ge_row is None or participant is None or participant["status"] != "joined":
        raise HTTPException(404, "no such group event for this owner")
    if body.leg == "return" and not ge_row["two_way"]:
        raise HTTPException(422, "this event has no return leg")
    arrive_by = datetime.fromisoformat(ge_row["out_arrive_by"])
    if body.ret_leave_at is not None and body.ret_leave_at.time() < arrive_by.time():
        raise HTTPException(422, f"the pick-up time can't be before the event starts ({_hhmm(arrive_by)})")
    if body.out_earliest_leave is not None and body.out_earliest_leave.time() >= arrive_by.time():
        raise HTTPException(422, f"the earliest-leave time must be before arrival ({_hhmm(arrive_by)})")
    db.set_occurrence_availability(
        group_event_id, body.owner, body.occ_date, body.leg, body.state,
        body.ride_leg, body.ride_count, body.seats_offered,
        body.ret_leave_at.isoformat() if body.ret_leave_at else None,
        body.out_earliest_leave.isoformat() if body.out_earliest_leave else None,
        body.seats_offered_ret,
    )
    return _resolve_affected_legs(ge_row, body.occ_date, body.leg)


@app.delete("/group-events/{group_event_id}/availability", response_model=ProposeGroupEventResponse)
def clear_availability(group_event_id: str, owner: str, occ_date: str) -> ProposeGroupEventResponse:
    """Back to the static default for that date, re-solved."""
    ge_row = db.get_group_event(group_event_id)
    participant = db.get_participant(group_event_id, owner)
    if ge_row is None or participant is None or participant["status"] != "joined":
        raise HTTPException(404, "no such group event for this owner")
    db.clear_occurrence_availability(group_event_id, owner, occ_date)
    return _resolve_affected_legs(ge_row, occ_date, "both")


# --- Car pins (manual "I want to hop in this car") ---------------------------
# The hybrid-assignment half the solver can't decide: a family looks at the
# assigned cars and says "put us with Sarah." The pin is a HARD preference the
# solver honors when feasible (see group_matcher's policy); when it can't be,
# assignment falls back to automatic and the pin row stays so the client can
# say "we couldn't seat you with them."

class PinCarBody(BaseModel):
    owner: str
    leg: str                       # 'outbound' | 'return'
    occ_date: str | None = None    # None = every occurrence of the series
    target_driver_owner: str       # whose car they want to ride in


def _resolve_pin_change(ge_row, leg: str, occ_date: str | None) -> ProposeGroupEventResponse:
    """Re-solve after a pin was set or cleared: a dated pin re-solves just
    that date's leg; a series pin re-runs the whole auto-solve (the default
    plus every dated generation). Returns the refreshed view either way."""
    if occ_date:
        _solve_and_persist_leg(ge_row, leg, occ_date)
    else:
        _auto_solve(ge_row)
    return _legs_view(ge_row, occ_date)


@app.post("/group-events/{group_event_id}/pin", response_model=ProposeGroupEventResponse)
def pin_car(group_event_id: str, body: PinCarBody) -> ProposeGroupEventResponse:
    """Choose a specific driver's car for a leg (series-wide or one date),
    then re-solve so the plan reflects the choice immediately."""
    if body.leg not in ("outbound", "return"):
        raise HTTPException(422, "leg must be 'outbound' or 'return'")
    ge_row = db.get_group_event(group_event_id)
    participant = db.get_participant(group_event_id, body.owner)
    if ge_row is None or participant is None or participant["status"] != "joined":
        raise HTTPException(404, "no such group event for this owner")
    if body.leg == "return" and not ge_row["two_way"]:
        raise HTTPException(422, "this event has no return leg")
    if body.target_driver_owner == body.owner:
        raise HTTPException(422, "you can't pin yourself — volunteer to drive instead")
    target = db.get_participant(group_event_id, body.target_driver_owner)
    if target is None or target["status"] != "joined":
        raise HTTPException(404, "that driver isn't part of this event")
    db.set_car_pin(group_event_id, body.owner, body.leg, body.occ_date, body.target_driver_owner)
    return _resolve_pin_change(ge_row, body.leg, body.occ_date)


@app.delete("/group-events/{group_event_id}/pin", response_model=ProposeGroupEventResponse)
def unpin_car(group_event_id: str, owner: str, leg: str, occ_date: str | None = None) -> ProposeGroupEventResponse:
    """Back to automatic assignment for that leg/scope, re-solved. Idempotent
    — clearing a pin that isn't there is a no-op, not an error."""
    if leg not in ("outbound", "return"):
        raise HTTPException(422, "leg must be 'outbound' or 'return'")
    ge_row = db.get_group_event(group_event_id)
    participant = db.get_participant(group_event_id, owner)
    if ge_row is None or participant is None or participant["status"] != "joined":
        raise HTTPException(404, "no such group event for this owner")
    db.clear_car_pin(group_event_id, owner, leg, occ_date)
    return _resolve_pin_change(ge_row, leg, occ_date)


# --- The weekly prompt ("what's your schedule this week?") --------------------
# Once a week the app asks each family for the week ahead: which days they're
# riding, which days they could drive (each way), and each day's pickup time.
# The ANSWERS are ordinary per-date rows (occurrence_exceptions +
# occurrence_availability) — the same model every other per-date feature
# already reads — ingested as one batch, then each touched date is re-solved
# with fairness weighing in (see _decorate_solver_inputs).

def _week_start_of(d: datetime) -> str:
    """ISO date of the Monday of `d`'s week — the canonical week key."""
    day = d.date()
    return (day - timedelta(days=day.weekday())).isoformat()


def _occurrence_dates_in_week(ge_row, week_start: str) -> list[str]:
    """The real ISO dates in [week_start, +6 days] this event runs on."""
    days = json.loads(ge_row["days"])
    start = datetime.fromisoformat(week_start).date()
    created = datetime.fromisoformat(ge_row["created_at"]).date()
    out = []
    for delta in range(7):
        d = start + timedelta(days=delta)
        if d < created:
            continue  # the series didn't exist yet
        if days:
            if ((d.weekday() + 1) % 7) in days:  # Python Mon=0 -> app Sun=0
                out.append(d.isoformat())
        elif d.isoformat() == ge_row["out_arrive_by"][:10]:
            out.append(d.isoformat())
    return out


class WeeklyPromptEventOut(BaseModel):
    """One joined event the family should answer the weekly prompt for."""

    group_event_id: str
    title: str | None = None
    emoji: str | None = None
    place: str
    two_way: bool
    out_arrive_by: datetime
    default_ret_leave_at: datetime | None = None  # the event's lets-out default
    my_ret_leave_at: datetime | None = None       # their standing per-family time
    my_out_earliest_leave: datetime | None = None  # their standing earliest-leave (outbound)
    days: list[int] = []                          # weekday pattern (0=Sun..6=Sat); [] = one-time
    occ_dates: list[str] = []                     # this week's real dates
    submitted: bool = False                       # already answered this week?


class WeeklyPromptResponse(BaseModel):
    week_start: str
    events: list[WeeklyPromptEventOut] = []


@app.get("/weekly-prompt", response_model=WeeklyPromptResponse)
def weekly_prompt(owner: str, week_start: str | None = None) -> WeeklyPromptResponse:
    """What the weekly prompt should ask THIS family: every joined event that
    runs during the week (default: the current week), with its dates and
    whether they've already answered. The client prompts for the ones with
    `submitted == False`."""
    # The week to PLAN: the current week on a weekday, but the week AHEAD on
    # the weekend — a Sunday prompt defaulting to the already-finished week
    # read as "it opened for last week."
    now = datetime.now()
    default_week = _week_start_of(now + timedelta(days=2)) if now.weekday() >= 5 else _week_start_of(now)
    week = week_start or default_week
    events: list[WeeklyPromptEventOut] = []
    for ge_row in db.list_group_events_for_owner(owner):
        if not ge_row["joined"]:
            continue
        occ_dates = _occurrence_dates_in_week(ge_row, week)
        if not occ_dates:
            continue
        mine = db.get_participant(ge_row["id"], owner)
        events.append(WeeklyPromptEventOut(
            group_event_id=ge_row["id"], title=ge_row["title"],
            emoji=ge_row["emoji"] if "emoji" in ge_row.keys() else None,
            place=ge_row["dest_label"] or "the event",
            two_way=bool(ge_row["two_way"]),
            out_arrive_by=ge_row["out_arrive_by"],
            default_ret_leave_at=ge_row["ret_leave_at"],
            my_ret_leave_at=(
                mine["ret_leave_at"] if mine is not None and "ret_leave_at" in mine.keys() else None
            ),
            my_out_earliest_leave=(
                mine["out_earliest_leave"]
                if mine is not None and "out_earliest_leave" in mine.keys() else None
            ),
            # The full weekday pattern — the client's day bubbles render EVERY
            # day the event runs (disabling past ones), not just the dates
            # still ahead this week (occ_dates skips pre-creation days, which
            # made a freshly-created Mon–Fri event show only Wed–Fri bubbles).
            days=json.loads(ge_row["days"]),
            occ_dates=occ_dates,
            submitted=db.get_weekly_submission(owner, ge_row["id"], week) is not None,
        ))
    return WeeklyPromptResponse(week_start=week, events=events)


class WeeklyDayIn(BaseModel):
    """One day's answers in a weekly-schedule submission. Everything optional
    except the date: unanswered stays unanswered (the static defaults apply),
    exactly like the day sheet."""

    occ_date: str                      # real ISO date within the week
    riding: bool = True                # False = skip this day entirely
    ride_leg: str | None = None        # 'outbound' | 'return' | 'both' if riding
    can_drive_out: str | None = None   # 'yes' | 'no' | 'unsure'
    can_drive_ret: str | None = None
    ret_leave_at: datetime | None = None       # this day's pickup time
    out_earliest_leave: datetime | None = None  # this day's earliest we can leave (outbound)
    ride_count: int | None = None
    seats_offered: int | None = None           # open seats driving the outbound
    seats_offered_ret: int | None = None       # open seats driving the return


class WeeklyScheduleBody(BaseModel):
    owner: str
    week_start: str | None = None      # default: the Monday of the first day given
    days: list[WeeklyDayIn] = Field(default_factory=list, max_length=31)


@app.post("/group-events/{group_event_id}/weekly-schedule", response_model=GroupEventOut)
def submit_weekly_schedule(group_event_id: str, body: WeeklyScheduleBody) -> GroupEventOut:
    """Ingest one family's week in a single batch: skips become occurrence
    exceptions, drive answers and per-day pickup times become occurrence
    availability, the submission is marked, and every touched FUTURE date is
    re-solved (most-constrained-first with the fairness ledger weighing in).
    Re-submitting the same week simply restates it — plans change."""
    ge_row = db.get_group_event(group_event_id)
    participant = db.get_participant(group_event_id, body.owner)
    if ge_row is None or participant is None or participant["status"] != "joined":
        raise HTTPException(404, "no such group event for this owner")
    for day in body.days:
        try:
            datetime.fromisoformat(day.occ_date)
        except ValueError:
            raise HTTPException(422, f"'{day.occ_date}' isn't a date")
        if day.ride_leg is not None and day.ride_leg not in ("outbound", "return", "both"):
            raise HTTPException(422, "ride_leg must be 'outbound', 'return', or 'both'")
        for state in (day.can_drive_out, day.can_drive_ret):
            if state is not None and state not in ("yes", "no", "unsure"):
                raise HTTPException(422, "drive answers must be 'yes', 'no', or 'unsure'")
        arrive_by = datetime.fromisoformat(ge_row["out_arrive_by"])
        if day.ret_leave_at is not None:
            if not ge_row["two_way"]:
                raise HTTPException(422, "this event has no return leg to set a pickup time for")
            if day.ret_leave_at.time() < arrive_by.time():
                raise HTTPException(
                    422,
                    f"{day.occ_date}: the pickup time can't be before the event starts ({_hhmm(arrive_by)})",
                )
        if day.out_earliest_leave is not None and day.out_earliest_leave.time() >= arrive_by.time():
            raise HTTPException(
                422,
                f"{day.occ_date}: the earliest-leave time must be before arrival ({_hhmm(arrive_by)})",
            )

    today_iso = datetime.now().date().isoformat()
    touched: list[str] = []
    for day in body.days:
        if not day.riding:
            db.add_occurrence_exception(group_event_id, body.owner, day.occ_date, "both")
            db.clear_occurrence_availability(group_event_id, body.owner, day.occ_date)
            touched.append(day.occ_date)
            continue
        # Riding: clear any previous skip (whole-day or per-leg), then write
        # the day's answers. A batch restates the day, so both legs' states
        # are written even when unanswered (None = back to the static flags).
        for leg in ("outbound", "return", "both"):
            db.remove_occurrence_exception(group_event_id, body.owner, day.occ_date, leg)
        ret_iso = day.ret_leave_at.isoformat() if day.ret_leave_at else None
        # Passed on BOTH leg calls — the upsert restates every shared column,
        # so omitting it on the second call would null what the first wrote.
        out_iso = day.out_earliest_leave.isoformat() if day.out_earliest_leave else None
        db.set_occurrence_availability(
            group_event_id, body.owner, day.occ_date, "outbound", day.can_drive_out,
            day.ride_leg, day.ride_count, day.seats_offered, ret_iso, out_iso,
            day.seats_offered_ret,
        )
        if ge_row["two_way"]:
            db.set_occurrence_availability(
                group_event_id, body.owner, day.occ_date, "return", day.can_drive_ret,
                day.ride_leg, day.ride_count, day.seats_offered, ret_iso, out_iso,
                day.seats_offered_ret,
            )
        touched.append(day.occ_date)

    week = body.week_start or (
        _week_start_of(datetime.fromisoformat(body.days[0].occ_date)) if body.days
        else _week_start_of(datetime.now())
    )
    db.mark_weekly_submission(body.owner, group_event_id, week)

    # Re-solve every touched future date (same past-is-frozen rules as
    # _auto_solve); non-fatal — a solver hiccup must not lose the answers.
    try:
        for occ_date in sorted(set(touched)):
            if occ_date < today_iso:
                continue
            if not _leg_passed(ge_row, "outbound", occ_date):
                _solve_and_persist_leg(ge_row, "outbound", occ_date)
            if ge_row["two_way"] and not _leg_passed(ge_row, "return", occ_date):
                _solve_and_persist_leg(ge_row, "return", occ_date)
    except Exception:  # noqa: BLE001 — same stance as _auto_solve
        pass
    return _group_event_out(db.get_group_event(group_event_id))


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
