"""
Tiny SQLite persistence layer for events.

Every posted trip — the seeded pool families AND each user's events — lives in one
`events` table, tagged with an `owner`:
  - owner = 'seed'  : the standing pool that ships with the app,
  - owner = <id>    : a real user's device id.

We store the whole Trip as JSON in a text column. The trip shape is owned by the
Pydantic models, not the database, so adding a field to `Trip` needs no schema
migration. We use the standard library's `sqlite3` (no extra dependency).

The DB file path comes from the `CARPOOL_DB` env var (default `carpool.db`),
which lets tests point at a throwaway file.
"""

from __future__ import annotations

import hashlib
import json
import os
import secrets
import sqlite3
from datetime import datetime, timedelta, timezone
from uuid import uuid4

from app.models import Trip

# A recurring event ("repeats every Mon/Wed/Fri") is created with whatever
# calendar date happened to be showing in the date picker that day — the date
# itself is meaningless, only the time-of-day and weekday set matter, since it
# repeats every week. But the matcher's feasibility check (`feasible_schedule`
# in matcher.py) compares ABSOLUTE datetimes, not time-of-day — so two
# perfectly compatible recurring trips (e.g. both "every Tuesday, 7:30 AM")
# created on two different real-world calendar dates would never line up,
# since their pickup/arrival timestamps would be days apart. Pinning every
# recurring trip's date to this one fixed anchor (the same date the seed pool
# already uses, see `pool.py`) makes creation date irrelevant for matching —
# exactly what "recurring" should mean. One-time events (days=[]) are left
# untouched, since their actual date is the whole point.
_RECURRENCE_ANCHOR = datetime(2026, 6, 23)


def retime_to_anchor(trip: Trip) -> Trip:
    """Re-date `trip`'s pickup/arrival to the shared anchor date, preserving
    time-of-day and any day-offset between pickup and arrival (e.g. an
    overnight trip whose arrival is the next calendar day).

    Unconditional — applies to ANY trip, recurring or one-time. This backs
    the "different day" candidate preview (`_day_mismatched_candidates` in
    main.py): comparing whether two trips' TIME-OF-DAY windows would be
    feasible together, independent of which real calendar days they each
    actually fall/repeat on, requires putting them on the same date first.
    """
    shift = timedelta(days=(trip.pickup.earliest.date() - _RECURRENCE_ANCHOR.date()).days)
    if shift == timedelta(0):
        return trip
    return trip.model_copy(update={
        "pickup": trip.pickup.model_copy(update={
            "earliest": trip.pickup.earliest - shift, "latest": trip.pickup.latest - shift,
        }),
        "arrival": trip.arrival.model_copy(update={
            "earliest": trip.arrival.earliest - shift, "latest": trip.arrival.latest - shift,
        }),
    })


def _normalize_recurring_trip(days: list[int], trip: Trip) -> Trip:
    """Re-date a RECURRING trip's pickup/arrival to the shared anchor date
    (see `retime_to_anchor`) — a no-op for a one-time trip (`days=[]`), since
    its actual date is the whole point there."""
    if not days:
        return trip
    return retime_to_anchor(trip)


def _connect() -> sqlite3.Connection:
    conn = sqlite3.connect(os.getenv("CARPOOL_DB", "carpool.db"))
    conn.row_factory = sqlite3.Row
    return conn


