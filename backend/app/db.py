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
from datetime import datetime, timezone
from uuid import uuid4

def _connect() -> sqlite3.Connection:
    """One connection per operation — simple and safe for this app's scale.
    The db file lives next to wherever the server runs; override with the
    CARPOOL_DB env var (the tests point it at a throwaway temp file)."""
    conn = sqlite3.connect(os.getenv("CARPOOL_DB", "carpool.db"))
    conn.row_factory = sqlite3.Row
    return conn


def init_db() -> None:
    conn = _connect()
    try:
        # Self-heal: the event-family tables changed shape (single times
        # replaced windows, per-leg can-drive, return address) and this file
        # migrates via CREATE TABLE IF NOT EXISTS — an existing dev db would
        # keep the OLD shape forever. Detect the old schema and drop the
        # whole family; demo data loss is accepted (equivalent to deleting
        # carpool.db by hand). Tests always start from a fresh file.
        ge_cols = {r["name"] for r in conn.execute("PRAGMA table_info(group_events)").fetchall()}
        if "out_arrival_earliest" in ge_cols:
            for table in (
                "assignment_members", "assignments", "occurrence_exceptions",
                "occurrence_availability", "event_invites", "event_participants",
                "group_events",
            ):
                conn.execute(f"DROP TABLE IF EXISTS {table}")
        conn.execute(
            """CREATE TABLE IF NOT EXISTS users (
                   id        TEXT PRIMARY KEY,
                   username  TEXT UNIQUE NOT NULL,
                   salt      TEXT NOT NULL,
                   pw_hash   TEXT NOT NULL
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
                   out_arrive_by        TEXT NOT NULL,    -- the single shared "be there by" time
                   ret_leave_at         TEXT,             -- when the event lets out (two_way only)
                   invite_code          TEXT NOT NULL,
                   created_at           TEXT NOT NULL
               )"""
        )
        # Migration: a chosen emoji for the event (school/sport/work/…), shown
        # in place of the generic 🏁 destination flag on the map + itinerary +
        # headers. NULL = none picked (fall back to 🏁).
        ge_cols2 = {r["name"] for r in conn.execute("PRAGMA table_info(group_events)").fetchall()}
        if "emoji" not in ge_cols2:
            conn.execute("ALTER TABLE group_events ADD COLUMN emoji TEXT")
        # Migration: cluster_wait_min — the return-leg clustering knob. Two
        # families whose individual pickup ("lets out") times are within this
        # many minutes of each other MAY share a return car (the earlier one
        # waits); further apart means separate cars. `ret_leave_at` is now the
        # event's DEFAULT lets-out time — each participant may override it
        # with their own `ret_leave_at` (see event_participants below).
        if "cluster_wait_min" not in ge_cols2:
            conn.execute(
                "ALTER TABLE group_events ADD COLUMN cluster_wait_min INTEGER NOT NULL DEFAULT 20"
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
                   out_earliest_leave   TEXT,             -- set when join_outbound (single time)
                   ret_home_by          TEXT,             -- set when join_return (single time)
                   ret_dest_lat         REAL,             -- return drop-off; NULL = same as origin
                   ret_dest_lng         REAL,
                   ret_dest_label       TEXT,
                   can_drive_out        INTEGER NOT NULL DEFAULT 0,
                   prefers_drive_out    INTEGER NOT NULL DEFAULT 0,
                   can_drive_ret        INTEGER NOT NULL DEFAULT 0,
                   prefers_drive_ret    INTEGER NOT NULL DEFAULT 0,
                   seats                INTEGER NOT NULL DEFAULT 1,
                   share_ok             INTEGER NOT NULL DEFAULT 1,
                   join_outbound        INTEGER NOT NULL DEFAULT 1,
                   join_return          INTEGER NOT NULL DEFAULT 1,
                   status               TEXT NOT NULL DEFAULT 'joined',  -- 'joined' | 'left'
                   joined_at            TEXT NOT NULL,
                   UNIQUE (group_event_id, owner)
               )"""
        )
        # Migration: party_size — how many of this family actually need the
        # ride. Separate from `seats` (what they'd OFFER others if they drove);
        # the two were conflated into `seats`, which is wrong because the solver
        # decides the role. Defaults to 1 (the old implicit assumption).
        ep_cols = {r["name"] for r in conn.execute("PRAGMA table_info(event_participants)").fetchall()}
        if "party_size" not in ep_cols:
            conn.execute("ALTER TABLE event_participants ADD COLUMN party_size INTEGER NOT NULL DEFAULT 1")
        # Migration: per-family return departure time ("my kid gets picked up
        # at 6:00"). NULL = the event's own ret_leave_at (the default lets-out
        # time). The return solver clusters families by THIS time + geography
        # instead of assuming one shared boarding moment.
        if "ret_leave_at" not in ep_cols:
            conn.execute("ALTER TABLE event_participants ADD COLUMN ret_leave_at TEXT")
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
        # Migration: depart_at — each CAR's own planned departure. Return legs
        # are no longer one shared boarding moment: each cluster's car leaves
        # when ITS families' kids get out, so the departure belongs on the car
        # row, not the event. NULL on rows that predate this (or outbound rows
        # where the timeline already carries it).
        a_cols = {r["name"] for r in conn.execute("PRAGMA table_info(assignments)").fetchall()}
        if "depart_at" not in a_cols:
            conn.execute("ALTER TABLE assignments ADD COLUMN depart_at TEXT")
        # One row per (event, leg, date, driver) actually DRIVEN — the
        # fairness ledger. Written when a past occurrence is frozen (history,
        # not plans: a proposed assignment someone backed out of never counts).
        # `people_carried` = Σ party_size of the riders they hauled, for
        # load-weighted fairness later; 0 = drove alone.
        conn.execute(
            """CREATE TABLE IF NOT EXISTS drive_history (
                   group_event_id TEXT NOT NULL,
                   leg            TEXT NOT NULL,   -- 'outbound' | 'return'
                   occ_date       TEXT NOT NULL,   -- real ISO date
                   owner          TEXT NOT NULL,   -- who drove
                   people_carried INTEGER NOT NULL DEFAULT 0,
                   recorded_at    TEXT NOT NULL,
                   PRIMARY KEY (group_event_id, leg, occ_date, owner)
               )"""
        )
        # Manual opt-in ("I want to hop in Sarah's car"): a rider pinning
        # themselves to a specific driver's car for a leg. occ_date NULL =
        # series-wide; a dated pin overrides a series pin for that date. The
        # solver honors a pin as a hard preference when feasible; an
        # infeasible pin degrades to normal auto-assignment (the pin row
        # stays, so the UI can say "couldn't seat you with Sarah").
        conn.execute(
            """CREATE TABLE IF NOT EXISTS car_pins (
                   group_event_id      TEXT NOT NULL,
                   owner               TEXT NOT NULL,   -- the rider doing the choosing
                   leg                 TEXT NOT NULL,   -- 'outbound' | 'return'
                   occ_date            TEXT,            -- NULL = every occurrence
                   target_driver_owner TEXT NOT NULL,   -- whose car they want
                   created_at          TEXT NOT NULL
               )"""
        )
        # The weekly prompt's bookkeeping: has this family answered "what's
        # your schedule this week?" for this event yet? The ANSWERS themselves
        # land as occurrence_availability / occurrence_exceptions rows (the
        # per-date model that already exists); this table only tracks
        # submission so the client knows whether to prompt.
        conn.execute(
            """CREATE TABLE IF NOT EXISTS weekly_submissions (
                   owner          TEXT NOT NULL,
                   group_event_id TEXT NOT NULL,
                   week_start     TEXT NOT NULL,   -- ISO date of the week's Monday
                   submitted_at   TEXT NOT NULL,
                   PRIMARY KEY (owner, group_event_id, week_start)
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
        # Per-DATE drive availability: a participant's static `can_drive_out`/
        # `can_drive_ret` says "we can generally drive"; `state`/`state_ret`
        # override those for one occurrence, PER LEG — 'yes' (can drive that
        # day even if statically no), 'no' (can't that day), or 'unsure'
        # (don't count on me). Two separate columns (not one shared answer)
        # because "can you drive there?" and "can you drive back?" are
        # genuinely different questions with different answers. Attendance
        # itself is occurrence_exceptions' job, not this.
        conn.execute(
            """CREATE TABLE IF NOT EXISTS occurrence_availability (
                   group_event_id TEXT NOT NULL,
                   owner          TEXT NOT NULL,
                   occ_date       TEXT NOT NULL,   -- real ISO date
                   state          TEXT,            -- outbound: 'yes' | 'no' | 'unsure' | null = unanswered
                   state_ret      TEXT,             -- return: same values, independent of `state`
                   -- Per-date overrides of the static participant fields,
                   -- answered from the day's own "are you riding?" question —
                   -- display/planning only for now (not yet consumed by the
                   -- solver's seat math), null = unanswered.
                   ride_leg       TEXT,             -- 'outbound' | 'return' | 'both'
                   ride_count     INTEGER,          -- riders THIS family brings that day
                   seats_offered  INTEGER,          -- open seats if driving the outbound that day
                   seats_offered_ret INTEGER,       -- open seats if driving the return that day
                   ret_leave_at   TEXT,             -- per-DATE return pickup time override
                   out_earliest_leave TEXT,         -- per-DATE "earliest we can leave" (outbound)
                   created_at     TEXT NOT NULL,
                   PRIMARY KEY (group_event_id, owner, occ_date)
               )"""
        )
        # Migration: state_ret is new (driving there/back used to share one
        # `state` column, NOT NULL) — SQLite can't relax a NOT NULL
        # constraint via ALTER TABLE, so an existing dev db's table gets
        # recreated (per-date answers are demo data; loss is accepted, same
        # stance as the group_events self-heal above).
        oa_cols_info = conn.execute("PRAGMA table_info(occurrence_availability)").fetchall()
        oa_cols = {r["name"] for r in oa_cols_info}
        state_notnull = any(r["name"] == "state" and r["notnull"] for r in oa_cols_info)
        if "state_ret" not in oa_cols or state_notnull:
            conn.execute("DROP TABLE occurrence_availability")
            conn.execute(
                """CREATE TABLE occurrence_availability (
                       group_event_id TEXT NOT NULL,
                       owner          TEXT NOT NULL,
                       occ_date       TEXT NOT NULL,
                       state          TEXT,
                       state_ret      TEXT,
                       ride_leg       TEXT,
                       ride_count     INTEGER,
                       seats_offered  INTEGER,
                       seats_offered_ret INTEGER,
                       ret_leave_at   TEXT,
                       out_earliest_leave TEXT,
                       created_at     TEXT NOT NULL,
                       PRIMARY KEY (group_event_id, owner, occ_date)
                   )"""
            )
        else:
            for col, typ in (
                ("ride_leg", "TEXT"), ("ride_count", "INTEGER"), ("seats_offered", "INTEGER"),
                # Per-date override of the participant's return departure time —
                # this is where the weekly prompt's "Tuesday pickup is 6:00,
                # Thursday is 3:00" answers land.
                ("ret_leave_at", "TEXT"),
                # Per-date override of the participant's OUTBOUND earliest-leave
                # ("Wednesday we can't leave before 7:40").
                ("out_earliest_leave", "TEXT"),
                # Open seats offered on the RETURN leg that day (seats_offered
                # covers the outbound) — display/planning only, like it.
                ("seats_offered_ret", "INTEGER"),
            ):
                if col not in oa_cols:
                    conn.execute(f"ALTER TABLE occurrence_availability ADD COLUMN {col} {typ}")
        # A request to join a leg that needs a DRIVER's approval before it's
        # committed. The requester's would-be inputs live here (not on their
        # participation) so they stay OUT of the solved route until approved.
        # `approver_owner` is the affected driver who must say yes; when a join
        # wouldn't displace/burden any existing driver it's auto-approved and no
        # row is ever created. One pending request per (event, requester, leg).
        conn.execute(
            """CREATE TABLE IF NOT EXISTS join_requests (
                   id                 TEXT PRIMARY KEY,
                   group_event_id     TEXT NOT NULL,
                   requester_owner    TEXT NOT NULL,
                   leg                TEXT NOT NULL,   -- 'outbound' | 'return'
                   approver_owner     TEXT NOT NULL,   -- the driver whose car changes
                   out_earliest_leave TEXT,
                   ret_home_by        TEXT,
                   seats              INTEGER NOT NULL DEFAULT 1,
                   can_drive          INTEGER NOT NULL DEFAULT 0,
                   created_at         TEXT NOT NULL
               )"""
        )
        # Migration: the requester's party size travels with the request, so
        # approving it commits the same numbers the preview solved with.
        jr_cols = {r["name"] for r in conn.execute("PRAGMA table_info(join_requests)").fetchall()}
        if "party_size" not in jr_cols:
            conn.execute("ALTER TABLE join_requests ADD COLUMN party_size INTEGER NOT NULL DEFAULT 1")
        # Migration: a return-leg joiner's own pickup time travels with the
        # request (same reason party_size does — approval must commit exactly
        # what the preview solved with). NULL = the event's default lets-out.
        if "ret_leave_at" not in jr_cols:
            conn.execute("ALTER TABLE join_requests ADD COLUMN ret_leave_at TEXT")
        # A rider asking to take over DRIVING a leg from the current driver.
        # `approver_owner` is that current driver, who must accept the switch.
        # `from_now_on` = also become the persistent default driver for the leg
        # (sets prefers_drive), vs. just this one occurrence (`occ_date`).
        conn.execute(
            """CREATE TABLE IF NOT EXISTS drive_requests (
                   id                 TEXT PRIMARY KEY,
                   group_event_id     TEXT NOT NULL,
                   requester_owner    TEXT NOT NULL,
                   leg                TEXT NOT NULL,   -- 'outbound' | 'return'
                   approver_owner     TEXT NOT NULL,   -- the current driver being asked to hand over
                   from_now_on        INTEGER NOT NULL DEFAULT 0,
                   occ_date           TEXT,            -- the occurrence this is for (one-time switches)
                   created_at         TEXT NOT NULL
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


def get_usernames(uids: list[str]) -> dict[str, str | None]:
    """id -> username for many users in ONE query/connection. The hot poll
    path (GET /group-events) resolves every participant/requester name on
    every tick — doing that one `get_username` (one connection) at a time
    was several connections per person per event per 8s poll. Unknown ids
    come back as None, same as `get_username`."""
    uids = list(dict.fromkeys(uids))  # de-dupe, keep order
    out: dict[str, str | None] = {u: None for u in uids}
    if not uids:
        return out
    conn = _connect()
    try:
        placeholders = ",".join("?" for _ in uids)
        rows = conn.execute(
            f"SELECT id, username FROM users WHERE id IN ({placeholders})",  # noqa: S608 — placeholders only
            uids,
        ).fetchall()
    finally:
        conn.close()
    for r in rows:
        out[r["id"]] = r["username"]
    return out


def get_profiles(uids: list[str]) -> dict[str, dict]:
    """id -> profile dict (same shape as `get_profile`) for many users in ONE
    query/connection — the batch companion, for the same poll-path reason as
    `get_usernames`. Unknown ids are simply absent from the result."""
    uids = list(dict.fromkeys(uids))
    if not uids:
        return {}
    conn = _connect()
    try:
        placeholders = ",".join("?" for _ in uids)
        rows = conn.execute(
            f"SELECT id, {', '.join(_PROFILE_COLS)} FROM users WHERE id IN ({placeholders})",  # noqa: S608
            uids,
        ).fetchall()
    finally:
        conn.close()
    out: dict[str, dict] = {}
    for row in rows:
        p = {c: row[c] for c in _PROFILE_COLS}
        # Same NULL-means-True rule as get_profile.
        p["auto_accept_invites"] = p["auto_accept_invites"] is None or bool(p["auto_accept_invites"])
        out[row["id"]] = p
    return out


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


def _new_invite_code(conn: sqlite3.Connection, table: str, column: str = "invite_code") -> str:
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


def delete_group(group_id: str) -> bool:
    """Delete a group: its membership, its group chat (messages + read
    markers), and the group row. Events that were POSTED to the group are NOT
    deleted — they're DETACHED (group_id -> NULL) so they live on as code-only
    events and families relying on those rides don't lose them. One connection
    so a crash can't half-delete."""
    conn = _connect()
    try:
        conn.execute("UPDATE group_events SET group_id = NULL WHERE group_id = ?", (group_id,))
        conn.execute(
            "DELETE FROM chat_messages WHERE thread_kind = 'group' AND thread_key = ?", (group_id,)
        )
        conn.execute(
            "DELETE FROM chat_reads WHERE thread_kind = 'group' AND thread_key = ?", (group_id,)
        )
        conn.execute("DELETE FROM group_members WHERE group_id = ?", (group_id,))
        cur = conn.execute("DELETE FROM groups WHERE id = ?", (group_id,))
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
    "out_earliest_leave", "ret_home_by", "ret_leave_at",
    "ret_dest_lat", "ret_dest_lng", "ret_dest_label",
    "can_drive_out", "prefers_drive_out", "can_drive_ret", "prefers_drive_ret",
    "seats", "party_size", "share_ok", "join_outbound", "join_return",
}


def create_group_event(
    owner: str, group_event_id: str, group_id: str | None, title: str | None,
    dest_lat: float, dest_lng: float, dest_label: str | None, days: list[int],
    two_way: bool, out_arrive_by: str, ret_leave_at: str | None,
    creator_participant: dict, emoji: str | None = None, cluster_wait_min: int = 20,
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
                two_way, out_arrive_by, ret_leave_at, invite_code, created_at, emoji,
                cluster_wait_min)
               VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)""",
            (
                group_event_id, group_id, owner, title, dest_lat, dest_lng, dest_label,
                json.dumps(days), int(two_way), out_arrive_by, ret_leave_at, code, now, emoji,
                cluster_wait_min,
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


def update_group_event(
    group_event_id: str, title: str | None, dest_lat: float, dest_lng: float,
    dest_label: str | None, days: list[int], two_way: bool, out_arrive_by: str,
    ret_leave_at: str | None, emoji: str | None = None, cluster_wait_min: int = 20,
) -> None:
    """Overwrite the event's own plan fields (place, days, times, two-way) in
    place — same id and invite code, participants untouched. Creator-only edit,
    gated in the endpoint. Doesn't touch anyone's participation, but the caller
    should re-solve afterward since times/place changing can change who fits."""
    conn = _connect()
    try:
        conn.execute(
            """UPDATE group_events
               SET title = ?, dest_lat = ?, dest_lng = ?, dest_label = ?, days = ?,
                   two_way = ?, out_arrive_by = ?, ret_leave_at = ?, emoji = ?,
                   cluster_wait_min = ?
               WHERE id = ?""",
            (
                title, dest_lat, dest_lng, dest_label, json.dumps(days),
                int(two_way), out_arrive_by, ret_leave_at, emoji, cluster_wait_min,
                group_event_id,
            ),
        )
        conn.commit()
    finally:
        conn.close()


def list_group_events_for_owner(owner: str) -> list[sqlite3.Row]:
    """Every group event `owner` can SEE: ones they currently participate in
    ('joined' — the `joined` column comes back 1) plus ones posted to a group
    they belong to but haven't joined yet (`joined` = 0 — the client shows
    those as invitations). Someone who explicitly LEFT a group-posted event
    still sees it as an invitation again — deliberately: leaving isn't a
    permanent opt-out of the group's plans, and re-joining stays one tap.
    Joined first (newest join first), then broadcast invitations."""
    conn = _connect()
    try:
        return conn.execute(
            """SELECT ge.*, 1 AS joined FROM group_events ge
               JOIN event_participants p ON p.group_event_id = ge.id
               WHERE p.owner = ? AND p.status = 'joined'

               UNION

               SELECT ge.*, 0 AS joined FROM group_events ge
               JOIN group_members gm ON gm.group_id = ge.group_id AND gm.owner = ?
               WHERE NOT EXISTS (
                   SELECT 1 FROM event_participants p
                   WHERE p.group_event_id = ge.id AND p.owner = ? AND p.status = 'joined'
               )
               ORDER BY joined DESC, created_at DESC""",
            (owner, owner, owner),
        ).fetchall()
    finally:
        conn.close()


def delete_group_event(group_event_id: str) -> bool:
    """Remove an event and EVERYTHING hanging off it — participants,
    assignments (+ their member rows), per-date exceptions/availability,
    and pending friend invites. One connection, so a crash can't leave a
    half-deleted event."""
    conn = _connect()
    try:
        assignment_ids = [
            r["id"] for r in conn.execute(
                "SELECT id FROM assignments WHERE group_event_id = ?", (group_event_id,)
            ).fetchall()
        ]
        for aid in assignment_ids:
            conn.execute("DELETE FROM assignment_members WHERE assignment_id = ?", (aid,))
        conn.execute("DELETE FROM assignments WHERE group_event_id = ?", (group_event_id,))
        conn.execute("DELETE FROM occurrence_exceptions WHERE group_event_id = ?", (group_event_id,))
        conn.execute("DELETE FROM occurrence_availability WHERE group_event_id = ?", (group_event_id,))
        conn.execute("DELETE FROM join_requests WHERE group_event_id = ?", (group_event_id,))
        conn.execute("DELETE FROM drive_requests WHERE group_event_id = ?", (group_event_id,))
        conn.execute("DELETE FROM event_invites WHERE group_event_id = ?", (group_event_id,))
        conn.execute("DELETE FROM car_pins WHERE group_event_id = ?", (group_event_id,))
        conn.execute("DELETE FROM drive_history WHERE group_event_id = ?", (group_event_id,))
        conn.execute("DELETE FROM weekly_submissions WHERE group_event_id = ?", (group_event_id,))
        conn.execute("DELETE FROM event_participants WHERE group_event_id = ?", (group_event_id,))
        cur = conn.execute("DELETE FROM group_events WHERE id = ?", (group_event_id,))
        conn.commit()
        return cur.rowcount > 0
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


# --- Join requests (driver-approved joins) ------------------------------

def create_join_request(
    group_event_id: str, requester_owner: str, leg: str, approver_owner: str,
    out_earliest_leave: str | None, ret_home_by: str | None, seats: int, can_drive: bool,
    party_size: int = 1, ret_leave_at: str | None = None,
) -> str:
    """Record a pending join request (one per event+requester+leg — a repeat
    replaces the old one). Returns the request id."""
    conn = _connect()
    try:
        conn.execute(
            "DELETE FROM join_requests WHERE group_event_id = ? AND requester_owner = ? AND leg = ?",
            (group_event_id, requester_owner, leg),
        )
        rid = uuid4().hex
        conn.execute(
            """INSERT INTO join_requests
               (id, group_event_id, requester_owner, leg, approver_owner,
                out_earliest_leave, ret_home_by, seats, can_drive, created_at, party_size,
                ret_leave_at)
               VALUES (?,?,?,?,?,?,?,?,?,?,?,?)""",
            (rid, group_event_id, requester_owner, leg, approver_owner,
             out_earliest_leave, ret_home_by, seats, int(can_drive),
             datetime.now().isoformat(), party_size, ret_leave_at),
        )
        conn.commit()
        return rid
    finally:
        conn.close()


def list_join_requests(group_event_id: str) -> list[sqlite3.Row]:
    conn = _connect()
    try:
        return conn.execute(
            "SELECT * FROM join_requests WHERE group_event_id = ? ORDER BY created_at",
            (group_event_id,),
        ).fetchall()
    finally:
        conn.close()


def get_join_request(request_id: str) -> sqlite3.Row | None:
    conn = _connect()
    try:
        return conn.execute("SELECT * FROM join_requests WHERE id = ?", (request_id,)).fetchone()
    finally:
        conn.close()


def delete_join_request(request_id: str) -> None:
    conn = _connect()
    try:
        conn.execute("DELETE FROM join_requests WHERE id = ?", (request_id,))
        conn.commit()
    finally:
        conn.close()


def create_drive_request(
    group_event_id: str, requester_owner: str, leg: str, approver_owner: str,
    from_now_on: bool, occ_date: str | None,
) -> str:
    """Record a rider's request to take over driving a leg (one per event+
    requester+leg — a repeat replaces the old one). Returns the request id."""
    conn = _connect()
    try:
        conn.execute(
            "DELETE FROM drive_requests WHERE group_event_id = ? AND requester_owner = ? AND leg = ?",
            (group_event_id, requester_owner, leg),
        )
        rid = uuid4().hex
        conn.execute(
            """INSERT INTO drive_requests
               (id, group_event_id, requester_owner, leg, approver_owner, from_now_on, occ_date, created_at)
               VALUES (?,?,?,?,?,?,?,?)""",
            (rid, group_event_id, requester_owner, leg, approver_owner,
             int(from_now_on), occ_date, datetime.now().isoformat()),
        )
        conn.commit()
        return rid
    finally:
        conn.close()


def list_drive_requests(group_event_id: str) -> list[sqlite3.Row]:
    conn = _connect()
    try:
        return conn.execute(
            "SELECT * FROM drive_requests WHERE group_event_id = ? ORDER BY created_at",
            (group_event_id,),
        ).fetchall()
    finally:
        conn.close()


def get_drive_request(request_id: str) -> sqlite3.Row | None:
    conn = _connect()
    try:
        return conn.execute("SELECT * FROM drive_requests WHERE id = ?", (request_id,)).fetchone()
    finally:
        conn.close()


def delete_drive_request(request_id: str) -> None:
    conn = _connect()
    try:
        conn.execute("DELETE FROM drive_requests WHERE id = ?", (request_id,))
        conn.commit()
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
    Each item in `cars` is {"driver_owner": str, "depart_at": str|None,
    "members": [{"owner": str, "seat_role": "driver"|"rider",
    "pickup_order": int|None}]} — `depart_at` (optional) is this CAR's own
    planned departure, which return-leg clusters each set independently.
    Returns the new generation number."""
    conn = _connect()
    try:
        # BEGIN IMMEDIATE grabs the write lock before the read below, so the
        # read-MAX-then-insert-next-generation sequence is atomic across
        # concurrent solves (e.g. a participant toggle and the periodic
        # auto-solve landing close together). Without this, two overlapping
        # calls could both read the same MAX and both insert their own,
        # DIFFERENT car sets under the SAME generation number — the client
        # would then see both solves' cars merged into one "generation,"
        # which reads as mutually contradictory assignments (e.g. two
        # different people each shown driving the other).
        conn.execute("BEGIN IMMEDIATE")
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
                   (id, group_event_id, leg, occ_date, generation, driver_owner, created_at, depart_at)
                   VALUES (?,?,?,?,?,?,?,?)""",
                (assignment_id, group_event_id, leg, occ_date, generation, car["driver_owner"], now,
                 car.get("depart_at")),
            )
            for m in car["members"]:
                conn.execute(
                    """INSERT INTO assignment_members (assignment_id, owner, seat_role, pickup_order)
                       VALUES (?,?,?,?)""",
                    (assignment_id, m["owner"], m["seat_role"], m.get("pickup_order")),
                )
        conn.commit()
        return generation
    except BaseException:
        conn.rollback()
        raise
    finally:
        conn.close()


def clear_assignments(group_event_id: str, leg: str, occ_date: str | None) -> None:
    """Delete EVERY generation's rows for (event, leg, date). Used when a
    re-solve finds no cars at all: an empty generation writes zero rows, so
    `latest_generation` would keep answering with the previous, now-wrong
    plan (e.g. a ghost route still shown after its only driver backed out).
    The honest representation of "no plan" is no rows."""
    conn = _connect()
    try:
        conn.execute("BEGIN IMMEDIATE")
        rows = conn.execute(
            "SELECT id FROM assignments WHERE group_event_id = ? AND leg = ? AND occ_date IS ?",
            (group_event_id, leg, occ_date),
        ).fetchall()
        for r in rows:
            conn.execute("DELETE FROM assignment_members WHERE assignment_id = ?", (r["id"],))
        conn.execute(
            "DELETE FROM assignments WHERE group_event_id = ? AND leg = ? AND occ_date IS ?",
            (group_event_id, leg, occ_date),
        )
        conn.commit()
    except BaseException:
        conn.rollback()
        raise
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


def occurrence_generation_dates(group_event_id: str) -> list[str]:
    """Every DATE-specific occurrence that has its own persisted assignment
    generation (occ_date not null). `_auto_solve` re-solves these on any
    membership change so a dated plan can't go stale (e.g. show the old riders
    after someone joins) — the series default alone isn't enough once a date has
    been given its own generation by a propose/skip/switch."""
    conn = _connect()
    try:
        rows = conn.execute(
            """SELECT DISTINCT occ_date FROM assignments
               WHERE group_event_id = ? AND occ_date IS NOT NULL""",
            (group_event_id,),
        ).fetchall()
        return [r["occ_date"] for r in rows]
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
def set_occurrence_availability(
    group_event_id: str, owner: str, occ_date: str, leg: str, state: str,
    ride_leg: str | None = None, ride_count: int | None = None, seats_offered: int | None = None,
    ret_leave_at: str | None = None, out_earliest_leave: str | None = None,
    seats_offered_ret: int | None = None,
) -> None:
    """Record (or change) one family's drive availability for one date, for
    ONE leg ('outbound' or 'return') — "can you drive there?" and "can you
    drive back?" are answered independently, so answering one never touches
    the other's column. `ride_leg`/`ride_count`/`seats_offered` are the day
    sheet's separate "I am riding" question — display/planning only for now,
    not yet fed into the solver's seat math. `ret_leave_at` and
    `out_earliest_leave` are per-date TIME overrides the solver does read."""
    col = "state" if leg == "outbound" else "state_ret"
    conn = _connect()
    try:
        conn.execute(
            f"""INSERT INTO occurrence_availability
               (group_event_id, owner, occ_date, {col}, ride_leg, ride_count, seats_offered,
                seats_offered_ret, ret_leave_at, out_earliest_leave, created_at)
               VALUES (?,?,?,?,?,?,?,?,?,?,?)
               ON CONFLICT (group_event_id, owner, occ_date) DO UPDATE SET
                   {col} = excluded.{col}, ride_leg = excluded.ride_leg,
                   ride_count = excluded.ride_count, seats_offered = excluded.seats_offered,
                   seats_offered_ret = excluded.seats_offered_ret,
                   ret_leave_at = excluded.ret_leave_at,
                   out_earliest_leave = excluded.out_earliest_leave,
                   created_at = excluded.created_at""",
            (group_event_id, owner, occ_date, state, ride_leg, ride_count, seats_offered,
             seats_offered_ret, ret_leave_at, out_earliest_leave, datetime.now().isoformat()),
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


def list_exceptions(group_event_id: str) -> list[sqlite3.Row]:
    """ALL per-date drop-outs for this event — used by the auto-solver to
    know which specific dates need their own re-solve."""
    conn = _connect()
    try:
        return conn.execute(
            "SELECT * FROM occurrence_exceptions WHERE group_event_id = ? ORDER BY occ_date, owner",
            (group_event_id,),
        ).fetchall()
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


# --- Drive history (the fairness ledger) -------------------------------------
# One row per leg actually DRIVEN, written when a past occurrence freezes.
# The solver reads recent counts to prefer drivers who haven't pulled their
# weight lately — see group_matcher's fairness ordering (phase: multi-car).

def record_drive(
    group_event_id: str, leg: str, occ_date: str, owner: str, people_carried: int = 0,
) -> None:
    """Record that `owner` drove this (event, leg, date) — idempotent, so the
    freeze path can call it every pass without double-counting."""
    conn = _connect()
    try:
        conn.execute(
            """INSERT OR IGNORE INTO drive_history
               (group_event_id, leg, occ_date, owner, people_carried, recorded_at)
               VALUES (?,?,?,?,?,?)""",
            (group_event_id, leg, occ_date, owner, people_carried, datetime.now().isoformat()),
        )
        conn.commit()
    finally:
        conn.close()


def drive_counts(owners: list[str], since_date: str, group_event_id: str | None = None) -> dict[str, int]:
    """How many legs each of `owners` has driven since `since_date` (ISO date,
    inclusive) — ACROSS ALL EVENTS by default, because fairness is about a
    family's total load, not just this one event's. Pass `group_event_id` to
    scope to one event. Owners with no rows come back as 0."""
    counts = {o: 0 for o in owners}
    if not owners:
        return counts
    placeholders = ",".join("?" for _ in owners)
    query = (
        f"SELECT owner, COUNT(*) AS n FROM drive_history "
        f"WHERE owner IN ({placeholders}) AND occ_date >= ?"  # noqa: S608 — placeholders only
    )
    params: list = [*owners, since_date]
    if group_event_id is not None:
        query += " AND group_event_id = ?"
        params.append(group_event_id)
    query += " GROUP BY owner"
    conn = _connect()
    try:
        for r in conn.execute(query, params).fetchall():
            counts[r["owner"]] = r["n"]
    finally:
        conn.close()
    return counts


# --- Car pins (manual "put me in this car") -----------------------------------

def set_car_pin(
    group_event_id: str, owner: str, leg: str, occ_date: str | None, target_driver_owner: str,
) -> None:
    """Pin `owner` to `target_driver_owner`'s car for a leg (series-wide when
    occ_date is None). A repeat replaces the old pin for the same scope."""
    conn = _connect()
    try:
        conn.execute(
            """DELETE FROM car_pins
               WHERE group_event_id = ? AND owner = ? AND leg = ? AND occ_date IS ?""",
            (group_event_id, owner, leg, occ_date),
        )
        conn.execute(
            """INSERT INTO car_pins
               (group_event_id, owner, leg, occ_date, target_driver_owner, created_at)
               VALUES (?,?,?,?,?,?)""",
            (group_event_id, owner, leg, occ_date, target_driver_owner, datetime.now().isoformat()),
        )
        conn.commit()
    finally:
        conn.close()


def clear_car_pin(group_event_id: str, owner: str, leg: str, occ_date: str | None) -> bool:
    """Back to auto-assignment for that scope. False if nothing was pinned."""
    conn = _connect()
    try:
        cur = conn.execute(
            """DELETE FROM car_pins
               WHERE group_event_id = ? AND owner = ? AND leg = ? AND occ_date IS ?""",
            (group_event_id, owner, leg, occ_date),
        )
        conn.commit()
        return cur.rowcount > 0
    finally:
        conn.close()


def list_car_pins(group_event_id: str) -> list[sqlite3.Row]:
    """Every pin on this event — shipped with the event payload."""
    conn = _connect()
    try:
        return conn.execute(
            "SELECT * FROM car_pins WHERE group_event_id = ? ORDER BY created_at",
            (group_event_id,),
        ).fetchall()
    finally:
        conn.close()


def pins_for_leg(group_event_id: str, leg: str, occ_date: str | None) -> dict[str, str]:
    """owner -> target driver for one leg solve. A DATED pin overrides a
    series pin for that date; solving the series default sees only series
    pins."""
    conn = _connect()
    try:
        rows = conn.execute(
            """SELECT * FROM car_pins
               WHERE group_event_id = ? AND leg = ? AND (occ_date IS NULL OR occ_date IS ?)""",
            (group_event_id, leg, occ_date),
        ).fetchall()
    finally:
        conn.close()
    pins: dict[str, str] = {}
    for r in rows:  # series pins first, dated pins overwrite
        if r["occ_date"] is None:
            pins[r["owner"]] = r["target_driver_owner"]
    for r in rows:
        if r["occ_date"] is not None:
            pins[r["owner"]] = r["target_driver_owner"]
    return pins


# --- Weekly schedule submissions -----------------------------------------------

def mark_weekly_submission(owner: str, group_event_id: str, week_start: str) -> None:
    """Record that `owner` answered the weekly prompt for this event+week
    (re-submitting just refreshes the timestamp — plans change)."""
    conn = _connect()
    try:
        conn.execute(
            """INSERT INTO weekly_submissions (owner, group_event_id, week_start, submitted_at)
               VALUES (?,?,?,?)
               ON CONFLICT (owner, group_event_id, week_start) DO UPDATE SET
                   submitted_at = excluded.submitted_at""",
            (owner, group_event_id, week_start, datetime.now().isoformat()),
        )
        conn.commit()
    finally:
        conn.close()


def get_weekly_submission(owner: str, group_event_id: str, week_start: str) -> sqlite3.Row | None:
    conn = _connect()
    try:
        return conn.execute(
            """SELECT * FROM weekly_submissions
               WHERE owner = ? AND group_event_id = ? AND week_start = ?""",
            (owner, group_event_id, week_start),
        ).fetchone()
    finally:
        conn.close()


def list_weekly_submissions(owner: str, week_start: str) -> list[sqlite3.Row]:
    """Every event `owner` has already answered the prompt for this week —
    the client prompts for the joined events NOT in this list."""
    conn = _connect()
    try:
        return conn.execute(
            "SELECT * FROM weekly_submissions WHERE owner = ? AND week_start = ?",
            (owner, week_start),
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