def init_db() -> None:
    conn = _connect()
    try:
        conn.execute(
            """CREATE TABLE IF NOT EXISTS events (
                   id        TEXT PRIMARY KEY,
                   owner     TEXT NOT NULL,
                   days      TEXT NOT NULL,   -- JSON array of weekday ints
                   trip_json TEXT NOT NULL    -- the Trip, serialized
               )"""
        )
        # Migration: `is_private` — historical column from when events could be
        # publicly browsed. Every event is private now (the only way in is the
        # owner's shareable `invite_code`, redeemed via POST /invite/redeem),
        # so this column is kept only to avoid a destructive migration and is
        # no longer read as a real toggle.
        ecols = {r["name"] for r in conn.execute("PRAGMA table_info(events)").fetchall()}
        if "is_private" not in ecols:
            conn.execute("ALTER TABLE events ADD COLUMN is_private INTEGER NOT NULL DEFAULT 0")
        if "invite_code" not in ecols:
            conn.execute("ALTER TABLE events ADD COLUMN invite_code TEXT")
        # Migration: "Mark ride as done" — a per-owner, LOCAL action (no
        # shared carpool object exists; each side has its own independent
        # event row, linked only by a request). Marking your own event done
        # just moves YOUR OWN event into YOUR OWN History early, same as
        # `isPastEvent` already does automatically once the window passes —
        # it does NOT cancel anything or affect the other party's event.
        if "completed_early" not in ecols:
            conn.execute("ALTER TABLE events ADD COLUMN completed_early INTEGER NOT NULL DEFAULT 0")
        conn.execute(
            """CREATE TABLE IF NOT EXISTS users (
                   id        TEXT PRIMARY KEY,
                   username  TEXT UNIQUE NOT NULL,
                   salt      TEXT NOT NULL,
                   pw_hash   TEXT NOT NULL
               )"""
        )
        conn.execute(
            """CREATE TABLE IF NOT EXISTS requests (
                   id              TEXT PRIMARY KEY,
                   rider_owner     TEXT NOT NULL,
                   rider_event_id  TEXT NOT NULL,
                   driver_owner    TEXT NOT NULL,
                   driver_event_id TEXT NOT NULL,
                   status          TEXT NOT NULL,   -- pending | accepted | declined
                   created_at      TEXT NOT NULL,   -- ISO timestamp, for ordering
                   message         TEXT             -- optional note from the rider
               )"""
        )
        # Migration: add `message` to pre-existing requests tables.
        cols = {r["name"] for r in conn.execute("PRAGMA table_info(requests)").fetchall()}
        if "message" not in cols:
            conn.execute("ALTER TABLE requests ADD COLUMN message TEXT")
        # Migration: who started the request — 'rider' (asks a driver) or 'driver'
        # (invites a rider). The OTHER party is the decider.
        if "initiated_by" not in cols:
            conn.execute("ALTER TABLE requests ADD COLUMN initiated_by TEXT NOT NULL DEFAULT 'rider'")
        # Migration: who has dismissed this request's notice from their own
        # inbox (e.g. a driver clearing a 'cancelled' card). We track this
        # instead of deleting the row outright so any chat history on it keeps
        # showing up in /chats for BOTH parties.
        if "notice_dismissed_by" not in cols:
            conn.execute("ALTER TABLE requests ADD COLUMN notice_dismissed_by TEXT")
        # Migration: which invite code (if any) created this request, so the
        # CODE OWNER can see "✓ redeemed by X" on their event.
        if "via_invite_code" not in cols:
            conn.execute("ALTER TABLE requests ADD COLUMN via_invite_code TEXT")
        # Migration: who actually cancelled an accepted ride — either party can
        # now back out (not just the original initiator), so we record who did
        # it to notify the OTHER party regardless of who initiated.
        if "cancelled_by" not in cols:
            conn.execute("ALTER TABLE requests ADD COLUMN cancelled_by TEXT")
        # Migration: "ride done?" cross-confirmation. Marking your own event
        # done (see `mark_event_completed`) is ALWAYS a local, per-owner
        # action — it never cascades to the other party (critical for a
        # driver with several riders: one rider marking their own ride done
        # must never affect the driver's event or any other rider's). These
        # flags exist purely so the OTHER side of an accepted request can be
        # NOTIFIED "they marked it done — is it done for you too?" and
        # choose to do the same on their OWN event, or dismiss it — never an
        # automatic cascade.
        if "driver_marked_done" not in cols:
            conn.execute("ALTER TABLE requests ADD COLUMN driver_marked_done INTEGER NOT NULL DEFAULT 0")
        if "rider_marked_done" not in cols:
            conn.execute("ALTER TABLE requests ADD COLUMN rider_marked_done INTEGER NOT NULL DEFAULT 0")
        if "done_notice_dismissed_by" not in cols:
            conn.execute("ALTER TABLE requests ADD COLUMN done_notice_dismissed_by TEXT")
        # Migration: "this event changed" notices — same shape/reasoning as
        # the done-confirmation flags above (per-owner, never a cascade):
        # editing your own event just flags the linked accepted request(s)
        # so the COUNTERPART finds out their ride's details may have moved
        # (new time, fewer seats, etc.) instead of silently going stale on
        # their end until they happen to reopen it.
        if "driver_edited" not in cols:
            conn.execute("ALTER TABLE requests ADD COLUMN driver_edited INTEGER NOT NULL DEFAULT 0")
        if "rider_edited" not in cols:
            conn.execute("ALTER TABLE requests ADD COLUMN rider_edited INTEGER NOT NULL DEFAULT 0")
        # Chat: one message per row, threaded by the request it belongs to (so a
        # rider↔driver conversation works both while pending and once accepted).
        conn.execute(
            """CREATE TABLE IF NOT EXISTS messages (
                   id           TEXT PRIMARY KEY,
                   request_id   TEXT NOT NULL,
                   sender_owner TEXT NOT NULL,
                   body         TEXT NOT NULL,
                   created_at   TEXT NOT NULL    -- ISO timestamp, for ordering
               )"""
        )
        # Chat read receipts: the last time `owner` read a request's thread, so we
        # can show unread counts / badges (no per-message read state needed).
        conn.execute(
            """CREATE TABLE IF NOT EXISTS message_reads (
                   request_id   TEXT NOT NULL,
                   owner        TEXT NOT NULL,
                   last_read_at TEXT NOT NULL,
                   PRIMARY KEY (request_id, owner)
               )"""
        )
        # Migration: profile fields on users (phone/email/license + saved home).
        ucols = {r["name"] for r in conn.execute("PRAGMA table_info(users)").fetchall()}
        for col, typ in (
            ("phone", "TEXT"), ("email", "TEXT"), ("license", "TEXT"),
            ("home_lat", "REAL"), ("home_lng", "REAL"), ("home_label", "TEXT"),
            ("first_name", "TEXT"), ("last_name", "TEXT"), ("age", "INTEGER"),
            ("car_make", "TEXT"), ("car_model", "TEXT"), ("car_color", "TEXT"),
            ("car_plate", "TEXT"), ("photo_base64", "TEXT"),
            # Migration: bio/neighborhood (profile-view modal).
            ("bio", "TEXT"), ("neighborhood", "TEXT"),
            # Migration: which role(s) this account set up for, chosen once via
            # the rider/driver picker shown before the first profile save.
            # NULL on both = never chosen yet (the picker should still show).
            ("wants_rider", "INTEGER"), ("wants_driver", "INTEGER"),
            # Migration: preset avatar emoji, chosen once via a picker shown
            # right after the rider/driver picker (before the first profile
            # save) — a real uploaded `photo_base64` always takes priority
            # over this where both exist. NULL = never chosen (picker shows).
            ("avatar_emoji", "TEXT"),
            # Migration: preferences. `auto_accept_invites` defaults to 1 (the
            # existing hardcoded behavior — sharing a code IS the driver's
            # consent) so nothing changes for accounts created before this
            # column existed; a driver can turn it off to review each
            # redemption like a normal ride request instead.
            ("auto_accept_invites", "INTEGER"),
            # Migration: soft-delete marker. A deleted account's row is KEPT
            # (username preserved) so historical chat threads can still show
            # who said/cancelled what — only `delete_user` sets this, and it
            # also blanks every other profile field. Login is blocked when set.
            ("deleted_at", "TEXT"),
        ):
            if col not in ucols:
                conn.execute(f"ALTER TABLE users ADD COLUMN {col} {typ}")
        # A driver's chosen pickup order for their CONFIRMED carpool (a list of
        # rider event ids), set via POST /events/{id}/reorder. Absent = the
        # matcher's own cheapest-insertion order (the historical default).
        conn.execute(
            """CREATE TABLE IF NOT EXISTS pickup_orders (
                   driver_event_id TEXT PRIMARY KEY,
                   rider_ids       TEXT NOT NULL   -- JSON array, in pickup order
               )"""
        )
        # A driver's last-reported live position while en route (one row per
        # driver event; overwritten on each update via POST /events/{id}/location).
        conn.execute(
            """CREATE TABLE IF NOT EXISTS driver_locations (
                   driver_event_id TEXT PRIMARY KEY,
                   lat             REAL NOT NULL,
                   lng             REAL NOT NULL,
                   updated_at      TEXT NOT NULL   -- ISO timestamp
               )"""
        )
        # A rider's 1-5 star rating of a driver, one per completed ride
        # (request). `rater_owner` rated `driver_owner` on `request_id`.
        conn.execute(
            """CREATE TABLE IF NOT EXISTS ratings (
                   request_id   TEXT PRIMARY KEY,
                   rater_owner  TEXT NOT NULL,
                   driver_owner TEXT NOT NULL,
                   stars        INTEGER NOT NULL,
                   created_at   TEXT NOT NULL
               )"""
        )
        # Friends: a bidirectional relationship, invited via the same
        # code/link mechanism as everything else (see `_new_invite_code`).
        # Stored with owner_a < owner_b so each pair has exactly one row
        # regardless of who invited whom — `add_friendship` sorts before
        # inserting, so lookups never have to check both orderings.
        conn.execute(
            """CREATE TABLE IF NOT EXISTS friendships (
                   owner_a    TEXT NOT NULL,
                   owner_b    TEXT NOT NULL,
                   created_at TEXT NOT NULL,
                   PRIMARY KEY (owner_a, owner_b)
               )"""
        )
        # A minted, not-yet-redeemed friend invite code. One row per code;
        # redeeming it creates a friendship and the code is consumed (deleted)
        # so it can't be reused by a second person.
        conn.execute(
            """CREATE TABLE IF NOT EXISTS friend_invites (
                   code       TEXT PRIMARY KEY,
                   owner      TEXT NOT NULL,
                   created_at TEXT NOT NULL
               )"""
        )
        # A persistent group of people (e.g. one carpool circle of families) —
        # unlike a friend invite, a group's code stays valid and reusable so
        # many people can join the SAME group over time (redeeming it does
        # NOT consume it, unlike friend_invites/events which mint a fresh code
        # per share). `role` here is group-admin status, not a carpool role.
        conn.execute(
            """CREATE TABLE IF NOT EXISTS groups (
                   id          TEXT PRIMARY KEY,
                   name        TEXT NOT NULL,
                   owner       TEXT NOT NULL,
                   invite_code TEXT NOT NULL,
                   created_at  TEXT NOT NULL
               )"""
        )
        conn.execute(
            """CREATE TABLE IF NOT EXISTS group_members (
                   group_id   TEXT NOT NULL,
                   owner      TEXT NOT NULL,
                   joined_at  TEXT NOT NULL,
                   role       TEXT NOT NULL DEFAULT 'member',
                   PRIMARY KEY (group_id, owner)
               )"""
        )
        # A group event's shared spine: one destination + shared outbound
        # arrival deadline (and, if two_way, a shared return departure
        # window) that every participant is trying to hit — but NOT a single
        # Trip, since each participant brings their OWN origin/times/can-drive
        # (see event_participants). `group_id` is nullable: an ad-hoc,
        # code-shared group event needs no group at all (groups are optional).
        conn.execute(
            """CREATE TABLE IF NOT EXISTS group_events (
                   id                   TEXT PRIMARY KEY,
                   group_id             TEXT,
                   owner                TEXT NOT NULL,
                   title                TEXT,
                   dest_lat             REAL NOT NULL,
                   dest_lng             REAL NOT NULL,
                   dest_label           TEXT,
                   days                 TEXT NOT NULL,   -- JSON weekday array, same convention as events.days
                   two_way              INTEGER NOT NULL DEFAULT 0,
                   out_arrival_earliest TEXT NOT NULL,
                   out_arrival_latest   TEXT NOT NULL,
                   ret_pickup_earliest  TEXT,             -- set only when two_way
                   ret_pickup_latest    TEXT,
                   invite_code          TEXT NOT NULL,
                   created_at           TEXT NOT NULL
               )"""
        )
        # One row per person who's joined a group event, carrying everything
        # that USED to be pre-declared on a Trip (origin, seats, share_ok) plus
        # what's new here: their own preferred windows for each leg, whether
        # they CAN drive (+ capacity if so), and independent per-leg opt-in —
        # the algorithm (phase 4) decides seat_role from this, it's never
        # chosen up front.
        conn.execute(
            """CREATE TABLE IF NOT EXISTS event_participants (
                   id                   TEXT PRIMARY KEY,
                   group_event_id       TEXT NOT NULL,
                   owner                TEXT NOT NULL,
                   origin_lat           REAL NOT NULL,
                   origin_lng           REAL NOT NULL,
                   origin_label         TEXT,
                   out_pickup_earliest  TEXT,             -- set when join_outbound
                   out_pickup_latest    TEXT,
                   ret_arrival_earliest TEXT,              -- set when join_return
                   ret_arrival_latest   TEXT,
                   can_drive            INTEGER NOT NULL DEFAULT 0,
                   prefers_to_drive     INTEGER NOT NULL DEFAULT 0,
                   seats                INTEGER NOT NULL DEFAULT 1,
                   share_ok             INTEGER NOT NULL DEFAULT 1,
                   join_outbound        INTEGER NOT NULL DEFAULT 1,
                   join_return          INTEGER NOT NULL DEFAULT 1,
                   status               TEXT NOT NULL DEFAULT 'joined',  -- 'joined' | 'left'
                   joined_at            TEXT NOT NULL,
                   UNIQUE (group_event_id, owner)
               )"""
        )
        # Propose-then-confirm: the solver (group_matcher.assign_roles)
        # computes a proposed driver + ordered riders for ONE leg, persisted
        # here so a re-fetch doesn't silently recompute a different answer
        # out from under someone who's still deciding. `occ_date` is NULL for
        # the series-wide default proposal, or a specific real ISO date for a
        # one-date override (e.g. the series driver dropped out that day —
        # see phase 5's occurrence_exceptions). `generation` increments each
        # time this (group_event_id, leg, occ_date) combination is
        # re-proposed; old generations are kept for history, never deleted.
        conn.execute(
            """CREATE TABLE IF NOT EXISTS assignments (
                   id             TEXT PRIMARY KEY,
                   group_event_id TEXT NOT NULL,
                   leg            TEXT NOT NULL,    -- 'outbound' | 'return'
                   occ_date       TEXT,
                   generation     INTEGER NOT NULL,
                   driver_owner   TEXT NOT NULL,
                   created_at     TEXT NOT NULL
               )"""
        )
        conn.execute(
            """CREATE TABLE IF NOT EXISTS assignment_members (
                   assignment_id TEXT NOT NULL,
                   owner         TEXT NOT NULL,
                   seat_role     TEXT NOT NULL,    -- 'driver' | 'rider' — the solver's OUTPUT
                   pickup_order  INTEGER,
                   response      TEXT NOT NULL DEFAULT 'pending',  -- 'pending' | 'accepted' | 'declined'
                   PRIMARY KEY (assignment_id, owner)
               )"""
        )
        # A participant dropping out of a SINGLE occurrence of a recurring
        # group event ("not this Tuesday") without leaving the whole series.
        # `leg` lets someone skip just one direction that day ('outbound' or
        # 'return') or both ('both'). Presence of a row is the whole state —
        # there's no separate "excused" flag, un-skipping is just deleting it.
        conn.execute(
            """CREATE TABLE IF NOT EXISTS occurrence_exceptions (
                   group_event_id TEXT NOT NULL,
                   owner          TEXT NOT NULL,
                   occ_date       TEXT NOT NULL,   -- real ISO date, e.g. '2026-07-07'
                   leg            TEXT NOT NULL,   -- 'outbound' | 'return' | 'both'
                   created_at     TEXT NOT NULL,
                   PRIMARY KEY (group_event_id, owner, occ_date, leg)
               )"""
        )
        # Per-DATE drive availability: a participant's static `can_drive` says
        # "we can generally drive"; this overrides it for one occurrence —
        # 'yes' (can drive that day, even if statically no), 'no' (can't that
        # day), or 'unsure' (don't count on me — the app asks again the day
        # before). Attendance itself is occurrence_exceptions' job, not this.
        conn.execute(
            """CREATE TABLE IF NOT EXISTS occurrence_availability (
                   group_event_id TEXT NOT NULL,
                   owner          TEXT NOT NULL,
                   occ_date       TEXT NOT NULL,   -- real ISO date
                   state          TEXT NOT NULL,   -- 'yes' | 'no' | 'unsure'
                   created_at     TEXT NOT NULL,
                   PRIMARY KEY (group_event_id, owner, occ_date)
               )"""
        )
        # Thread-keyed chat, decoupled from the legacy per-request `messages`
        # table: a thread is either a GROUP's shared room (thread_key =
        # group_id) or a DIRECT person-to-person conversation (thread_key =
        # the sorted 'a|b' owner pair — one thread per pair, ever, no matter
        # how people are connected).
        conn.execute(
            """CREATE TABLE IF NOT EXISTS chat_messages (
                   id           TEXT PRIMARY KEY,
                   thread_kind  TEXT NOT NULL,   -- 'group' | 'direct'
                   thread_key   TEXT NOT NULL,   -- group_id, or sorted 'a|b' owner pair
                   sender_owner TEXT NOT NULL,
                   body         TEXT NOT NULL,
                   created_at   TEXT NOT NULL    -- ISO timestamp, for ordering
               )"""
        )
        conn.execute(
            """CREATE TABLE IF NOT EXISTS chat_reads (
                   thread_kind  TEXT NOT NULL,
                   thread_key   TEXT NOT NULL,
                   owner        TEXT NOT NULL,
                   last_read_at TEXT NOT NULL,
                   PRIMARY KEY (thread_kind, thread_key, owner)
               )"""
        )
        # Direct friend-to-friend event invites: a participant shares their
        # event straight to chosen friends (no code to type). The invite row
        # itself is the authorization to join — accepting supplies the
        # invitee's own participation, exactly like redeeming a code does.
        conn.execute(
            """CREATE TABLE IF NOT EXISTS event_invites (
                   group_event_id TEXT NOT NULL,
                   from_owner     TEXT NOT NULL,
                   to_owner       TEXT NOT NULL,
                   status         TEXT NOT NULL DEFAULT 'pending',  -- 'pending'|'accepted'|'declined'
                   created_at     TEXT NOT NULL,
                   PRIMARY KEY (group_event_id, to_owner)
               )"""
        )
        conn.commit()
    finally:
        conn.close()


# --- accounts --------------------------------------------------------------
def _hash_pw(password: str, salt: str) -> str:
    """PBKDF2-SHA256 (stdlib) — a real, salted password hash, no extra deps."""
    return hashlib.pbkdf2_hmac("sha256", password.encode(), bytes.fromhex(salt), 100_000).hex()


def create_user(username: str, password: str) -> str | None:
    """Create a user; return their id, or None if the username is taken."""
    conn = _connect()
    try:
        if conn.execute("SELECT 1 FROM users WHERE username = ?", (username,)).fetchone():
            return None
        uid = uuid4().hex
        salt = secrets.token_hex(16)
        conn.execute(
            "INSERT INTO users (id, username, salt, pw_hash) VALUES (?,?,?,?)",
            (uid, username, salt, _hash_pw(password, salt)),
        )
        conn.commit()
        return uid
    finally:
        conn.close()


def verify_user(username: str, password: str) -> str | None:
    """Return the user's id if credentials match, else None."""
    conn = _connect()
    try:
        row = conn.execute(
            "SELECT id, salt, pw_hash FROM users WHERE username = ? AND deleted_at IS NULL",
            (username,),
        ).fetchone()
    finally:
        conn.close()
    if row and row["pw_hash"] and secrets.compare_digest(_hash_pw(password, row["salt"]), row["pw_hash"]):
        return row["id"]
    return None


def delete_user(uid: str) -> bool:
    """"Delete" an account: blank every profile field and set `deleted_at` so
    login is blocked — but KEEP the row (and username) rather than a hard
    DELETE. Caller is responsible for first deleting the user's events (see
    `delete_event`, which already handles cleaning up/preserving linked
    requests and chat history). A hard delete would orphan `get_username`
    lookups for any chat thread/cancellation notice the chat-persistence fix
    deliberately kept around, silently turning the other party's name into
    "Someone" forever — so we keep the id+username alive instead. Returns
    True if a matching row existed."""
    conn = _connect()
    try:
        cur = conn.execute(
            """UPDATE users SET
                   pw_hash = '', salt = '', phone = NULL, email = NULL,
                   license = NULL, home_lat = NULL, home_lng = NULL,
                   home_label = NULL, first_name = NULL, last_name = NULL,
                   age = NULL, car_make = NULL, car_model = NULL,
                   car_color = NULL, car_plate = NULL, photo_base64 = NULL,
                   bio = NULL, neighborhood = NULL, avatar_emoji = NULL, deleted_at = ?
               WHERE id = ? AND deleted_at IS NULL""",
            (datetime.now(timezone.utc).isoformat(), uid),
        )
        conn.commit()
        return cur.rowcount > 0
    finally:
        conn.close()


def get_username(uid: str) -> str | None:
    """Look up a user's display name by id (None for the seed pool / unknown)."""
    conn = _connect()
    try:
        row = conn.execute("SELECT username FROM users WHERE id = ?", (uid,)).fetchone()
    finally:
        conn.close()
    return row["username"] if row else None


_PROFILE_COLS = (
    "username", "first_name", "last_name", "age", "phone", "email", "license",
    "home_lat", "home_lng", "home_label",
    "car_make", "car_model", "car_color", "car_plate", "photo_base64",
    "bio", "neighborhood", "wants_rider", "wants_driver", "auto_accept_invites",
    "avatar_emoji",
)


def get_profile(uid: str) -> dict | None:
    """A user's profile (username + contact + saved home), or None if unknown."""
    conn = _connect()
    try:
        row = conn.execute(
            f"SELECT {', '.join(_PROFILE_COLS)} FROM users WHERE id = ?", (uid,)
        ).fetchone()
    finally:
        conn.close()
    if row is None:
        return None
    out = {c: row[c] for c in _PROFILE_COLS}
    # Stored as an untouched NULL for any account that predates this
    # preference (or never opened it) — reads as True (the original
    # hardcoded behavior), same rule as `auto_accepts_invites` above.
    out["auto_accept_invites"] = out["auto_accept_invites"] is None or bool(out["auto_accept_invites"])
    return out


def auto_accepts_invites(uid: str) -> bool:
    """Whether redeeming this driver's invite code should auto-accept the
    resulting request (the long-standing default) or leave it pending for
    them to decide like a normal ride request. Unset (NULL — never touched
    the preference, including every account that existed before this
    preference did) reads as True, preserving the original behavior."""
    conn = _connect()
    try:
        row = conn.execute("SELECT auto_accept_invites FROM users WHERE id = ?", (uid,)).fetchone()
    finally:
        conn.close()
    return row is None or row["auto_accept_invites"] is None or bool(row["auto_accept_invites"])


def update_profile(uid: str, fields: dict) -> None:
    """Update the provided profile columns (ignores unknown keys)."""
    cols = [c for c in fields if c in _PROFILE_COLS and c != "username"]
    if not cols:
        return
    conn = _connect()
    try:
        conn.execute(
            f"UPDATE users SET {', '.join(f'{c}=?' for c in cols)} WHERE id=?",
            (*[fields[c] for c in cols], uid),
        )
        conn.commit()
    finally:
        conn.close()




def _new_invite_code(conn: sqlite3.Connection, table: str = "events", column: str = "invite_code") -> str:
    """A short, unique, human-shareable code (6 uppercase letters/digits).

    Generalized from an events-only helper: groups, friend invites, and group
    events all need their OWN uniqueness scope (a group's code and a friend
    invite's code can coincidentally collide with each other without being a
    real problem — they're looked up in different tables — but two rows in the
    SAME table must never collide). `table`/`column` are always literal
    strings from this module's own call sites, never user input, so
    f-string interpolation into the query here is safe.
    """
    alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"  # no 0/O/1/I — easy to read aloud
    while True:
        code = "".join(secrets.choice(alphabet) for _ in range(6))
        exists = conn.execute(f"SELECT 1 FROM {table} WHERE {column} = ?", (code,)).fetchone()  # noqa: S608
        if exists is None:
            return code


def add_event(owner: str, event_id: str, days: list[int], trip: Trip, is_private: bool = False) -> str:
    """Add an event; every event gets its own shareable invite code (`is_private`
    only controls whether it ALSO shows up in normal candidate matching)."""
    conn = _connect()
    try:
        code = _new_invite_code(conn)
        conn.execute(
            "INSERT INTO events (id, owner, days, trip_json, is_private, invite_code) VALUES (?,?,?,?,?,?)",
            (event_id, owner, json.dumps(days), trip.model_dump_json(), int(is_private), code),
        )
        conn.commit()
        return code
    finally:
        conn.close()


def update_event(owner: str, event_id: str, days: list[int], trip: Trip, is_private: bool) -> bool:
    """Overwrite an existing event's days/trip/visibility in place — the invite
    code stays the same (it's already been shared), unlike `add_event` which
    mints a fresh one. Returns False if no such event for this owner."""
    conn = _connect()
    try:
        cur = conn.execute(
            "UPDATE events SET days=?, trip_json=?, is_private=? WHERE id=? AND owner=?",
            (json.dumps(days), trip.model_dump_json(), int(is_private), event_id, owner),
        )
        conn.commit()
        return cur.rowcount > 0
    finally:
        conn.close()


def get_event_privacy(event_id: str) -> tuple[bool, str | None]:
    """(is_private, invite_code) for an event, or (False, None) if unknown."""
    conn = _connect()
    try:
        row = conn.execute(
            "SELECT is_private, invite_code FROM events WHERE id = ?", (event_id,)
        ).fetchone()
    finally:
        conn.close()
    return (bool(row["is_private"]), row["invite_code"]) if row else (False, None)


def is_completed_early(event_id: str) -> bool:
    """Has the owner manually marked this event done (see `mark_event_completed`)?"""
    conn = _connect()
    try:
        row = conn.execute("SELECT completed_early FROM events WHERE id = ?", (event_id,)).fetchone()
    finally:
        conn.close()
    return bool(row["completed_early"]) if row else False


def mark_event_completed(event_id: str, owner: str) -> bool:
    """Mark one of `owner`'s own events as done early — a real, persisted
    column (not just a client-side check) so it survives a reload. Only the
    OWNER of the event may mark it; has no effect on anyone else's event or
    any linked request."""
    conn = _connect()
    try:
        cur = conn.execute(
            "UPDATE events SET completed_early = 1 WHERE id = ? AND owner = ?", (event_id, owner)
        )
        conn.commit()
        return cur.rowcount > 0
    finally:
        conn.close()


def get_event_by_invite_code(code: str) -> tuple[str, str, Trip] | None:
    """Resolve a shared invite code to (event_id, owner, trip), or None."""
    conn = _connect()
    try:
        row = conn.execute(
            "SELECT id, owner, trip_json FROM events WHERE invite_code = ?", (code,)
        ).fetchone()
    finally:
        conn.close()
    if row is None:
        return None
    return row["id"], row["owner"], Trip.model_validate_json(row["trip_json"])


def invite_redeemers(event_id: str) -> list[str]:
    """Owners who redeemed THIS event's invite code (active links only — a
    declined/cancelled redemption doesn't count as "redeemed" anymore)."""
    conn = _connect()
    try:
        rows = conn.execute(
            """SELECT rider_owner, driver_owner, rider_event_id FROM requests
               WHERE (rider_event_id = ? OR driver_event_id = ?)
                 AND via_invite_code IS NOT NULL
                 AND status IN ('pending', 'accepted')""",
            (event_id, event_id),
        ).fetchall()
    finally:
        conn.close()
    return [r["driver_owner"] if r["rider_event_id"] == event_id else r["rider_owner"] for r in rows]


def delete_event(owner: str, event_id: str) -> bool:
    """Delete one of `owner`'s events. Returns True if a row was removed.

    Also clears any requests that reference the event (in either role), so a
    deleted event leaves no dangling pending/accepted request behind — EXCEPT a
    request with chat history on it, which is marked 'cancelled' instead of
    deleted, so the conversation keeps showing up in /chats for both parties.
    """
    conn = _connect()
    try:
        cur = conn.execute(
            "DELETE FROM events WHERE id = ? AND owner = ?", (event_id, owner)
        )
        conn.execute(
            """UPDATE requests SET status = 'cancelled'
               WHERE (rider_event_id = ? OR driver_event_id = ?)
                 AND id IN (SELECT DISTINCT request_id FROM messages)""",
            (event_id, event_id),
        )
        conn.execute(
            """DELETE FROM requests
               WHERE (rider_event_id = ? OR driver_event_id = ?)
                 AND id NOT IN (SELECT DISTINCT request_id FROM messages)""",
            (event_id, event_id),
        )
        conn.execute("DELETE FROM pickup_orders WHERE driver_event_id = ?", (event_id,))
        conn.execute("DELETE FROM driver_locations WHERE driver_event_id = ?", (event_id,))
        conn.commit()
        return cur.rowcount > 0
    finally:
        conn.close()


def get_event(event_id: str) -> tuple[str, list[int], Trip] | None:
    """Fetch a single event (any owner) as (owner, days, trip), or None."""
    conn = _connect()
    try:
        row = conn.execute(
            "SELECT owner, days, trip_json FROM events WHERE id = ?", (event_id,)
        ).fetchone()
    finally:
        conn.close()
    if row is None:
        return None
    days = json.loads(row["days"])
    trip = Trip.model_validate_json(row["trip_json"])
    return row["owner"], days, _normalize_recurring_trip(days, trip)


def get_pickup_order(driver_event_id: str) -> list[str] | None:
    """The driver's saved pickup order (rider event ids), or None if unset."""
    conn = _connect()
    try:
        row = conn.execute(
            "SELECT rider_ids FROM pickup_orders WHERE driver_event_id = ?", (driver_event_id,)
        ).fetchone()
    finally:
        conn.close()
    return json.loads(row["rider_ids"]) if row else None


def set_pickup_order(driver_event_id: str, rider_ids: list[str]) -> None:
    """Save (or replace) a driver's chosen pickup order."""
    conn = _connect()
    try:
        conn.execute(
            """INSERT INTO pickup_orders (driver_event_id, rider_ids) VALUES (?, ?)
               ON CONFLICT(driver_event_id) DO UPDATE SET rider_ids = excluded.rider_ids""",
            (driver_event_id, json.dumps(rider_ids)),
        )
        conn.commit()
    finally:
        conn.close()


def get_driver_location(driver_event_id: str) -> dict | None:
    """The driver's last-reported live position, or None if never shared."""
    conn = _connect()
    try:
        row = conn.execute(
            "SELECT lat, lng, updated_at FROM driver_locations WHERE driver_event_id = ?",
            (driver_event_id,),
        ).fetchone()
    finally:
        conn.close()
    return {"lat": row["lat"], "lng": row["lng"], "updated_at": row["updated_at"]} if row else None


def set_driver_location(driver_event_id: str, lat: float, lng: float) -> None:
    """Record (overwrite) a driver's current position."""
    conn = _connect()
    try:
        conn.execute(
            """INSERT INTO driver_locations (driver_event_id, lat, lng, updated_at)
               VALUES (?, ?, ?, ?)
               ON CONFLICT(driver_event_id) DO UPDATE SET
                   lat = excluded.lat, lng = excluded.lng, updated_at = excluded.updated_at""",
            (driver_event_id, lat, lng, datetime.now(timezone.utc).isoformat()),
        )
        conn.commit()
    finally:
        conn.close()


# --- ride requests ---------------------------------------------------------
def create_request(
    rider_owner: str,
    rider_event_id: str,
    driver_owner: str,
    driver_event_id: str,
    message: str | None = None,
    initiated_by: str = "rider",
    via_invite_code: str | None = None,
) -> str:
    """Create a pending request between a rider event and a driver event.

    `initiated_by` says who started it ('rider' asks a driver, 'driver' invites a
    rider); the OTHER party decides. Idempotent per (rider_event, driver_event):
    an existing row is revived to pending rather than duplicated. `via_invite_code`
    is set when this link was created by redeeming an invite code (rather than the
    normal candidate-list ask/invite), so the code's owner can see it was used.
    """
    conn = _connect()
    try:
        existing = conn.execute(
            "SELECT id, status FROM requests WHERE rider_event_id = ? AND driver_event_id = ?",
            (rider_event_id, driver_event_id),
        ).fetchone()
        if existing:
            conn.execute(
                """UPDATE requests SET status='pending', message=?, created_at=?,
                       initiated_by=?, via_invite_code=? WHERE id=?""",
                (message, datetime.now(timezone.utc).isoformat(), initiated_by, via_invite_code, existing["id"]),
            )
            conn.commit()
            return existing["id"]
        rid = uuid4().hex
        conn.execute(
            """INSERT INTO requests
                   (id, rider_owner, rider_event_id, driver_owner, driver_event_id,
                    status, created_at, message, initiated_by, via_invite_code)
               VALUES (?,?,?,?,?,?,?,?,?,?)""",
            (
                rid, rider_owner, rider_event_id, driver_owner, driver_event_id,
                "pending", datetime.now(timezone.utc).isoformat(), message, initiated_by, via_invite_code,
            ),
        )
        conn.commit()
        return rid
    finally:
        conn.close()


def request_for_rider_event(rider_event_id: str) -> sqlite3.Row | None:
    """The rider's OWN active request: an accepted ride (whoever initiated), else
    a pending/declined request the RIDER themselves sent. Driver invitations the
    rider hasn't answered are NOT counted here (see `pending_invites_for_rider`).
    """
    conn = _connect()
    try:
        return conn.execute(
            """SELECT * FROM requests
               WHERE rider_event_id = ?
                 AND (status='accepted'
                      OR (status IN ('pending','declined') AND initiated_by='rider'))
               ORDER BY (status='accepted') DESC, created_at DESC LIMIT 1""",
            (rider_event_id,),
        ).fetchone()
    finally:
        conn.close()


def outgoing_for_rider_event(rider_event_id: str) -> list[sqlite3.Row]:
    """The rider's OWN active outgoing links for this event: every driver they've
    asked that is still pending, plus any accepted ride (whoever initiated it).

    A rider may ask several drivers at once — this returns all of them so the UI
    can show each one's status (pending or declined), plus any accepted ride.
    Driver invitations the rider hasn't answered are NOT here (those are
    `pending_invites_for_rider`); neither are cancelled rows.
    """
    conn = _connect()
    try:
        return conn.execute(
            """SELECT * FROM requests
               WHERE rider_event_id = ?
                 AND ((status IN ('pending','declined') AND initiated_by='rider')
                      OR status='accepted')
               ORDER BY (status='accepted') DESC,
                        (status='pending') DESC, created_at DESC""",
            (rider_event_id,),
        ).fetchall()
    finally:
        conn.close()


def cancel_sibling_requests(rider_event_id: str, keep_request_id: str) -> int:
    """When one driver accepts, withdraw the rider's OTHER pending asks for this
    event (they've got a ride). Returns how many were cancelled. Carpools rebuild
    from accepted requests, so those drivers' tentative seats free up on next poll.
    """
    conn = _connect()
    try:
        cur = conn.execute(
            """UPDATE requests SET status='cancelled'
               WHERE rider_event_id = ? AND id != ? AND status='pending'""",
            (rider_event_id, keep_request_id),
        )
        conn.commit()
        return cur.rowcount
    finally:
        conn.close()


def has_accepted_for_rider_event(rider_event_id: str) -> bool:
    """True if this rider event already has an accepted ride (so don't ask more)."""
    conn = _connect()
    try:
        row = conn.execute(
            "SELECT 1 FROM requests WHERE rider_event_id=? AND status='accepted' LIMIT 1",
            (rider_event_id,),
        ).fetchone()
        return row is not None
    finally:
        conn.close()


def get_request(request_id: str) -> sqlite3.Row | None:
    """One request row by id (or None)."""
    conn = _connect()
    try:
        return conn.execute("SELECT * FROM requests WHERE id=?", (request_id,)).fetchone()
    finally:
        conn.close()


# --- driver ratings ----------------------------------------------------------
def rate_driver(request_id: str, rater_owner: str, driver_owner: str, stars: int) -> None:
    """Record (or update) a rider's star rating of a driver for one ride."""
    conn = _connect()
    try:
        conn.execute(
            """INSERT INTO ratings (request_id, rater_owner, driver_owner, stars, created_at)
               VALUES (?, ?, ?, ?, ?)
               ON CONFLICT(request_id) DO UPDATE SET stars = excluded.stars""",
            (request_id, rater_owner, driver_owner, stars, datetime.now(timezone.utc).isoformat()),
        )
        conn.commit()
    finally:
        conn.close()


def driver_rating(driver_owner: str) -> tuple[float | None, int]:
    """A driver's (average stars, number of ratings); (None, 0) if unrated."""
    conn = _connect()
    try:
        row = conn.execute(
            "SELECT AVG(stars) AS avg, COUNT(*) AS n FROM ratings WHERE driver_owner = ?",
            (driver_owner,),
        ).fetchone()
    finally:
        conn.close()
    return (row["avg"], row["n"]) if row and row["n"] else (None, 0)


def my_rating_for_request(request_id: str, rater_owner: str) -> int | None:
    """The stars `rater_owner` already gave for this request, if any."""
    conn = _connect()
    try:
        row = conn.execute(
            "SELECT stars FROM ratings WHERE request_id = ? AND rater_owner = ?",
            (request_id, rater_owner),
        ).fetchone()
    finally:
        conn.close()
    return row["stars"] if row else None


def request_between(rider_event_id: str, driver_event_id: str) -> sqlite3.Row | None:
    """The request row (if any) linking a specific rider event and driver event."""
    conn = _connect()
    try:
        return conn.execute(
            "SELECT * FROM requests WHERE rider_event_id=? AND driver_event_id=?",
            (rider_event_id, driver_event_id),
        ).fetchone()
    finally:
        conn.close()


def pending_invites_for_rider(rider_event_id: str) -> list[sqlite3.Row]:
    """Driver-initiated invitations awaiting this rider's decision."""
    conn = _connect()
    try:
        return conn.execute(
            """SELECT * FROM requests
               WHERE rider_event_id = ? AND status='pending' AND initiated_by='driver'
               ORDER BY created_at DESC""",
            (rider_event_id,),
        ).fetchall()
    finally:
        conn.close()


def pending_invites_by_driver(driver_event_id: str) -> list[sqlite3.Row]:
    """Driver-initiated invitations this driver has sent that are still pending."""
    conn = _connect()
    try:
        return conn.execute(
            """SELECT * FROM requests
               WHERE driver_event_id = ? AND status='pending' AND initiated_by='driver'
               ORDER BY created_at DESC""",
            (driver_event_id,),
        ).fetchall()
    finally:
        conn.close()


def requests_to_decide(owner: str, status: str = "pending") -> list[sqlite3.Row]:
    """Requests where `owner` is the DECIDER (the party that didn't initiate),
    with the given status — drives everyone's accept/decline inbox. Excludes
    notices `owner` already dismissed (see `delete_request`)."""
    conn = _connect()
    try:
        return conn.execute(
            """SELECT * FROM requests
               WHERE status = ?
                 AND (notice_dismissed_by IS NULL OR notice_dismissed_by != ?)
                 AND ((initiated_by='rider' AND driver_owner=?)
                      OR (initiated_by='driver' AND rider_owner=?))
               ORDER BY created_at DESC""",
            (status, owner, owner, owner),
        ).fetchall()
    finally:
        conn.close()


def cancellation_notices_for(owner: str) -> list[sqlite3.Row]:
    """Cancelled requests where `owner` is a party but did NOT cancel it
    themselves, and hasn't dismissed the notice yet.

    Unlike `requests_to_decide`, this is symmetric — it doesn't matter who
    INITIATED the request, only who actually CANCELLED it (`cancelled_by`),
    since either party can now back out of an accepted ride. This is what
    lets a rider find out a driver backed out of an accepted ride the RIDER
    had asked for (the driver wasn't the "decider" in the old sense, but they
    still need to be told).
    """
    conn = _connect()
    try:
        return conn.execute(
            """SELECT * FROM requests
               WHERE status = 'cancelled'
                 AND cancelled_by IS NOT NULL AND cancelled_by != ?
                 AND (rider_owner = ? OR driver_owner = ?)
                 AND (notice_dismissed_by IS NULL OR notice_dismissed_by != ?)
               ORDER BY created_at DESC""",
            (owner, owner, owner, owner),
        ).fetchall()
    finally:
        conn.close()


def requests_by_driver_event(driver_event_id: str, status: str) -> list[sqlite3.Row]:
    """Requests addressed to a specific driver event with the given status."""
    conn = _connect()
    try:
        return conn.execute(
            """SELECT * FROM requests
               WHERE driver_event_id = ? AND status = ?
               ORDER BY created_at""",
            (driver_event_id, status),
        ).fetchall()
    finally:
        conn.close()


def list_incoming_requests(driver_owner: str, status: str = "pending") -> list[sqlite3.Row]:
    """Requests addressed to `driver_owner`'s driver events, newest first."""
    conn = _connect()
    try:
        return conn.execute(
            """SELECT * FROM requests
               WHERE driver_owner = ? AND status = ?
               ORDER BY created_at DESC""",
            (driver_owner, status),
        ).fetchall()
    finally:
        conn.close()


def set_request_status(request_id: str, decider_owner: str, status: str) -> bool:
    """Accept/decline a request — only the DECIDER (the non-initiator) may do it.

    Guarded to only transition a still-PENDING request: accepting/declining is
    a pending->resolved move, so a declined/cancelled/already-accepted row must
    never be flipped by a stale or racing call (that would bypass the accept
    endpoint's feasibility re-check and could resurrect a ghost match). Every
    caller creates or expects a pending row, so this guard changes no legitimate
    flow; it just closes the transition off from stale input.
    """
    conn = _connect()
    try:
        cur = conn.execute(
            """UPDATE requests SET status = ?
               WHERE id = ?
                 AND status = 'pending'
                 AND ((initiated_by='rider' AND driver_owner=?)
                      OR (initiated_by='driver' AND rider_owner=?))""",
            (status, request_id, decider_owner, decider_owner),
        )
        conn.commit()
        return cur.rowcount > 0
    finally:
        conn.close()


def cancel_request(request_id: str, actor_owner: str, message: str | None) -> bool:
    """Withdraw a ride, with an optional note left for the other party.

    PENDING: only the INITIATOR may withdraw their own outstanding ask/invite
    (the decider should accept/decline instead — that's a different action).
    ACCEPTED: EITHER party may back out — once a ride is confirmed, a driver
    backing out matters just as much as a rider doing so, so this is no
    longer initiator-only. Records `cancelled_by` so the OTHER party can be
    notified regardless of who originally initiated the request.
    """
    conn = _connect()
    try:
        cur = conn.execute(
            """UPDATE requests SET status='cancelled', message=?, cancelled_by=?
               WHERE id=?
                 AND (
                   (status='pending' AND
                     ((initiated_by='rider' AND rider_owner=?) OR (initiated_by='driver' AND driver_owner=?)))
                   OR (status='accepted' AND (rider_owner=? OR driver_owner=?))
                 )""",
            (message, actor_owner, request_id, actor_owner, actor_owner, actor_owner, actor_owner),
        )
        conn.commit()
        return cur.rowcount > 0
    finally:
        conn.close()


def mark_requests_done_for_event(event_id: str, role: str) -> None:
    """Record that `event_id`'s owner marked THEIR OWN ride done, on every
    currently-accepted request linking it — so the counterpart(s) can be
    notified. `role` is 'driver' or 'rider' (which side `event_id` is on).
    Purely informational: does NOT change `status`, cancel anything, or
    touch the other party's own event — see `mark_event_completed`."""
    conn = _connect()
    try:
        col = "driver_marked_done" if role == "driver" else "rider_marked_done"
        event_col = "driver_event_id" if role == "driver" else "rider_event_id"
        conn.execute(
            f"UPDATE requests SET {col} = 1 WHERE {event_col} = ? AND status = 'accepted'",
            (event_id,),
        )
        conn.commit()
    finally:
        conn.close()


def mark_requests_edited_for_event(event_id: str, role: str) -> None:
    """Record that `event_id`'s owner just edited it, on every currently-
    accepted request linking it — so the counterpart(s) can be notified
    their ride's details may have changed. Same reasoning/shape as
    `mark_requests_done_for_event`: per-owner, informational only, never a
    cascade — editing your own event never touches the other party's event
    or the request's `status`."""
    conn = _connect()
    try:
        col = "driver_edited" if role == "driver" else "rider_edited"
        event_col = "driver_event_id" if role == "driver" else "rider_event_id"
        conn.execute(
            f"UPDATE requests SET {col} = 1 WHERE {event_col} = ? AND status = 'accepted'",
            (event_id,),
        )
        conn.commit()
    finally:
        conn.close()


def edit_notices_for(owner: str) -> list[sqlite3.Row]:
    """Accepted requests where the COUNTERPART just edited their linked
    event and `owner` hasn't dismissed the notice yet — "this ride's
    details may have changed" prompts, one per linked ride, same
    never-a-cascade shape as `done_confirmations_for`."""
    conn = _connect()
    try:
        return conn.execute(
            """SELECT * FROM requests
               WHERE status = 'accepted'
                 AND (
                   (driver_owner = ? AND rider_edited = 1)
                   OR (rider_owner = ? AND driver_edited = 1)
                 )""",
            (owner, owner),
        ).fetchall()
    finally:
        conn.close()


def dismiss_edit_notice(request_id: str, owner: str) -> bool:
    """Clear a "this ride changed" notice by resetting the edited flag on
    the OTHER side of the row (the one that triggered `owner`'s notice) —
    unlike `dismiss_done_notice`, there's no separate durable record worth
    keeping here, so clearing the flag itself both dismisses the current
    notice and lets a LATER edit raise a fresh one."""
    conn = _connect()
    try:
        cur = conn.execute(
            """UPDATE requests SET
                   driver_edited = CASE WHEN rider_owner = ? THEN 0 ELSE driver_edited END,
                   rider_edited = CASE WHEN driver_owner = ? THEN 0 ELSE rider_edited END
               WHERE id = ? AND (rider_owner = ? OR driver_owner = ?)""",
            (owner, owner, request_id, owner, owner),
        )
        conn.commit()
        return cur.rowcount > 0
    finally:
        conn.close()


def cancel_pending_requests_for_event(event_id: str, owner: str) -> int:
    """Auto-decline every still-PENDING request linking `event_id` (either
    role — the event may be the driver side or the rider side of the
    request), when its owner marks the event done.

    Unlike `mark_requests_done_for_event` (informational-only, for already-
    ACCEPTED rides — see its docstring for why that must never cascade), a
    PENDING request has no real match to preserve: nobody has a seat yet,
    so there's nothing for this to silently drop. Leaving it pending would
    let it still be accepted afterward against an event that's no longer
    live (already moved to History) — exactly the "the app thinks we have a
    ride but the driver's event is done" ghost-match bug this prevents.
    Returns how many requests were cancelled.
    """
    conn = _connect()
    try:
        cur = conn.execute(
            """UPDATE requests SET status='cancelled', cancelled_by=?
               WHERE (rider_event_id = ? OR driver_event_id = ?) AND status='pending'""",
            (owner, event_id, event_id),
        )
        conn.commit()
        return cur.rowcount
    finally:
        conn.close()


def done_confirmations_for(owner: str) -> list[sqlite3.Row]:
    """Accepted requests where the COUNTERPART marked their own ride done,
    `owner` hasn't yet marked theirs, and `owner` hasn't dismissed the
    notice — "they said they're done, are you?" prompts, one per linked
    ride (a driver with several riders gets one per rider, independently —
    never a single action that could affect more than the one you respond
    to)."""
    conn = _connect()
    try:
        rows = conn.execute(
            """SELECT * FROM requests
               WHERE status = 'accepted'
                 AND (done_notice_dismissed_by IS NULL OR done_notice_dismissed_by != ?)
                 AND (
                   (driver_owner = ? AND rider_marked_done = 1 AND driver_marked_done = 0)
                   OR (rider_owner = ? AND driver_marked_done = 1 AND rider_marked_done = 0)
                 )""",
            (owner, owner, owner),
        ).fetchall()
        return rows
    finally:
        conn.close()


def dismiss_done_notice(request_id: str, owner: str) -> bool:
    """Clear a "ride done?" notice without marking your own side done —
    e.g. the other party marked done by mistake, or you're genuinely not
    done yet. Doesn't touch `status` or either side's event."""
    conn = _connect()
    try:
        cur = conn.execute(
            "UPDATE requests SET done_notice_dismissed_by = ? WHERE id = ? AND (rider_owner = ? OR driver_owner = ?)",
            (owner, request_id, owner, owner),
        )
        conn.commit()
        return cur.rowcount > 0
    finally:
        conn.close()


def delete_request(request_id: str, owner: str) -> bool:
    """Either party dismisses a request's notice (e.g. a driver clearing a
    'cancelled' card). If the thread has chat messages, we keep the row (just
    marked dismissed-by-`owner`) so the conversation still shows up in /chats
    for both parties; only a message-free row is deleted outright."""
    conn = _connect()
    try:
        row = conn.execute(
            "SELECT 1 FROM requests WHERE id=? AND (rider_owner=? OR driver_owner=?)",
            (request_id, owner, owner),
        ).fetchone()
        if row is None:
            return False
        has_messages = conn.execute(
            "SELECT 1 FROM messages WHERE request_id=? LIMIT 1", (request_id,)
        ).fetchone() is not None
        if has_messages:
            conn.execute("UPDATE requests SET notice_dismissed_by=? WHERE id=?", (owner, request_id))
        else:
            conn.execute(
                "DELETE FROM requests WHERE id=? AND (rider_owner=? OR driver_owner=?)",
                (request_id, owner, owner),
            )
        conn.commit()
        return True
    finally:
        conn.close()


def expire_stale_pending_requests() -> int:
    """Auto-clean any 'pending' request (nobody ever accepted/declined it)
    once the ride it was for is no longer happening — either side's event
    window has passed. Only meaningful for a ONE-TIME event (`days=[]`); a
    recurring event has no end date (its stored time is just an anchor, see
    `_normalize_recurring_trip`), so a pending ask against a recurring event
    never "expires" this way.

    Uses the same keep-if-it-has-chat-history rule as `delete_request`: a
    message-free pending row is hard-deleted, one with messages is instead
    marked 'cancelled' so the thread still shows up in /chats for both sides
    instead of vanishing. Called opportunistically from GET /events (cheap —
    most calls find nothing to expire) rather than on a background timer,
    since this project has no scheduler.
    """
    conn = _connect()
    try:
        now = datetime.now().isoformat()
        pending = conn.execute(
            "SELECT id, rider_event_id, driver_event_id FROM requests WHERE status='pending'"
        ).fetchall()
        expired_ids: list[str] = []
        for r in pending:
            for eid in (r["rider_event_id"], r["driver_event_id"]):
                ev = conn.execute("SELECT days, trip_json FROM events WHERE id=?", (eid,)).fetchone()
                if ev is None or json.loads(ev["days"]):
                    continue  # missing, or recurring (never "passed")
                trip = json.loads(ev["trip_json"])
                if trip["arrival"]["latest"] < now:
                    expired_ids.append(r["id"])
                    break
        for rid in expired_ids:
            has_messages = conn.execute(
                "SELECT 1 FROM messages WHERE request_id=? LIMIT 1", (rid,)
            ).fetchone() is not None
            if has_messages:
                conn.execute(
                    "UPDATE requests SET status='cancelled', message=? WHERE id=?",
                    ("Expired — the ride time passed with no response", rid),
                )
            else:
                conn.execute("DELETE FROM requests WHERE id=?", (rid,))
        if expired_ids:
            conn.commit()
        return len(expired_ids)
    finally:
        conn.close()


# --- chat (messages on a request thread) -----------------------------------
def add_message(request_id: str, sender_owner: str, body: str) -> sqlite3.Row:
    """Append a message to a request's thread; return the stored row."""
    conn = _connect()
    try:
        mid = uuid4().hex
        created = datetime.now(timezone.utc).isoformat()
        conn.execute(
            "INSERT INTO messages (id, request_id, sender_owner, body, created_at) VALUES (?,?,?,?,?)",
            (mid, request_id, sender_owner, body, created),
        )
        conn.commit()
        return conn.execute("SELECT * FROM messages WHERE id = ?", (mid,)).fetchone()
    finally:
        conn.close()


def list_messages(request_id: str) -> list[sqlite3.Row]:
    """All messages in a request's thread, oldest first."""
    conn = _connect()
    try:
        return conn.execute(
            "SELECT * FROM messages WHERE request_id = ? ORDER BY created_at",
            (request_id,),
        ).fetchall()
    finally:
        conn.close()


def last_message(request_id: str) -> sqlite3.Row | None:
    """The most recent message in a thread (or None if empty)."""
    conn = _connect()
    try:
        return conn.execute(
            "SELECT * FROM messages WHERE request_id = ? ORDER BY created_at DESC LIMIT 1",
            (request_id,),
        ).fetchone()
    finally:
        conn.close()


def mark_read(request_id: str, owner: str) -> None:
    """Record that `owner` has read this thread up to now."""
    conn = _connect()
    try:
        conn.execute(
            """INSERT INTO message_reads (request_id, owner, last_read_at) VALUES (?,?,?)
               ON CONFLICT(request_id, owner) DO UPDATE SET last_read_at=excluded.last_read_at""",
            (request_id, owner, datetime.now(timezone.utc).isoformat()),
        )
        conn.commit()
    finally:
        conn.close()


def unread_count(request_id: str, owner: str) -> int:
    """How many messages in this thread `owner` hasn't read (sent by the other party)."""
    conn = _connect()
    try:
        row = conn.execute(
            "SELECT last_read_at FROM message_reads WHERE request_id=? AND owner=?",
            (request_id, owner),
        ).fetchone()
        last_read = row["last_read_at"] if row else ""
        return conn.execute(
            """SELECT COUNT(*) AS n FROM messages
               WHERE request_id=? AND sender_owner!=? AND created_at > ?""",
            (request_id, owner, last_read),
        ).fetchone()["n"]
    finally:
        conn.close()


def requests_for_owner(owner: str) -> list[sqlite3.Row]:
    """Every request `owner` is a party to (either role, any status), newest first."""
    conn = _connect()
    try:
        return conn.execute(
            """SELECT * FROM requests
               WHERE rider_owner=? OR driver_owner=?
               ORDER BY created_at DESC""",
            (owner, owner),
        ).fetchall()
    finally:
        conn.close()


# --- chat, persisted PER COUNTERPART (not per request) ----------------------
# A chat is a relationship between two accounts, not a single ride request —
# asking the same person again later (a new request row) should continue the
# SAME conversation, not start a fresh empty one. Messages still physically
# live on whichever request row was active when they were sent (no schema
# change needed), but everything chat-facing reads/writes across ALL requests
# between the two accounts, so the thread reads as one continuous history.
def requests_between_owners(owner: str, counterpart: str) -> list[sqlite3.Row]:
    """Every request ever linking these two accounts (either direction, any
    status), oldest first."""
    conn = _connect()
    try:
        return conn.execute(
            """SELECT * FROM requests
               WHERE (rider_owner=? AND driver_owner=?) OR (rider_owner=? AND driver_owner=?)
               ORDER BY created_at ASC""",
            (owner, counterpart, counterpart, owner),
        ).fetchall()
    finally:
        conn.close()


def latest_request_id_between(owner: str, counterpart: str) -> str | None:
    """The most recently created request linking these two accounts, if any —
    new messages between them attach here (chat needs SOME request row to
    live on)."""
    conn = _connect()
    try:
        row = conn.execute(
            """SELECT id FROM requests
               WHERE (rider_owner=? AND driver_owner=?) OR (rider_owner=? AND driver_owner=?)
               ORDER BY created_at DESC LIMIT 1""",
            (owner, counterpart, counterpart, owner),
        ).fetchone()
    finally:
        conn.close()
    return row["id"] if row else None


def messages_between_owners(owner: str, counterpart: str) -> list[sqlite3.Row]:
    """Every message across every request linking these two accounts, oldest
    first — the full conversation, independent of which specific ride it was
    about."""
    conn = _connect()
    try:
        return conn.execute(
            """SELECT m.* FROM messages m
               JOIN requests r ON r.id = m.request_id
               WHERE (r.rider_owner=? AND r.driver_owner=?) OR (r.rider_owner=? AND r.driver_owner=?)
               ORDER BY m.created_at ASC""",
            (owner, counterpart, counterpart, owner),
        ).fetchall()
    finally:
        conn.close()


def unread_count_between(owner: str, counterpart: str) -> int:
    """Total unread messages from `counterpart` across every request between
    these two accounts."""
    return sum(unread_count(r["id"], owner) for r in requests_between_owners(owner, counterpart))


def mark_read_between(owner: str, counterpart: str) -> None:
    """Mark every request between these two accounts read, for `owner`."""
    for r in requests_between_owners(owner, counterpart):
        mark_read(r["id"], owner)


def list_events(owner: str) -> list[tuple[str, list[int], Trip]]:
    """All of `owner`'s events as (id, days, trip)."""
    conn = _connect()
    try:
        rows = conn.execute(
            "SELECT id, days, trip_json FROM events WHERE owner = ? ORDER BY id", (owner,)
        ).fetchall()
    finally:
        conn.close()
    out = []
    for r in rows:
        days = json.loads(r["days"])
        trip = Trip.model_validate_json(r["trip_json"])
        out.append((r["id"], days, _normalize_recurring_trip(days, trip)))
    return out


# --- Friends ----------------------------------------------------------------
# A bidirectional relationship, invited via the same code/link mechanism as
# everything else. No carpool/matching logic keys off friendship directly —
# it's a faster way to find someone to invite to a group or event than typing
# a raw code, nothing more.

def _friend_pair(a: str, b: str) -> tuple[str, str]:
    """Sort a friendship pair so each (a, b) has exactly one row regardless of
    who invited whom — every read/write goes through this so lookups never
    have to check both orderings."""
    return (a, b) if a < b else (b, a)


def create_friend_invite(owner: str) -> str:
    """Mint a fresh, single-use invite code for `owner` to share."""
    conn = _connect()
    try:
        code = _new_invite_code(conn, table="friend_invites", column="code")
        conn.execute(
            "INSERT INTO friend_invites (code, owner, created_at) VALUES (?,?,?)",
            (code, owner, datetime.now().isoformat()),
        )
        conn.commit()
        return code
    finally:
        conn.close()


def get_friend_invite(code: str) -> str | None:
    """The inviter's owner id for a not-yet-redeemed friend code, or None."""
    conn = _connect()
    try:
        row = conn.execute("SELECT owner FROM friend_invites WHERE code = ?", (code,)).fetchone()
    finally:
        conn.close()
    return row["owner"] if row else None


def redeem_friend_invite(code: str, redeemer: str) -> str | None:
    """Consume a friend invite code: create the friendship and delete the code
    so it can't be redeemed a second time. Returns the inviter's owner id, or
    None if the code doesn't exist. Rejects redeeming your own code (same
    "that's your own code" rule as event invites) by returning None — the
    caller (main.py) turns that into the same 400 the event-invite path uses.
    """
    conn = _connect()
    try:
        row = conn.execute("SELECT owner FROM friend_invites WHERE code = ?", (code,)).fetchone()
        if row is None or row["owner"] == redeemer:
            return None
        inviter = row["owner"]
        a, b = _friend_pair(inviter, redeemer)
        conn.execute(
            "INSERT OR IGNORE INTO friendships (owner_a, owner_b, created_at) VALUES (?,?,?)",
            (a, b, datetime.now().isoformat()),
        )
        conn.execute("DELETE FROM friend_invites WHERE code = ?", (code,))
        conn.commit()
        return inviter
    finally:
        conn.close()


def list_friends(owner: str) -> list[str]:
    """Every owner id `owner` is friends with, either side of the pair."""
    conn = _connect()
    try:
        rows = conn.execute(
            "SELECT owner_a, owner_b FROM friendships WHERE owner_a = ? OR owner_b = ?",
            (owner, owner),
        ).fetchall()
    finally:
        conn.close()
    return [r["owner_b"] if r["owner_a"] == owner else r["owner_a"] for r in rows]


def are_friends(a: str, b: str) -> bool:
    conn = _connect()
    try:
        pa, pb = _friend_pair(a, b)
        row = conn.execute(
            "SELECT 1 FROM friendships WHERE owner_a = ? AND owner_b = ?", (pa, pb)
        ).fetchone()
        return row is not None
    finally:
        conn.close()


def remove_friendship(a: str, b: str) -> bool:
    conn = _connect()
    try:
        pa, pb = _friend_pair(a, b)
        cur = conn.execute("DELETE FROM friendships WHERE owner_a = ? AND owner_b = ?", (pa, pb))
        conn.commit()
        return cur.rowcount > 0
    finally:
        conn.close()


# --- Groups ------------------------------------------------------------------
# A persistent group of people, invited via a reusable code/link (unlike a
# friend/event invite, a group's code is NOT consumed on redeem — many people
# join the same group over time by entering the same code). Post an event to
# a group and every member sees it; group membership is also the identity a
# group event participation check runs against (see group_events, phase 3).

def create_group(owner: str, group_id: str, name: str) -> str:
    """Create a group, auto-adding its creator as the first (admin) member.
    Returns the group's invite code."""
    conn = _connect()
    try:
        code = _new_invite_code(conn, table="groups", column="invite_code")
        now = datetime.now().isoformat()
        conn.execute(
            "INSERT INTO groups (id, name, owner, invite_code, created_at) VALUES (?,?,?,?,?)",
            (group_id, name, owner, code, now),
        )
        conn.execute(
            "INSERT INTO group_members (group_id, owner, joined_at, role) VALUES (?,?,?,?)",
            (group_id, owner, now, "owner"),
        )
        conn.commit()
        return code
    finally:
        conn.close()


def get_group(group_id: str) -> sqlite3.Row | None:
    conn = _connect()
    try:
        return conn.execute("SELECT * FROM groups WHERE id = ?", (group_id,)).fetchone()
    finally:
        conn.close()


def get_group_by_invite_code(code: str) -> sqlite3.Row | None:
    conn = _connect()
    try:
        return conn.execute("SELECT * FROM groups WHERE invite_code = ?", (code,)).fetchone()
    finally:
        conn.close()


def list_groups_for_owner(owner: str) -> list[sqlite3.Row]:
    """Every group `owner` is a member of, most recently joined first."""
    conn = _connect()
    try:
        return conn.execute(
            """SELECT g.* FROM groups g
               JOIN group_members m ON m.group_id = g.id
               WHERE m.owner = ? ORDER BY m.joined_at DESC""",
            (owner,),
        ).fetchall()
    finally:
        conn.close()


def is_group_member(group_id: str, owner: str) -> bool:
    conn = _connect()
    try:
        row = conn.execute(
            "SELECT 1 FROM group_members WHERE group_id = ? AND owner = ?", (group_id, owner)
        ).fetchone()
        return row is not None
    finally:
        conn.close()


def add_group_member(group_id: str, owner: str) -> bool:
    """Join a group (idempotent — joining twice is a no-op, not an error).
    Returns False if the group doesn't exist."""
    conn = _connect()
    try:
        if conn.execute("SELECT 1 FROM groups WHERE id = ?", (group_id,)).fetchone() is None:
            return False
        conn.execute(
            "INSERT OR IGNORE INTO group_members (group_id, owner, joined_at, role) VALUES (?,?,?,?)",
            (group_id, owner, datetime.now().isoformat(), "member"),
        )
        conn.commit()
        return True
    finally:
        conn.close()


def group_members(group_id: str) -> list[sqlite3.Row]:
    conn = _connect()
    try:
        return conn.execute(
            "SELECT * FROM group_members WHERE group_id = ? ORDER BY joined_at", (group_id,)
        ).fetchall()
    finally:
        conn.close()


def remove_group_member(group_id: str, owner: str) -> bool:
    conn = _connect()
    try:
        cur = conn.execute(
            "DELETE FROM group_members WHERE group_id = ? AND owner = ?", (group_id, owner)
        )
        conn.commit()
        return cur.rowcount > 0
    finally:
        conn.close()


# --- Group events + participants ---------------------------------------------
# The shared spine (one destination + shared windows) plus one row per person
# who's joined it — each participant brings their OWN origin/times/can-drive,
# unlike a plain `events` row's single pre-declared Trip+role. See phase 4
# (matcher-adjacent solver) for how a set of participants becomes an actual
# driver + ordered riders; this layer is pure data + join/leave/opt-in.

_PARTICIPANT_COLS = {
    "origin_lat", "origin_lng", "origin_label",
    "out_pickup_earliest", "out_pickup_latest",
    "ret_arrival_earliest", "ret_arrival_latest",
    "can_drive", "prefers_to_drive", "seats", "share_ok",
    "join_outbound", "join_return",
}


def create_group_event(
    owner: str, group_event_id: str, group_id: str | None, title: str | None,
    dest_lat: float, dest_lng: float, dest_label: str | None, days: list[int],
    two_way: bool, out_arrival_earliest: str, out_arrival_latest: str,
    ret_pickup_earliest: str | None, ret_pickup_latest: str | None,
    creator_participant: dict,
) -> str:
    """Create the event spine AND join its creator as the first participant
    (their own origin/windows/can-drive come from `creator_participant`, same
    shape `upsert_participant` takes — even the creator is just a
    participant, nothing is pre-declared for them). Returns the invite code."""
    conn = _connect()
    try:
        code = _new_invite_code(conn, table="group_events", column="invite_code")
        now = datetime.now().isoformat()
        conn.execute(
            """INSERT INTO group_events
               (id, group_id, owner, title, dest_lat, dest_lng, dest_label, days,
                two_way, out_arrival_earliest, out_arrival_latest,
                ret_pickup_earliest, ret_pickup_latest, invite_code, created_at)
               VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)""",
            (
                group_event_id, group_id, owner, title, dest_lat, dest_lng, dest_label,
                json.dumps(days), int(two_way), out_arrival_earliest, out_arrival_latest,
                ret_pickup_earliest, ret_pickup_latest, code, now,
            ),
        )
        conn.commit()
    finally:
        conn.close()
    upsert_participant(group_event_id, owner, creator_participant)
    return code


def get_group_event(group_event_id: str) -> sqlite3.Row | None:
    conn = _connect()
    try:
        return conn.execute("SELECT * FROM group_events WHERE id = ?", (group_event_id,)).fetchone()
    finally:
        conn.close()


def get_group_event_by_invite_code(code: str) -> sqlite3.Row | None:
    conn = _connect()
    try:
        return conn.execute("SELECT * FROM group_events WHERE invite_code = ?", (code,)).fetchone()
    finally:
        conn.close()


def list_group_events_for_owner(owner: str) -> list[sqlite3.Row]:
    """Every group event `owner` currently participates in ('joined' status),
    most recently joined first."""
    conn = _connect()
    try:
        return conn.execute(
            """SELECT ge.* FROM group_events ge
               JOIN event_participants p ON p.group_event_id = ge.id
               WHERE p.owner = ? AND p.status = 'joined'
               ORDER BY p.joined_at DESC""",
            (owner,),
        ).fetchall()
    finally:
        conn.close()


def upsert_participant(group_event_id: str, owner: str, fields: dict) -> str:
    """Join (or update your own join of) a group event. A participant row is
    unique per (group_event_id, owner) — re-joining after having left, or
    calling this again to change your own times/can-drive, updates the SAME
    row (and flips status back to 'joined') rather than creating a duplicate.
    Returns the participant id."""
    cols = [c for c in fields if c in _PARTICIPANT_COLS]
    conn = _connect()
    try:
        existing = conn.execute(
            "SELECT id FROM event_participants WHERE group_event_id = ? AND owner = ?",
            (group_event_id, owner),
        ).fetchone()
        now = datetime.now().isoformat()
        if existing is not None:
            pid = existing["id"]
            sets = ", ".join(f"{c}=?" for c in cols)
            conn.execute(
                f"UPDATE event_participants SET {sets}, status='joined' WHERE id=?",  # noqa: S608
                (*[fields[c] for c in cols], pid),
            )
        else:
            pid = uuid4().hex
            all_cols = ["id", "group_event_id", "owner", "joined_at", *cols]
            placeholders = ", ".join("?" for _ in all_cols)
            conn.execute(
                f"INSERT INTO event_participants ({', '.join(all_cols)}) VALUES ({placeholders})",  # noqa: S608
                (pid, group_event_id, owner, now, *[fields[c] for c in cols]),
            )
        conn.commit()
        return pid
    finally:
        conn.close()


def get_participant(group_event_id: str, owner: str) -> sqlite3.Row | None:
    conn = _connect()
    try:
        return conn.execute(
            "SELECT * FROM event_participants WHERE group_event_id = ? AND owner = ?",
            (group_event_id, owner),
        ).fetchone()
    finally:
        conn.close()


def list_participants(group_event_id: str, status: str | None = None) -> list[sqlite3.Row]:
    conn = _connect()
    try:
        if status is None:
            return conn.execute(
                "SELECT * FROM event_participants WHERE group_event_id = ? ORDER BY joined_at", (group_event_id,)
            ).fetchall()
        return conn.execute(
            "SELECT * FROM event_participants WHERE group_event_id = ? AND status = ? ORDER BY joined_at",
            (group_event_id, status),
        ).fetchall()
    finally:
        conn.close()


def set_participant_status(group_event_id: str, owner: str, status: str) -> bool:
    conn = _connect()
    try:
        cur = conn.execute(
            "UPDATE event_participants SET status = ? WHERE group_event_id = ? AND owner = ?",
            (status, group_event_id, owner),
        )
        conn.commit()
        return cur.rowcount > 0
    finally:
        conn.close()


# --- Assignments (propose-then-confirm) ---------------------------------
# One "propose" call persists a fresh generation of assignments (one row per
# car) + assignment_members (one row per person in that car, carrying the
# solver's OUTPUT seat_role). See group_matcher.assign_roles for how a
# generation's cars/members are computed; this layer only stores the result
# and tracks each member's own accept/decline.

def latest_generation(group_event_id: str, leg: str, occ_date: str | None) -> int:
    """The highest generation number already used for this (event, leg,
    date) combination, or 0 if none yet — the next propose call uses +1."""
    conn = _connect()
    try:
        row = conn.execute(
            """SELECT MAX(generation) AS g FROM assignments
               WHERE group_event_id = ? AND leg = ? AND occ_date IS ?""",
            (group_event_id, leg, occ_date),
        ).fetchone()
        return (row["g"] or 0) if row else 0
    finally:
        conn.close()


def create_assignment_generation(
    group_event_id: str, leg: str, occ_date: str | None,
    cars: list[dict],
) -> int:
    """Persist a fresh generation of proposed cars for (event, leg, date).
    Each item in `cars` is {"driver_owner": str, "members": [{"owner": str,
    "seat_role": "driver"|"rider", "pickup_order": int|None}]}. Returns the
    new generation number."""
    conn = _connect()
    try:
        generation = (
            conn.execute(
                """SELECT MAX(generation) AS g FROM assignments
                   WHERE group_event_id = ? AND leg = ? AND occ_date IS ?""",
                (group_event_id, leg, occ_date),
            ).fetchone()["g"] or 0
        ) + 1
        now = datetime.now().isoformat()
        for car in cars:
            assignment_id = uuid4().hex
            conn.execute(
                """INSERT INTO assignments
                   (id, group_event_id, leg, occ_date, generation, driver_owner, created_at)
                   VALUES (?,?,?,?,?,?,?)""",
                (assignment_id, group_event_id, leg, occ_date, generation, car["driver_owner"], now),
            )
            for m in car["members"]:
                conn.execute(
                    """INSERT INTO assignment_members (assignment_id, owner, seat_role, pickup_order)
                       VALUES (?,?,?,?)""",
                    (assignment_id, m["owner"], m["seat_role"], m.get("pickup_order")),
                )
        conn.commit()
        return generation
    finally:
        conn.close()


def get_assignments(group_event_id: str, leg: str, occ_date: str | None, generation: int | None = None) -> list[sqlite3.Row]:
    """The assignment (car) rows for a generation — the latest one if
    `generation` is omitted."""
    conn = _connect()
    try:
        gen = generation if generation is not None else latest_generation(group_event_id, leg, occ_date)
        return conn.execute(
            """SELECT * FROM assignments
               WHERE group_event_id = ? AND leg = ? AND occ_date IS ? AND generation = ?
               ORDER BY driver_owner""",
            (group_event_id, leg, occ_date, gen),
        ).fetchall()
    finally:
        conn.close()


def get_assignment(assignment_id: str) -> sqlite3.Row | None:
    conn = _connect()
    try:
        return conn.execute("SELECT * FROM assignments WHERE id = ?", (assignment_id,)).fetchone()
    finally:
        conn.close()


def assignment_members(assignment_id: str) -> list[sqlite3.Row]:
    conn = _connect()
    try:
        return conn.execute(
            "SELECT * FROM assignment_members WHERE assignment_id = ? ORDER BY pickup_order", (assignment_id,)
        ).fetchall()
    finally:
        conn.close()


def get_assignment_member(assignment_id: str, owner: str) -> sqlite3.Row | None:
    conn = _connect()
    try:
        return conn.execute(
            "SELECT * FROM assignment_members WHERE assignment_id = ? AND owner = ?", (assignment_id, owner)
        ).fetchone()
    finally:
        conn.close()


def set_assignment_member_response(assignment_id: str, owner: str, response: str) -> bool:
    conn = _connect()
    try:
        cur = conn.execute(
            "UPDATE assignment_members SET response = ? WHERE assignment_id = ? AND owner = ?",
            (response, assignment_id, owner),
        )
        conn.commit()
        return cur.rowcount > 0
    finally:
        conn.close()


# --- Occurrence exceptions (skip a single date) -----------------------------
def add_occurrence_exception(group_event_id: str, owner: str, occ_date: str, leg: str) -> None:
    """Record a drop-out for one date (idempotent — skipping twice is a
    no-op, not an error)."""
    conn = _connect()
    try:
        conn.execute(
            """INSERT OR IGNORE INTO occurrence_exceptions
               (group_event_id, owner, occ_date, leg, created_at) VALUES (?,?,?,?,?)""",
            (group_event_id, owner, occ_date, leg, datetime.now().isoformat()),
        )
        conn.commit()
    finally:
        conn.close()


def remove_occurrence_exception(group_event_id: str, owner: str, occ_date: str, leg: str) -> bool:
    """Un-skip — you're back in for that date. Returns False if you hadn't
    skipped it in the first place."""
    conn = _connect()
    try:
        cur = conn.execute(
            """DELETE FROM occurrence_exceptions
               WHERE group_event_id = ? AND owner = ? AND occ_date = ? AND leg = ?""",
            (group_event_id, owner, occ_date, leg),
        )
        conn.commit()
        return cur.rowcount > 0
    finally:
        conn.close()


def exceptions_for_date(group_event_id: str, occ_date: str) -> list[sqlite3.Row]:
    """Every drop-out recorded for this event on this specific date."""
    conn = _connect()
    try:
        return conn.execute(
            "SELECT * FROM occurrence_exceptions WHERE group_event_id = ? AND occ_date = ?",
            (group_event_id, occ_date),
        ).fetchall()
    finally:
        conn.close()


# --- Occurrence availability (per-date "can you drive?") --------------------
def set_occurrence_availability(group_event_id: str, owner: str, occ_date: str, state: str) -> None:
    """Record (or change) one family's drive availability for one date.
    Re-answering replaces the previous answer — the latest word wins."""
    conn = _connect()
    try:
        conn.execute(
            """INSERT INTO occurrence_availability
               (group_event_id, owner, occ_date, state, created_at) VALUES (?,?,?,?,?)
               ON CONFLICT (group_event_id, owner, occ_date) DO UPDATE SET
                   state = excluded.state, created_at = excluded.created_at""",
            (group_event_id, owner, occ_date, state, datetime.now().isoformat()),
        )
        conn.commit()
    finally:
        conn.close()


def clear_occurrence_availability(group_event_id: str, owner: str, occ_date: str) -> bool:
    """Back to the static default for that date. False if nothing was set."""
    conn = _connect()
    try:
        cur = conn.execute(
            """DELETE FROM occurrence_availability
               WHERE group_event_id = ? AND owner = ? AND occ_date = ?""",
            (group_event_id, owner, occ_date),
        )
        conn.commit()
        return cur.rowcount > 0
    finally:
        conn.close()


def availability_for_date(group_event_id: str, occ_date: str) -> list[sqlite3.Row]:
    """Every per-date availability answer for this event on this date."""
    conn = _connect()
    try:
        return conn.execute(
            "SELECT * FROM occurrence_availability WHERE group_event_id = ? AND occ_date = ?",
            (group_event_id, occ_date),
        ).fetchall()
    finally:
        conn.close()


def list_availability(group_event_id: str) -> list[sqlite3.Row]:
    """ALL per-date availability answers for this event (every owner, every
    date) — shipped with the event payload so the client can compute its own
    'can you drive tomorrow?' prompt with no extra polling."""
    conn = _connect()
    try:
        return conn.execute(
            "SELECT * FROM occurrence_availability WHERE group_event_id = ? ORDER BY occ_date, owner",
            (group_event_id,),
        ).fetchall()
    finally:
        conn.close()


# --- Thread-keyed chat (groups + direct, request-independent) ---------------
def direct_thread_key(a: str, b: str) -> str:
    """One canonical key per pair of people, regardless of who writes first."""
    pa, pb = _friend_pair(a, b)
    return f"{pa}|{pb}"


def add_chat_message(thread_kind: str, thread_key: str, sender_owner: str, body: str) -> sqlite3.Row:
    """Append a message to a thread; return the stored row."""
    conn = _connect()
    try:
        mid = uuid4().hex
        created = datetime.now(timezone.utc).isoformat()
        conn.execute(
            """INSERT INTO chat_messages (id, thread_kind, thread_key, sender_owner, body, created_at)
               VALUES (?,?,?,?,?,?)""",
            (mid, thread_kind, thread_key, sender_owner, body, created),
        )
        conn.commit()
        return conn.execute("SELECT * FROM chat_messages WHERE id = ?", (mid,)).fetchone()
    finally:
        conn.close()


def list_chat_messages(thread_kind: str, thread_key: str) -> list[sqlite3.Row]:
    """All messages in one thread, oldest first."""
    conn = _connect()
    try:
        return conn.execute(
            "SELECT * FROM chat_messages WHERE thread_kind = ? AND thread_key = ? ORDER BY created_at",
            (thread_kind, thread_key),
        ).fetchall()
    finally:
        conn.close()


def mark_chat_read(thread_kind: str, thread_key: str, owner: str) -> None:
    """Record that `owner` has read this thread up to now."""
    conn = _connect()
    try:
        conn.execute(
            """INSERT INTO chat_reads (thread_kind, thread_key, owner, last_read_at) VALUES (?,?,?,?)
               ON CONFLICT(thread_kind, thread_key, owner) DO UPDATE SET last_read_at=excluded.last_read_at""",
            (thread_kind, thread_key, owner, datetime.now(timezone.utc).isoformat()),
        )
        conn.commit()
    finally:
        conn.close()


def chat_unread_count(thread_kind: str, thread_key: str, owner: str) -> int:
    """Messages in this thread `owner` hasn't read (sent by anyone else)."""
    conn = _connect()
    try:
        row = conn.execute(
            "SELECT last_read_at FROM chat_reads WHERE thread_kind=? AND thread_key=? AND owner=?",
            (thread_kind, thread_key, owner),
        ).fetchone()
        last_read = row["last_read_at"] if row else ""
        return conn.execute(
            """SELECT COUNT(*) AS n FROM chat_messages
               WHERE thread_kind=? AND thread_key=? AND sender_owner!=? AND created_at > ?""",
            (thread_kind, thread_key, owner, last_read),
        ).fetchone()["n"]
    finally:
        conn.close()


def list_chat_threads(owner: str) -> list[dict]:
    """Every thread `owner` can see that has at least one message — their
    direct conversations plus every group they belong to — each with its
    last message, newest-first. Group threads the owner has never opened
    still appear (a new group message should surface in the inbox)."""
    conn = _connect()
    threads: list[dict] = []
    try:
        # Direct: any thread whose key contains this owner on either side.
        rows = conn.execute(
            """SELECT thread_key, MAX(created_at) AS last_at FROM chat_messages
               WHERE thread_kind = 'direct' AND (thread_key LIKE ? OR thread_key LIKE ?)
               GROUP BY thread_key""",
            (f"{owner}|%", f"%|{owner}"),
        ).fetchall()
        for r in rows:
            a, b = r["thread_key"].split("|", 1)
            counterpart = b if a == owner else a
            threads.append({"kind": "direct", "key": r["thread_key"],
                            "counterpart_owner": counterpart, "last_at": r["last_at"]})
        # Group: every group the owner belongs to that has messages.
        rows = conn.execute(
            """SELECT m.thread_key, MAX(m.created_at) AS last_at
               FROM chat_messages m
               JOIN group_members gm ON gm.group_id = m.thread_key AND gm.owner = ?
               WHERE m.thread_kind = 'group'
               GROUP BY m.thread_key""",
            (owner,),
        ).fetchall()
        for r in rows:
            threads.append({"kind": "group", "key": r["thread_key"],
                            "counterpart_owner": None, "last_at": r["last_at"]})
    finally:
        conn.close()
    threads.sort(key=lambda t: t["last_at"], reverse=True)
    return threads


def share_group(a: str, b: str) -> bool:
    """Are these two people members of at least one common group?"""
    conn = _connect()
    try:
        row = conn.execute(
            """SELECT 1 FROM group_members ga
               JOIN group_members gb ON gb.group_id = ga.group_id AND gb.owner = ?
               WHERE ga.owner = ? LIMIT 1""",
            (b, a),
        ).fetchone()
        return row is not None
    finally:
        conn.close()


def share_group_event(a: str, b: str) -> bool:
    """Are these two people joined participants of at least one common event?"""
    conn = _connect()
    try:
        row = conn.execute(
            """SELECT 1 FROM event_participants pa
               JOIN event_participants pb
                 ON pb.group_event_id = pa.group_event_id
                AND pb.owner = ? AND pb.status = 'joined'
               WHERE pa.owner = ? AND pa.status = 'joined' LIMIT 1""",
            (b, a),
        ).fetchone()
        return row is not None
    finally:
        conn.close()


# --- Friend-direct event invites ---------------------------------------------
def create_event_invite(group_event_id: str, from_owner: str, to_owner: str) -> None:
    """Invite one friend to an event. Re-inviting (even after a decline)
    resets the invite to pending — plans change, asking again is legitimate."""
    conn = _connect()
    try:
        conn.execute(
            """INSERT INTO event_invites (group_event_id, from_owner, to_owner, status, created_at)
               VALUES (?,?,?,'pending',?)
               ON CONFLICT (group_event_id, to_owner) DO UPDATE SET
                   from_owner = excluded.from_owner, status = 'pending',
                   created_at = excluded.created_at""",
            (group_event_id, from_owner, to_owner, datetime.now().isoformat()),
        )
        conn.commit()
    finally:
        conn.close()


def list_event_invites_for(owner: str, status: str = "pending") -> list[sqlite3.Row]:
    """Invites waiting on `owner`'s decision, newest first."""
    conn = _connect()
    try:
        return conn.execute(
            """SELECT * FROM event_invites WHERE to_owner = ? AND status = ?
               ORDER BY created_at DESC""",
            (owner, status),
        ).fetchall()
    finally:
        conn.close()


def get_event_invite(group_event_id: str, to_owner: str) -> sqlite3.Row | None:
    conn = _connect()
    try:
        return conn.execute(
            "SELECT * FROM event_invites WHERE group_event_id = ? AND to_owner = ?",
            (group_event_id, to_owner),
        ).fetchone()
    finally:
        conn.close()


def set_event_invite_status(group_event_id: str, to_owner: str, status: str) -> bool:
    conn = _connect()
    try:
        cur = conn.execute(
            "UPDATE event_invites SET status = ? WHERE group_event_id = ? AND to_owner = ?",
            (status, group_event_id, to_owner),
        )
        conn.commit()
        return cur.rowcount > 0
    finally:
        conn.close()
