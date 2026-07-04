"""
Automated checks for the HTTP layer (app/main.py).

Uses FastAPI's TestClient, which exercises the real app in-process — no running
server, no network. We assert the same matching outcome as the engine tests,
but going through JSON serialization both ways, plus the validation behavior the
mobile app will rely on.

    python -m pytest tests/test_api.py
"""

from __future__ import annotations

import os
import tempfile
from datetime import datetime, timedelta

# Keep these tests fully offline: disable the OSRM road-geometry enrichment
# before app.main is imported (it reads this env var at module load).
os.environ["ROUTE_GEOMETRY"] = "none"
# Point persistence at a throwaway DB file (fresh each run).
_db = os.path.join(tempfile.gettempdir(), "carpool_test.db")
if os.path.exists(_db):
    os.remove(_db)
os.environ["CARPOOL_DB"] = _db

from fastapi.testclient import TestClient  # noqa: E402

from app.main import app  # noqa: E402

client = TestClient(app)


def test_health():
    r = client.get("/health")
    assert r.status_code == 200
    assert r.json() == {"status": "ok"}


def _me(role: str, lat: float, lng: float, dest, seats: int = 1):
    """A trip posted by 'me' for the /find-match tests.

    Dated relative to "now" (always tomorrow) rather than a fixed calendar
    date — a hardcoded past date used to be harmless since nothing checked
    absolute time, but `db.expire_stale_pending_requests()` now auto-cleans
    one-time-event pending requests once their window has passed, so a
    fixed date would eventually (now already) read as "this ride is over"
    and break every test that expects a pending request to still exist.
    """
    d = (datetime.now() + timedelta(days=1)).strftime("%Y-%m-%d")
    return {
        "id": "me", "family": "You", "role": role,
        "origin": {"lat": lat, "lng": lng, "label": "Home"},
        "destination": dest,
        "pickup": {"earliest": f"{d}T07:30:00", "latest": f"{d}T07:50:00"},
        "arrival": {"earliest": f"{d}T08:00:00", "latest": f"{d}T08:20:00"},
        "seats": seats,
    }


# Real destinations, used throughout as stable, geocodable places.
SCHOOL = {"lat": 37.76352, "lng": -122.42941, "label": "Everett Middle School"}
PARK = {"lat": 37.75972, "lng": -122.42713, "label": "Mission Dolores Park"}


def test_signup_login_and_duplicate_username():
    name = f"alice-{os.getpid()}"
    s = client.post("/signup", json={"username": name, "password": "secret"})
    assert s.status_code == 200
    token = s.json()["token"]
    assert token and s.json()["username"] == name

    # Same username again -> 409.
    assert client.post("/signup", json={"username": name, "password": "secret"}).status_code == 409

    # Login with the right password returns the SAME id.
    good = client.post("/login", json={"username": name, "password": "secret"})
    assert good.status_code == 200
    assert good.json()["token"] == token

    # Wrong password -> 401; unknown user -> 401.
    assert client.post("/login", json={"username": name, "password": "nope"}).status_code == 401
    assert client.post("/login", json={"username": "ghost", "password": "x"}).status_code == 401


def test_delete_account_removes_user_and_events():
    name = f"delme-{os.getpid()}"
    s = client.post("/signup", json={"username": name, "password": "secret"}).json()
    token = s["token"]
    ev = client.post("/events", json={
        "owner": token, "days": [], "trip": _me("rider", 37.766, -122.426, SCHOOL),
    }).json()
    assert client.get("/events", params={"owner": token}).json()["events"] != []

    assert client.delete("/account", params={"owner": token}).json()["deleted"] is True

    # The account is gone — events are gone too, and login no longer works.
    assert client.get("/events", params={"owner": token}).json()["events"] == []
    assert client.post("/login", json={"username": name, "password": "secret"}).status_code == 401

    # Deleting again (already gone) -> 404.
    assert client.delete("/account", params={"owner": token}).status_code == 404


def test_friend_invite_and_redeem_creates_bidirectional_friendship():
    a = client.post("/signup", json={"username": f"friend-a-{os.getpid()}", "password": "secret"}).json()
    b = client.post("/signup", json={"username": f"friend-b-{os.getpid()}", "password": "secret"}).json()

    code = client.post("/friends/invite", params={"owner": a["token"]}).json()["code"]
    assert len(code) == 6

    redeemed = client.post("/friends/redeem", json={"owner": b["token"], "code": code}).json()
    assert redeemed["owner"] == a["token"]
    assert redeemed["username"] == a["username"]

    # Bidirectional: each side sees the other in their own friends list.
    a_friends = client.get("/friends", params={"owner": a["token"]}).json()["friends"]
    assert any(f["owner"] == b["token"] for f in a_friends)
    b_friends = client.get("/friends", params={"owner": b["token"]}).json()["friends"]
    assert any(f["owner"] == a["token"] for f in b_friends)

    # A code is single-use — redeeming it again fails.
    c = client.post("/signup", json={"username": f"friend-c-{os.getpid()}", "password": "secret"}).json()
    assert client.post("/friends/redeem", json={"owner": c["token"], "code": code}).status_code == 404


def test_friend_invite_rejects_own_code_and_unknown_code():
    a = client.post("/signup", json={"username": f"friend-own-{os.getpid()}", "password": "secret"}).json()
    code = client.post("/friends/invite", params={"owner": a["token"]}).json()["code"]
    assert client.post("/friends/redeem", json={"owner": a["token"], "code": code}).status_code == 404
    assert client.post("/friends/redeem", json={"owner": a["token"], "code": "ZZZZZZ"}).status_code == 404


def test_unfriend_removes_the_relationship_for_both_sides():
    a = client.post("/signup", json={"username": f"unfriend-a-{os.getpid()}", "password": "secret"}).json()
    b = client.post("/signup", json={"username": f"unfriend-b-{os.getpid()}", "password": "secret"}).json()
    code = client.post("/friends/invite", params={"owner": a["token"]}).json()["code"]
    client.post("/friends/redeem", json={"owner": b["token"], "code": code})

    assert client.delete(f"/friends/{b['token']}", params={"owner": a["token"]}).json()["removed"] is True
    assert client.get("/friends", params={"owner": a["token"]}).json()["friends"] == []
    assert client.get("/friends", params={"owner": b["token"]}).json()["friends"] == []
    # Already gone -> False, not an error.
    assert client.delete(f"/friends/{b['token']}", params={"owner": a["token"]}).json()["removed"] is False


def test_create_group_and_join_via_code():
    owner = client.post("/signup", json={"username": f"group-o-{os.getpid()}", "password": "secret"}).json()
    group = client.post("/groups", json={"owner": owner["token"], "name": "Soccer carpool"}).json()
    assert group["name"] == "Soccer carpool"
    assert len(group["invite_code"]) == 6
    # Creator is auto-added as the owner-role member.
    assert len(group["members"]) == 1
    assert group["members"][0]["owner"] == owner["token"]
    assert group["members"][0]["role"] == "owner"

    member = client.post("/signup", json={"username": f"group-m-{os.getpid()}", "password": "secret"}).json()
    joined = client.post("/groups/redeem", json={"owner": member["token"], "code": group["invite_code"]}).json()
    assert joined["id"] == group["id"]
    usernames = {m["owner"]: m["role"] for m in joined["members"]}
    assert usernames[member["token"]] == "member"

    # Both members see the group in their own list.
    assert any(g["id"] == group["id"] for g in client.get("/groups", params={"owner": owner["token"]}).json()["groups"])
    assert any(g["id"] == group["id"] for g in client.get("/groups", params={"owner": member["token"]}).json()["groups"])

    # A group's code is REUSABLE — a second person can join with the same code.
    member2 = client.post("/signup", json={"username": f"group-m2-{os.getpid()}", "password": "secret"}).json()
    joined2 = client.post("/groups/redeem", json={"owner": member2["token"], "code": group["invite_code"]}).json()
    assert len(joined2["members"]) == 3

    # Unknown code -> 404.
    assert client.post("/groups/redeem", json={"owner": member2["token"], "code": "ZZZZZZ"}).status_code == 404


def test_non_member_cannot_view_group_detail():
    owner = client.post("/signup", json={"username": f"group-priv-o-{os.getpid()}", "password": "secret"}).json()
    group = client.post("/groups", json={"owner": owner["token"], "name": "Private group"}).json()
    stranger = client.post("/signup", json={"username": f"group-priv-s-{os.getpid()}", "password": "secret"}).json()
    assert client.get(f"/groups/{group['id']}", params={"owner": stranger["token"]}).status_code == 404
    assert client.get(f"/groups/{group['id']}", params={"owner": owner["token"]}).status_code == 200


def test_leaving_a_group_removes_membership_but_owner_can_remove_others():
    owner = client.post("/signup", json={"username": f"group-leave-o-{os.getpid()}", "password": "secret"}).json()
    group = client.post("/groups", json={"owner": owner["token"], "name": "Leave test"}).json()
    member = client.post("/signup", json={"username": f"group-leave-m-{os.getpid()}", "password": "secret"}).json()
    client.post("/groups/redeem", json={"owner": member["token"], "code": group["invite_code"]})

    # A member can leave themselves.
    resp = client.delete(f"/groups/{group['id']}/members/{member['token']}", params={"owner": member["token"]})
    assert resp.json()["removed"] is True
    assert client.get(f"/groups/{group['id']}", params={"owner": owner["token"]}).json()["members"] == [
        {"owner": owner["token"], "username": owner["username"], "role": "owner"}
    ]

    # A random non-owner cannot remove someone else.
    client.post("/groups/redeem", json={"owner": member["token"], "code": group["invite_code"]})
    other = client.post("/signup", json={"username": f"group-leave-x-{os.getpid()}", "password": "secret"}).json()
    client.post("/groups/redeem", json={"owner": other["token"], "code": group["invite_code"]})
    assert client.delete(
        f"/groups/{group['id']}/members/{member['token']}", params={"owner": other["token"]}
    ).status_code == 403

    # But the group's owner CAN remove another member.
    assert client.delete(
        f"/groups/{group['id']}/members/{member['token']}", params={"owner": owner["token"]}
    ).json()["removed"] is True


def _participant(lat, lng, out=True, ret=False, two_way=False, can_drive=False, seats=1, prefers=False):
    """A ParticipantIn body for the group-event tests. `out`/`ret` control
    join_outbound/join_return; only include the windows a joined leg needs."""
    d = (datetime.now() + timedelta(days=1)).strftime("%Y-%m-%d")
    body = {
        "origin": {"lat": lat, "lng": lng, "label": "Home"},
        "can_drive": can_drive, "prefers_to_drive": prefers, "seats": seats,
        "join_outbound": out, "join_return": ret,
    }
    if out:
        body["out_pickup_earliest"] = f"{d}T07:30:00"
        body["out_pickup_latest"] = f"{d}T07:50:00"
    if ret:
        body["ret_arrival_earliest"] = f"{d}T15:30:00"
        body["ret_arrival_latest"] = f"{d}T16:00:00"
    return body


def _group_event_body(owner_token, two_way=False, participant=None):
    d = (datetime.now() + timedelta(days=1)).strftime("%Y-%m-%d")
    body = {
        "owner": owner_token, "destination": PARK, "days": [], "two_way": two_way,
        "out_arrival_earliest": f"{d}T08:00:00", "out_arrival_latest": f"{d}T08:20:00",
        "participant": participant or _participant(37.7560, -122.4290),
    }
    if two_way:
        body["ret_pickup_earliest"] = f"{d}T15:00:00"
        body["ret_pickup_latest"] = f"{d}T15:20:00"
    return body


def test_create_group_event_adds_creator_as_participant():
    owner = client.post("/signup", json={"username": f"ge-o-{os.getpid()}", "password": "secret"}).json()
    ge = client.post("/group-events", json=_group_event_body(owner["token"])).json()
    assert ge["destination"]["label"] == PARK["label"]
    assert len(ge["participants"]) == 1
    assert ge["participants"][0]["owner"] == owner["token"]
    assert ge["participants"][0]["can_drive"] is False
    assert len(ge["invite_code"]) == 6

    listed = client.get("/group-events", params={"owner": owner["token"]}).json()["group_events"]
    assert any(g["id"] == ge["id"] for g in listed)


def test_join_group_event_via_code():
    owner = client.post("/signup", json={"username": f"ge-code-o-{os.getpid()}", "password": "secret"}).json()
    ge = client.post("/group-events", json=_group_event_body(owner["token"])).json()

    rider = client.post("/signup", json={"username": f"ge-code-r-{os.getpid()}", "password": "secret"}).json()
    joined = client.post("/group-events/redeem", json={
        "owner": rider["token"], "code": ge["invite_code"],
        "participant": _participant(37.7570, -122.4275, can_drive=True, seats=3),
    }).json()
    assert len(joined["participants"]) == 2
    riders_by_owner = {p["owner"]: p for p in joined["participants"]}
    assert riders_by_owner[rider["token"]]["can_drive"] is True

    assert client.post("/group-events/redeem", json={
        "owner": rider["token"], "code": "ZZZZZZ", "participant": _participant(37.75, -122.42),
    }).status_code == 404


def test_join_group_event_via_group_membership_requires_membership():
    owner = client.post("/signup", json={"username": f"ge-grp-o-{os.getpid()}", "password": "secret"}).json()
    group = client.post("/groups", json={"owner": owner["token"], "name": "GE group"}).json()
    ge = client.post("/group-events", json={**_group_event_body(owner["token"]), "group_id": group["id"]}).json()

    outsider = client.post("/signup", json={"username": f"ge-grp-x-{os.getpid()}", "password": "secret"}).json()
    assert client.post(f"/group-events/{ge['id']}/join", json={
        "owner": outsider["token"], "participant": _participant(37.75, -122.42),
    }).status_code == 403

    member = client.post("/signup", json={"username": f"ge-grp-m-{os.getpid()}", "password": "secret"}).json()
    client.post("/groups/redeem", json={"owner": member["token"], "code": group["invite_code"]})
    joined = client.post(f"/group-events/{ge['id']}/join", json={
        "owner": member["token"], "participant": _participant(37.7570, -122.4275),
    }).json()
    assert len(joined["participants"]) == 2


def test_per_leg_opt_in_validation():
    owner = client.post("/signup", json={"username": f"ge-leg-o-{os.getpid()}", "password": "secret"}).json()
    # Two-way event requires a return pickup window at creation time.
    d = (datetime.now() + timedelta(days=1)).strftime("%Y-%m-%d")
    bad = {
        "owner": owner["token"], "destination": PARK, "days": [], "two_way": True,
        "out_arrival_earliest": f"{d}T08:00:00", "out_arrival_latest": f"{d}T08:20:00",
        "participant": _participant(37.7560, -122.4290),
    }
    assert client.post("/group-events", json=bad).status_code == 422

    ge = client.post("/group-events", json=_group_event_body(owner["token"], two_way=True)).json()
    assert ge["ret_pickup_earliest"] is not None

    # Joining the return leg on a one-way event is rejected.
    oneway = client.post("/group-events", json=_group_event_body(owner["token"])).json()
    rider = client.post("/signup", json={"username": f"ge-leg-r-{os.getpid()}", "password": "secret"}).json()
    assert client.post("/group-events/redeem", json={
        "owner": rider["token"], "code": oneway["invite_code"],
        "participant": _participant(37.7570, -122.4275, out=False, ret=True),
    }).status_code == 422

    # Joining a leg without giving its window is rejected.
    assert client.post("/group-events/redeem", json={
        "owner": rider["token"], "code": oneway["invite_code"],
        "participant": {"origin": {"lat": 37.75, "lng": -122.42}, "join_outbound": True, "join_return": False},
    }).status_code == 422

    # Only-the-return-leg join on the two-way event ("rides to school, not
    # back" in reverse — this rider only wants the ride HOME) works fine.
    only_return = client.post("/group-events/redeem", json={
        "owner": rider["token"], "code": ge["invite_code"],
        "participant": _participant(37.7570, -122.4275, out=False, ret=True, two_way=True),
    }).json()
    joined = next(p for p in only_return["participants"] if p["owner"] == rider["token"])
    assert joined["join_outbound"] is False and joined["join_return"] is True


def test_leaving_a_group_event_hides_it_from_the_list_but_can_rejoin():
    owner = client.post("/signup", json={"username": f"ge-leave-o-{os.getpid()}", "password": "secret"}).json()
    ge = client.post("/group-events", json=_group_event_body(owner["token"])).json()
    rider = client.post("/signup", json={"username": f"ge-leave-r-{os.getpid()}", "password": "secret"}).json()
    client.post("/group-events/redeem", json={
        "owner": rider["token"], "code": ge["invite_code"], "participant": _participant(37.7570, -122.4275),
    })

    assert client.post(f"/group-events/{ge['id']}/leave", json={"owner": rider["token"]}).json()["left"] is True
    assert not any(
        g["id"] == ge["id"] for g in client.get("/group-events", params={"owner": rider["token"]}).json()["group_events"]
    )
    # Detail access is also gated on active participation.
    assert client.get(f"/group-events/{ge['id']}", params={"owner": rider["token"]}).status_code == 404

    # Rejoining reactivates the SAME participant row (not a duplicate).
    rejoined = client.post("/group-events/redeem", json={
        "owner": rider["token"], "code": ge["invite_code"], "participant": _participant(37.7570, -122.4275, can_drive=True),
    }).json()
    rider_rows = [p for p in rejoined["participants"] if p["owner"] == rider["token"]]
    assert len(rider_rows) == 1
    assert rider_rows[0]["can_drive"] is True


def test_patch_participation_after_leaving_does_not_silently_rejoin():
    """PATCH .../participation is for editing an ACTIVE join — it must not
    become a side-door back into an event someone explicitly left. Rejoining
    requires the explicit /join or /redeem call, same as joining fresh."""
    owner = client.post("/signup", json={"username": f"ge-nosneak-o-{os.getpid()}", "password": "secret"}).json()
    ge = client.post("/group-events", json=_group_event_body(owner["token"])).json()
    rider = client.post("/signup", json={"username": f"ge-nosneak-r-{os.getpid()}", "password": "secret"}).json()
    client.post("/group-events/redeem", json={
        "owner": rider["token"], "code": ge["invite_code"], "participant": _participant(37.7570, -122.4275),
    })
    client.post(f"/group-events/{ge['id']}/leave", json={"owner": rider["token"]})

    assert client.patch(f"/group-events/{ge['id']}/participation", json={
        "owner": rider["token"], "participant": _participant(37.7570, -122.4275, can_drive=True),
    }).status_code == 404


def test_update_participation_changes_own_join_but_requires_having_joined():
    owner = client.post("/signup", json={"username": f"ge-upd-o-{os.getpid()}", "password": "secret"}).json()
    ge = client.post("/group-events", json=_group_event_body(owner["token"])).json()
    stranger = client.post("/signup", json={"username": f"ge-upd-s-{os.getpid()}", "password": "secret"}).json()
    assert client.patch(f"/group-events/{ge['id']}/participation", json={
        "owner": stranger["token"], "participant": _participant(37.75, -122.42),
    }).status_code == 404

    updated = client.patch(f"/group-events/{ge['id']}/participation", json={
        "owner": owner["token"], "participant": _participant(37.7560, -122.4290, can_drive=True, seats=4),
    }).json()
    mine = next(p for p in updated["participants"] if p["owner"] == owner["token"])
    assert mine["can_drive"] is True and mine["seats"] == 4


def test_proposal_assigns_a_driver_and_riders_role_is_output():
    """Nobody declared a role at join time — the proposal decides it."""
    owner = client.post("/signup", json={"username": f"prop-o-{os.getpid()}", "password": "secret"}).json()
    ge = client.post("/group-events", json=_group_event_body(
        owner["token"], participant=_participant(37.7560, -122.4290, can_drive=False),
    )).json()
    driver = client.post("/signup", json={"username": f"prop-d-{os.getpid()}", "password": "secret"}).json()
    client.post("/group-events/redeem", json={
        "owner": driver["token"], "code": ge["invite_code"],
        "participant": _participant(37.7562, -122.4291, can_drive=True, seats=3),
    })

    resp = client.post(f"/group-events/{ge['id']}/propose", json={"owner": owner["token"]}).json()
    assert resp["return_leg"] is None
    outbound = resp["outbound"]
    assert len(outbound["cars"]) == 1
    car = outbound["cars"][0]
    assert car["driver_owner"] == driver["token"]
    owner_member = next(m for m in car["members"] if m["owner"] == owner["token"])
    assert owner_member["seat_role"] == "rider"
    driver_member = next(m for m in car["members"] if m["owner"] == driver["token"])
    assert driver_member["seat_role"] == "driver"
    assert outbound["unmatched_owners"] == []
    assert car["carpool"] is not None


def test_outbound_and_return_can_have_different_drivers():
    """Each leg is solved independently — a different person can drive each
    way. A joins both legs (no preference); B joins ONLY the return leg and
    prefers to drive it, so the return car has a different driver than
    outbound (where B never even participates)."""
    a = client.post("/signup", json={"username": f"legs-a-{os.getpid()}", "password": "secret"}).json()
    ge = client.post("/group-events", json=_group_event_body(
        a["token"], two_way=True,
        participant=_participant(37.7560, -122.4290, out=True, ret=True, two_way=True, can_drive=True, seats=3),
    )).json()
    b = client.post("/signup", json={"username": f"legs-b-{os.getpid()}", "password": "secret"}).json()
    client.post("/group-events/redeem", json={
        "owner": b["token"], "code": ge["invite_code"],
        "participant": _participant(37.7562, -122.4291, out=False, ret=True, can_drive=True, prefers=True, seats=3),
    })

    resp = client.post(f"/group-events/{ge['id']}/propose", json={"owner": a["token"]}).json()
    outbound_drivers = {c["driver_owner"] for c in resp["outbound"]["cars"]}
    return_drivers = {c["driver_owner"] for c in resp["return_leg"]["cars"]}
    assert outbound_drivers == {a["token"]}     # b never joined outbound
    assert return_drivers == {b["token"]}       # b prefers to drive, and does
    return_car = resp["return_leg"]["cars"][0]
    a_member = next(m for m in return_car["members"] if m["owner"] == a["token"])
    assert a_member["seat_role"] == "rider"     # a rides home instead of driving


def test_participant_only_joining_outbound_is_absent_from_return_proposal():
    """"Rides to school, not back" — someone who only joined the outbound leg
    never appears in the return leg's proposal at all, matched or unmatched."""
    a = client.post("/signup", json={"username": f"oneway-a-{os.getpid()}", "password": "secret"}).json()
    ge = client.post("/group-events", json=_group_event_body(
        a["token"], two_way=True,
        participant=_participant(37.7560, -122.4290, out=True, ret=True, two_way=True, can_drive=True, seats=3),
    )).json()
    c = client.post("/signup", json={"username": f"oneway-c-{os.getpid()}", "password": "secret"}).json()
    client.post("/group-events/redeem", json={
        "owner": c["token"], "code": ge["invite_code"],
        "participant": _participant(37.7562, -122.4291, out=True, ret=False, can_drive=False),
    })

    resp = client.post(f"/group-events/{ge['id']}/propose", json={"owner": a["token"]}).json()
    outbound_owners = {m["owner"] for car in resp["outbound"]["cars"] for m in car["members"]}
    assert c["token"] in outbound_owners

    return_owners = {m["owner"] for car in resp["return_leg"]["cars"] for m in car["members"]}
    assert c["token"] not in return_owners
    assert c["token"] not in resp["return_leg"]["unmatched_owners"]


def test_return_leg_drops_riders_at_their_own_different_homes():
    """Multi-dropoff: two families with genuinely DIFFERENT homes (kilometres
    apart, far beyond the 150m same-place tolerance) still share ONE car home —
    each dropped at their own house, with a 'dropoff' stop per rider. The old
    shared-destination model could never seat them together."""
    a = client.post("/signup", json={"username": f"drop-a-{os.getpid()}", "password": "secret"}).json()
    ge = client.post("/group-events", json=_group_event_body(
        a["token"], two_way=True,
        participant=_participant(37.7560, -122.4290, out=True, ret=True, two_way=True, can_drive=True, seats=3),
    )).json()
    b = client.post("/signup", json={"username": f"drop-b-{os.getpid()}", "password": "secret"}).json()
    client.post("/group-events/redeem", json={
        "owner": b["token"], "code": ge["invite_code"],
        "participant": _participant(37.7800, -122.4000, out=True, ret=True, can_drive=False),  # ~3.5 km away
    })

    resp = client.post(f"/group-events/{ge['id']}/propose", json={"owner": a["token"]}).json()
    ret = resp["return_leg"]
    assert len(ret["cars"]) == 1                       # ONE shared car home
    car = ret["cars"][0]
    assert car["driver_owner"] == a["token"]
    member_roles = {m["owner"]: m["seat_role"] for m in car["members"]}
    assert member_roles[b["token"]] == "rider"
    assert ret["unmatched_owners"] == []

    cp = car["carpool"]
    assert cp["leg_mode"] == "dropoff"
    kinds = [s["kind"] for s in cp["timeline"]]
    assert kinds == ["depart", "dropoff", "arrive"]    # one rider dropped, driver home last
    # The stale-view path must rebuild the dropoff car identically.
    viewed = client.get(
        f"/group-events/{ge['id']}/assignments", params={"owner": b["token"]}
    ).json()["return_leg"]["cars"][0]["carpool"]
    assert viewed is not None and viewed["leg_mode"] == "dropoff"
    assert [s["kind"] for s in viewed["timeline"]] == ["depart", "dropoff", "arrive"]


def test_declining_proposed_driver_role_triggers_reproposal():
    """A declines the driver role they were proposed for — the leg is
    re-proposed immediately, excluding A as a driver candidate this time."""
    a = client.post("/signup", json={"username": f"decl-a-{os.getpid()}", "password": "secret"}).json()
    ge = client.post("/group-events", json=_group_event_body(
        a["token"], participant=_participant(37.7560, -122.4290, can_drive=True, prefers=True, seats=3),
    )).json()
    b = client.post("/signup", json={"username": f"decl-b-{os.getpid()}", "password": "secret"}).json()
    client.post("/group-events/redeem", json={
        "owner": b["token"], "code": ge["invite_code"],
        "participant": _participant(37.7562, -122.4291, can_drive=True, seats=3),
    })

    first = client.post(f"/group-events/{ge['id']}/propose", json={"owner": a["token"]}).json()
    car = first["outbound"]["cars"][0]
    assert car["driver_owner"] == a["token"]  # a's stated preference is honored first

    resp = client.post(f"/assignments/{car['id']}/respond", json={"owner": a["token"], "decision": "decline"})
    assert resp.status_code == 200
    reproposed = resp.json()
    assert reproposed is not None
    new_car = reproposed["cars"][0]
    assert new_car["driver_owner"] == b["token"]
    a_member = next(m for m in new_car["members"] if m["owner"] == a["token"])
    assert a_member["seat_role"] == "rider"


def test_accept_assignment_confirms_seat():
    owner = client.post("/signup", json={"username": f"acc-o-{os.getpid()}", "password": "secret"}).json()
    ge = client.post("/group-events", json=_group_event_body(
        owner["token"], participant=_participant(37.7560, -122.4290, can_drive=False),
    )).json()
    driver = client.post("/signup", json={"username": f"acc-d-{os.getpid()}", "password": "secret"}).json()
    client.post("/group-events/redeem", json={
        "owner": driver["token"], "code": ge["invite_code"],
        "participant": _participant(37.7562, -122.4291, can_drive=True, seats=3),
    })
    proposed = client.post(f"/group-events/{ge['id']}/propose", json={"owner": owner["token"]}).json()
    car = proposed["outbound"]["cars"][0]

    resp = client.post(f"/assignments/{car['id']}/respond", json={"owner": owner["token"], "decision": "accept"})
    assert resp.status_code == 200
    assert resp.json() is None  # accepting doesn't trigger a re-proposal

    viewed = client.get(f"/group-events/{ge['id']}/assignments", params={"owner": owner["token"]}).json()
    viewed_car = viewed["outbound"]["cars"][0]
    owner_member = next(m for m in viewed_car["members"] if m["owner"] == owner["token"])
    assert owner_member["response"] == "accepted"


def test_skip_single_occurrence_excludes_participant_that_date_only():
    """Dropping out of one date doesn't touch the series-wide default."""
    a = client.post("/signup", json={"username": f"skip-a-{os.getpid()}", "password": "secret"}).json()
    ge = client.post("/group-events", json=_group_event_body(
        a["token"], participant=_participant(37.7560, -122.4290, can_drive=True, seats=3),
    )).json()
    c = client.post("/signup", json={"username": f"skip-c-{os.getpid()}", "password": "secret"}).json()
    client.post("/group-events/redeem", json={
        "owner": c["token"], "code": ge["invite_code"],
        "participant": _participant(37.7562, -122.4291, can_drive=False),
    })
    client.post(f"/group-events/{ge['id']}/propose", json={"owner": a["token"]})  # series-wide default

    occ_date = (datetime.now() + timedelta(days=8)).strftime("%Y-%m-%d")
    skipped = client.post(f"/group-events/{ge['id']}/skip", json={
        "owner": c["token"], "occ_date": occ_date, "leg": "outbound",
    }).json()
    that_date_owners = {m["owner"] for car in skipped["outbound"]["cars"] for m in car["members"]}
    assert c["token"] not in that_date_owners
    assert a["token"] in that_date_owners

    # The series-wide (no occ_date) proposal is untouched.
    series = client.get(f"/group-events/{ge['id']}/assignments", params={"owner": a["token"]}).json()
    series_owners = {m["owner"] for car in series["outbound"]["cars"] for m in car["members"]}
    assert c["token"] in series_owners


def test_skip_one_leg_keeps_the_other():
    a = client.post("/signup", json={"username": f"skipleg-a-{os.getpid()}", "password": "secret"}).json()
    ge = client.post("/group-events", json=_group_event_body(
        a["token"], two_way=True,
        participant=_participant(37.7560, -122.4290, out=True, ret=True, two_way=True, can_drive=True, seats=3),
    )).json()
    p = client.post("/signup", json={"username": f"skipleg-p-{os.getpid()}", "password": "secret"}).json()
    client.post("/group-events/redeem", json={
        "owner": p["token"], "code": ge["invite_code"],
        "participant": _participant(37.7562, -122.4291, out=True, ret=True, can_drive=False),
    })
    client.post(f"/group-events/{ge['id']}/propose", json={"owner": a["token"]})

    occ_date = (datetime.now() + timedelta(days=8)).strftime("%Y-%m-%d")
    result = client.post(f"/group-events/{ge['id']}/skip", json={
        "owner": p["token"], "occ_date": occ_date, "leg": "outbound",
    }).json()
    outbound_owners = {m["owner"] for car in result["outbound"]["cars"] for m in car["members"]}
    return_owners = {m["owner"] for car in result["return_leg"]["cars"] for m in car["members"]}
    assert p["token"] not in outbound_owners
    assert p["token"] in return_owners


def test_unskip_restores_participant():
    a = client.post("/signup", json={"username": f"unskip-a-{os.getpid()}", "password": "secret"}).json()
    ge = client.post("/group-events", json=_group_event_body(
        a["token"], participant=_participant(37.7560, -122.4290, can_drive=True, seats=3),
    )).json()
    c = client.post("/signup", json={"username": f"unskip-c-{os.getpid()}", "password": "secret"}).json()
    client.post("/group-events/redeem", json={
        "owner": c["token"], "code": ge["invite_code"],
        "participant": _participant(37.7562, -122.4291, can_drive=False),
    })
    occ_date = (datetime.now() + timedelta(days=8)).strftime("%Y-%m-%d")
    client.post(f"/group-events/{ge['id']}/skip", json={"owner": c["token"], "occ_date": occ_date, "leg": "outbound"})

    restored = client.delete(f"/group-events/{ge['id']}/skip", params={
        "owner": c["token"], "occ_date": occ_date, "leg": "outbound",
    }).json()
    restored_owners = {m["owner"] for car in restored["outbound"]["cars"] for m in car["members"]}
    assert c["token"] in restored_owners


def test_availability_no_flips_that_dates_driver_only():
    """The series driver says "can't drive that day" — that date's proposal
    picks someone else; the series-wide default is untouched."""
    a = client.post("/signup", json={"username": f"avail-a-{os.getpid()}", "password": "secret"}).json()
    ge = client.post("/group-events", json=_group_event_body(
        a["token"], participant=_participant(37.7560, -122.4290, can_drive=True, seats=3),
    )).json()
    b = client.post("/signup", json={"username": f"avail-b-{os.getpid()}", "password": "secret"}).json()
    client.post("/group-events/redeem", json={
        "owner": b["token"], "code": ge["invite_code"],
        "participant": _participant(37.7562, -122.4291, can_drive=True, seats=3),
    })
    series_before = client.post(f"/group-events/{ge['id']}/propose", json={"owner": a["token"]}).json()
    series_drivers_before = {c["driver_owner"] for c in series_before["outbound"]["cars"]}

    occ_date = (datetime.now() + timedelta(days=8)).strftime("%Y-%m-%d")
    resp = client.post(f"/group-events/{ge['id']}/availability", json={
        "owner": a["token"], "occ_date": occ_date, "state": "no",
    }).json()
    that_date_drivers = {c["driver_owner"] for c in resp["outbound"]["cars"]}
    assert a["token"] not in that_date_drivers      # a can't drive that day
    assert b["token"] in that_date_drivers          # b covers it
    # a still RIDES that day (availability is about driving, not attending).
    that_date_owners = {m["owner"] for car in resp["outbound"]["cars"] for m in car["members"]}
    assert a["token"] in that_date_owners

    # The series-wide default proposal is untouched.
    series_after = client.get(f"/group-events/{ge['id']}/assignments", params={"owner": a["token"]}).json()
    assert {c["driver_owner"] for c in series_after["outbound"]["cars"]} == series_drivers_before


def test_availability_unsure_is_not_a_driver_candidate_but_still_rides():
    """'Not sure' can't be counted on to drive that day, but they still ride."""
    a = client.post("/signup", json={"username": f"avun-a-{os.getpid()}", "password": "secret"}).json()
    ge = client.post("/group-events", json=_group_event_body(
        a["token"], participant=_participant(37.7560, -122.4290, can_drive=True, seats=3),
    )).json()
    b = client.post("/signup", json={"username": f"avun-b-{os.getpid()}", "password": "secret"}).json()
    client.post("/group-events/redeem", json={
        "owner": b["token"], "code": ge["invite_code"],
        "participant": _participant(37.7562, -122.4291, can_drive=True, seats=3),
    })
    occ_date = (datetime.now() + timedelta(days=8)).strftime("%Y-%m-%d")
    resp = client.post(f"/group-events/{ge['id']}/availability", json={
        "owner": a["token"], "occ_date": occ_date, "state": "unsure",
    }).json()
    drivers = {c["driver_owner"] for c in resp["outbound"]["cars"]}
    owners = {m["owner"] for car in resp["outbound"]["cars"] for m in car["members"]}
    assert a["token"] not in drivers
    assert a["token"] in owners


def test_availability_yes_promotes_a_static_non_driver():
    """A family who statically can't drive says "we CAN that day" — they're a
    real driver candidate for that date (and the only one here, so they drive)."""
    a = client.post("/signup", json={"username": f"avyes-a-{os.getpid()}", "password": "secret"}).json()
    ge = client.post("/group-events", json=_group_event_body(
        a["token"], participant=_participant(37.7560, -122.4290, can_drive=False, seats=3),
    )).json()
    occ_date = (datetime.now() + timedelta(days=8)).strftime("%Y-%m-%d")

    # Statically nobody can drive: that date's solve leaves a unmatched.
    none_can = client.post(f"/group-events/{ge['id']}/propose", json={
        "owner": a["token"], "occ_date": occ_date,
    }).json()
    assert none_can["outbound"]["cars"] == []
    assert a["token"] in none_can["outbound"]["unmatched_owners"]

    promoted = client.post(f"/group-events/{ge['id']}/availability", json={
        "owner": a["token"], "occ_date": occ_date, "state": "yes",
    }).json()
    assert {c["driver_owner"] for c in promoted["outbound"]["cars"]} == {a["token"]}
    assert promoted["outbound"]["unmatched_owners"] == []


def test_availability_answers_ship_with_the_event_payload():
    """The client computes its own day-before prompt from GET /group-events —
    the per-date answers must ride along with the event."""
    a = client.post("/signup", json={"username": f"avpl-a-{os.getpid()}", "password": "secret"}).json()
    ge = client.post("/group-events", json=_group_event_body(
        a["token"], participant=_participant(37.7560, -122.4290, can_drive=True, seats=3),
    )).json()
    assert ge["availability"] == []

    occ_date = (datetime.now() + timedelta(days=8)).strftime("%Y-%m-%d")
    client.post(f"/group-events/{ge['id']}/availability", json={
        "owner": a["token"], "occ_date": occ_date, "state": "unsure",
    })
    listed = client.get("/group-events", params={"owner": a["token"]}).json()["group_events"]
    mine = next(g for g in listed if g["id"] == ge["id"])
    assert mine["availability"] == [{"owner": a["token"], "occ_date": occ_date, "state": "unsure"}]

    # Re-answering replaces, and clearing removes.
    client.post(f"/group-events/{ge['id']}/availability", json={
        "owner": a["token"], "occ_date": occ_date, "state": "yes",
    })
    mine = next(g for g in client.get("/group-events", params={"owner": a["token"]}).json()["group_events"]
                if g["id"] == ge["id"])
    assert mine["availability"][0]["state"] == "yes"
    client.delete(f"/group-events/{ge['id']}/availability", params={
        "owner": a["token"], "occ_date": occ_date,
    })
    mine = next(g for g in client.get("/group-events", params={"owner": a["token"]}).json()["group_events"]
                if g["id"] == ge["id"])
    assert mine["availability"] == []


def test_deleted_account_username_still_shows_in_the_other_partys_chat_history():
    """A hard DELETE of the `users` row would orphan `get_username` lookups for
    any chat thread the chat-persistence cleanup deliberately kept around,
    silently turning the other party's name into "Someone" forever. Account
    deletion must soft-delete (blank profile fields, block login) instead, so
    the username keeps resolving for the surviving party's chat history."""
    drv = client.post("/signup", json={"username": f"gone-d-{os.getpid()}", "password": "secret"}).json()
    rdr = client.post("/signup", json={"username": f"gone-r-{os.getpid()}", "password": "secret"}).json()
    drv_event = client.post("/events", json={
        "owner": drv["token"], "days": [], "trip": _me("driver", 37.7560, -122.4290, PARK, seats=3),
    }).json()
    rider_event = client.post("/events", json={
        "owner": rdr["token"], "days": [], "trip": _me("rider", 37.7585, -122.4280, PARK),
    }).json()
    client.post("/requests", json={
        "owner": rdr["token"], "rider_event_id": rider_event["id"], "driver_event_id": drv_event["id"],
    })
    req_id = client.get("/requests/incoming", params={"owner": drv["token"]}).json()["requests"][0]["id"]
    client.post(f"/requests/{req_id}/respond", json={"owner": drv["token"], "decision": "accept"})
    client.post(f"/requests/{req_id}/messages", json={"owner": rdr["token"], "body": "See you soon!"})
    client.post(f"/requests/{req_id}/cancel", json={"owner": rdr["token"], "message": "Can't make it"})

    # The driver deletes their account entirely (events + the account itself).
    assert client.delete("/account", params={"owner": drv["token"]}).json()["deleted"] is True

    chats = client.get("/chats", params={"owner": rdr["token"]}).json()["chats"]
    mine = next(c for c in chats if c["counterpart_owner"] == drv["token"])
    assert mine["counterpart_username"] == drv["username"]

    client.delete(f"/events/{rider_event['id']}", params={"owner": rdr["token"]})


def test_signup_rejects_too_short():
    assert client.post("/signup", json={"username": "a", "password": "abcd"}).status_code == 422
    assert client.post("/signup", json={"username": "abc", "password": "x"}).status_code == 422


def test_events_persist_per_owner_and_can_be_deleted():
    """POST stores an event; GET lists it for that owner; DELETE removes it."""
    owner = "device-123"
    payload = {"owner": owner, "days": [1, 3, 5], "trip": _me("rider", 37.766, -122.426, SCHOOL)}

    created = client.post("/events", json=payload).json()
    assert created["id"]  # server-assigned id
    assert created["trip"]["id"] == created["id"]  # stamped onto the trip
    # A rider event starts with no request — they pick a driver to ask.
    assert created["matched"] is False
    assert created["request_status"] is None

    listed = client.get("/events", params={"owner": owner}).json()["events"]
    assert [e["id"] for e in listed] == [created["id"]]
    assert listed[0]["days"] == [1, 3, 5]

    # A different owner sees none of it.
    assert client.get("/events", params={"owner": "someone-else"}).json()["events"] == []

    # Delete it.
    d = client.delete(f"/events/{created['id']}", params={"owner": owner}).json()
    assert d["deleted"] is True
    assert client.get("/events", params={"owner": owner}).json()["events"] == []


def test_event_title_round_trips_and_is_optional():
    """A trip's optional `title` (purely cosmetic, the matcher never reads
    it) is stored and returned as given; a trip with no title (predating the
    field, or just never set) deserializes fine with title=None."""
    owner = "device-title-1"
    trip = _me("rider", 37.766, -122.426, SCHOOL)
    trip["title"] = "Soccer practice carpool"
    created = client.post("/events", json={"owner": owner, "days": [], "trip": trip}).json()
    assert created["trip"]["title"] == "Soccer practice carpool"

    fetched = client.get("/events", params={"owner": owner}).json()["events"][0]
    assert fetched["trip"]["title"] == "Soccer practice carpool"
    client.delete(f"/events/{created['id']}", params={"owner": owner})

    # No title given at all -> None, not an error.
    trip2 = _me("rider", 37.766, -122.426, SCHOOL)
    created2 = client.post("/events", json={"owner": owner, "days": [], "trip": trip2}).json()
    assert created2["trip"]["title"] is None
    client.delete(f"/events/{created2['id']}", params={"owner": owner})


def test_delete_other_owners_event_is_a_noop():
    owner = "device-A"
    created = client.post(
        "/events",
        json={"owner": owner, "days": [], "trip": _me("rider", 37.766, -122.426, SCHOOL)},
    ).json()
    # Wrong owner can't delete it.
    assert client.delete(f"/events/{created['id']}", params={"owner": "device-B"}).json()["deleted"] is False
    assert len(client.get("/events", params={"owner": owner}).json()["events"]) == 1


def test_ride_request_accept_flow():
    """Rider posts -> previews the route with a specific driver (found via
    their invite code/link) -> sends a request with a note -> driver accepts."""
    drv = client.post("/signup", json={"username": f"drv-{os.getpid()}", "password": "secret"}).json()
    rdr = client.post("/signup", json={"username": f"rdr-{os.getpid()}", "password": "secret"}).json()

    # Driver posts a park-bound driver event with room to spare.
    drv_event = client.post("/events", json={
        "owner": drv["token"], "days": [],
        "trip": _me("driver", 37.7560, -122.4290, PARK, seats=3),
    }).json()
    # No one's asked yet -> the driver's own event is a real, confirmed trip
    # regardless of riders (see `pending_request_count`'s docstring / the
    # color-scheme fix it drives client-side).
    assert drv_event["pending_request_count"] == 0

    # Rider posts a park-bound rider event -> no request yet, must pick a driver.
    rider_event = client.post("/events", json={
        "owner": rdr["token"], "days": [],
        "trip": _me("rider", 37.7585, -122.4280, PARK),
    }).json()
    assert rider_event["matched"] is False
    assert rider_event["request_status"] is None

    # Preview the route with this specific driver (with detour + preview).
    preview = client.get("/preview-route", params={
        "owner": rdr["token"], "rider_event_id": rider_event["id"], "driver_event_id": drv_event["id"],
    }).json()
    assert preview["driver_username"] == drv["username"]
    assert preview["added_minutes"] is not None and preview["preview_carpool"] is not None

    # Rider sends a request to that driver, with an optional note.
    sent = client.post("/requests", json={
        "owner": rdr["token"], "rider_event_id": rider_event["id"],
        "driver_event_id": drv_event["id"], "message": "Thanks for the lift!",
    })
    assert sent.status_code == 200

    # Now the rider event is pending against that driver.
    rider_now = client.get("/events", params={"owner": rdr["token"]}).json()["events"][0]
    assert rider_now["request_status"] == "pending"
    assert rider_now["driver_username"] == drv["username"]

    # The driver's own event now HAS a decision waiting on them.
    drv_now = client.get("/events", params={"owner": drv["token"]}).json()["events"][0]
    assert drv_now["pending_request_count"] == 1

    # Driver sees it in their incoming list, with the note + decision support.
    incoming = client.get("/requests/incoming", params={"owner": drv["token"]}).json()["requests"]
    assert len(incoming) == 1
    assert incoming[0]["rider_username"] == rdr["username"]
    assert incoming[0]["message"] == "Thanks for the lift!"
    assert incoming[0]["added_minutes"] is not None
    assert incoming[0]["preview_carpool"] is not None
    assert any(r["family"] == rdr["username"] for r in incoming[0]["preview_carpool"]["riders"])
    request_id = incoming[0]["id"]

    # A different driver can't respond to it.
    assert client.post(f"/requests/{request_id}/respond",
                       json={"owner": "ghost", "decision": "accept"}).status_code == 404

    # The real driver accepts.
    ok = client.post(f"/requests/{request_id}/respond",
                     json={"owner": drv["token"], "decision": "accept"})
    assert ok.status_code == 200

    # Rider now sees the request accepted AND a confirmed carpool.
    listed = client.get("/events", params={"owner": rdr["token"]}).json()["events"]
    assert listed[0]["request_status"] == "accepted"
    assert listed[0]["matched"] is True
    assert listed[0]["your_carpool"]["driver"]["family"] == drv["username"]

    # The driver's own event now carries the rider (by their username).
    drv_events = client.get("/events", params={"owner": drv["token"]}).json()["events"]
    drv_final = next(e for e in drv_events if e["id"] == drv_event["id"])
    assert [r["family"] for r in drv_final["your_carpool"]["riders"]] == [rdr["username"]]
    # Accepted -> no longer a pending decision.
    assert drv_final["pending_request_count"] == 0

    # Driver's pending list is now empty.
    assert client.get("/requests/incoming", params={"owner": drv["token"]}).json()["requests"] == []

    # Clean up so the park pool is empty again for the next test.
    client.delete(f"/events/{drv_event['id']}", params={"owner": drv["token"]})
    client.delete(f"/events/{rider_event['id']}", params={"owner": rdr["token"]})


def test_accepting_a_second_request_that_no_longer_fits_is_rejected():
    """Two pending requests can each look individually fine (checked against
    an empty/partial car), but not actually fit TOGETHER. Accepting the
    first, then the second, must re-validate the second against the car as
    it now stands — not blindly trust the accept — or the driver would end
    up with two "accepted" riders while their real matched car quietly
    contains only one of them.

    Easiest way to force a genuine conflict without weird geography: a
    single-seat car and two riders who each need a seat.
    """
    drv = client.post("/signup", json={"username": f"seat-d-{os.getpid()}", "password": "secret"}).json()
    drv_event = client.post("/events", json={
        "owner": drv["token"], "days": [],
        "trip": _me("driver", 37.7560, -122.4290, PARK, seats=1),
    }).json()

    rdr1 = client.post("/signup", json={"username": f"seat-r1-{os.getpid()}", "password": "secret"}).json()
    r1_event = client.post("/events", json={
        "owner": rdr1["token"], "days": [], "trip": _me("rider", 37.7570, -122.4275, PARK),
    }).json()
    rdr2 = client.post("/signup", json={"username": f"seat-r2-{os.getpid()}", "password": "secret"}).json()
    r2_event = client.post("/events", json={
        "owner": rdr2["token"], "days": [], "trip": _me("rider", 37.7575, -122.4270, PARK),
    }).json()

    client.post("/requests", json={
        "owner": rdr1["token"], "rider_event_id": r1_event["id"], "driver_event_id": drv_event["id"],
    })
    client.post("/requests", json={
        "owner": rdr2["token"], "rider_event_id": r2_event["id"], "driver_event_id": drv_event["id"],
    })
    incoming = client.get("/requests/incoming", params={"owner": drv["token"]}).json()["requests"]
    assert len(incoming) == 2
    req1 = next(r for r in incoming if r["rider_username"] == rdr1["username"])
    req2 = next(r for r in incoming if r["rider_username"] == rdr2["username"])

    # First accept: the only seat, taken -> fine.
    ok1 = client.post(f"/requests/{req1['id']}/respond", json={"owner": drv["token"], "decision": "accept"})
    assert ok1.status_code == 200

    # Second accept: no seats left -> rejected, NOT silently accepted.
    ok2 = client.post(f"/requests/{req2['id']}/respond", json={"owner": drv["token"], "decision": "accept"})
    assert ok2.status_code == 409

    # The rejected request is still pending, not accepted — the driver's car
    # still has exactly the one rider who actually fits.
    r2_status = client.get(f"/requests/{req2['id']}", params={"owner": drv["token"]}).json()
    assert r2_status["status"] == "pending"
    drv_now = client.get("/events", params={"owner": drv["token"]}).json()["events"][0]
    assert [r["family"] for r in drv_now["your_carpool"]["riders"]] == [rdr1["username"]]

    for o, e in [(drv, drv_event), (rdr1, r1_event), (rdr2, r2_event)]:
        client.delete(f"/events/{e['id']}", params={"owner": o["token"]})


def test_preview_route_returns_carpool_for_a_pair():
    """The confirm-step preview endpoint returns the would-be carpool for one
    chosen (rider, driver) pair; either party may ask, strangers may not."""
    drv = client.post("/signup", json={"username": f"pvd-{os.getpid()}", "password": "secret"}).json()
    rdr = client.post("/signup", json={"username": f"pvr-{os.getpid()}", "password": "secret"}).json()
    drv_event = client.post("/events", json={
        "owner": drv["token"], "days": [],
        "trip": _me("driver", 37.7560, -122.4290, PARK, seats=3),
    }).json()
    rider_event = client.post("/events", json={
        "owner": rdr["token"], "days": [],
        "trip": _me("rider", 37.7585, -122.4280, PARK),
    }).json()

    params = {
        "owner": rdr["token"],
        "rider_event_id": rider_event["id"],
        "driver_event_id": drv_event["id"],
    }
    res = client.get("/preview-route", params=params)
    assert res.status_code == 200
    body = res.json()
    assert body["preview_carpool"] is not None
    assert any(r["family"] == rdr["username"] for r in body["preview_carpool"]["riders"])

    # The driver side may ask for the same preview.
    assert client.get("/preview-route", params={**params, "owner": drv["token"]}).status_code == 200
    # A stranger may not.
    assert client.get("/preview-route", params={**params, "owner": "ghost"}).status_code == 403

    client.delete(f"/events/{drv_event['id']}", params={"owner": drv["token"]})
    client.delete(f"/events/{rider_event['id']}", params={"owner": rdr["token"]})


def test_rider_can_ask_multiple_drivers_and_accept_cancels_others():
    """A rider asks two drivers at once; when one accepts, the other ask is
    auto-cancelled and a third request is refused (they already have a ride)."""
    d1 = client.post("/signup", json={"username": f"md1-{os.getpid()}", "password": "secret"}).json()
    d2 = client.post("/signup", json={"username": f"md2-{os.getpid()}", "password": "secret"}).json()
    rd = client.post("/signup", json={"username": f"mdr-{os.getpid()}", "password": "secret"}).json()
    de1 = client.post("/events", json={
        "owner": d1["token"], "days": [], "trip": _me("driver", 37.7560, -122.4290, PARK, seats=3),
    }).json()
    de2 = client.post("/events", json={
        "owner": d2["token"], "days": [], "trip": _me("driver", 37.7555, -122.4295, PARK, seats=3),
    }).json()
    re = client.post("/events", json={
        "owner": rd["token"], "days": [], "trip": _me("rider", 37.7585, -122.4280, PARK),
    }).json()

    # Ask both drivers.
    assert client.post("/requests", json={
        "owner": rd["token"], "rider_event_id": re["id"], "driver_event_id": de1["id"],
    }).status_code == 200
    assert client.post("/requests", json={
        "owner": rd["token"], "rider_event_id": re["id"], "driver_event_id": de2["id"],
    }).status_code == 200

    # The rider event now lists BOTH asks as pending.
    ev = client.get("/events", params={"owner": rd["token"]}).json()["events"][0]
    assert ev["request_status"] == "pending"
    assert {o["driver_event_id"] for o in ev["outgoing_requests"]} == {de1["id"], de2["id"]}
    assert all(o["status"] == "pending" for o in ev["outgoing_requests"])

    # Driver 1 accepts.
    rid1 = client.get("/requests/incoming", params={"owner": d1["token"]}).json()["requests"][0]["id"]
    body = client.post(f"/requests/{rid1}/respond", json={"owner": d1["token"], "decision": "accept"}).json()
    assert body["siblings_cancelled"] == 1

    # Driver 2's pending ask is gone; the rider is confirmed with driver 1.
    assert client.get("/requests/incoming", params={"owner": d2["token"]}).json()["requests"] == []
    ev = client.get("/events", params={"owner": rd["token"]}).json()["events"][0]
    assert ev["request_status"] == "accepted"
    assert ev["driver_username"] == d1["username"]

    # A further ask is refused — they already have a ride.
    d3 = client.post("/signup", json={"username": f"md3-{os.getpid()}", "password": "secret"}).json()
    de3 = client.post("/events", json={
        "owner": d3["token"], "days": [], "trip": _me("driver", 37.7558, -122.4292, PARK, seats=3),
    }).json()
    assert client.post("/requests", json={
        "owner": rd["token"], "rider_event_id": re["id"], "driver_event_id": de3["id"],
    }).status_code == 409

    for o, e in [(d1, de1), (d2, de2), (d3, de3), (rd, re)]:
        client.delete(f"/events/{e['id']}", params={"owner": o["token"]})


def test_ride_request_decline_and_invalid_decision():
    drv = client.post("/signup", json={"username": f"drv2-{os.getpid()}", "password": "secret"}).json()
    rdr = client.post("/signup", json={"username": f"rdr2-{os.getpid()}", "password": "secret"}).json()
    drv_event = client.post("/events", json={
        "owner": drv["token"], "days": [],
        "trip": _me("driver", 37.7560, -122.4290, PARK, seats=3),
    }).json()
    rider_event = client.post("/events", json={
        "owner": rdr["token"], "days": [],
        "trip": _me("rider", 37.7585, -122.4280, PARK),
    }).json()
    client.post("/requests", json={
        "owner": rdr["token"], "rider_event_id": rider_event["id"],
        "driver_event_id": drv_event["id"],
    })
    request_id = client.get("/requests/incoming", params={"owner": drv["token"]}).json()["requests"][0]["id"]

    # Bad decision value -> 422.
    assert client.post(f"/requests/{request_id}/respond",
                       json={"owner": drv["token"], "decision": "maybe"}).status_code == 422

    # Decline it.
    assert client.post(f"/requests/{request_id}/respond",
                       json={"owner": drv["token"], "decision": "decline"}).status_code == 200
    listed = client.get("/events", params={"owner": rdr["token"]}).json()["events"]
    assert listed[0]["request_status"] == "declined"

    client.delete(f"/events/{drv_event['id']}", params={"owner": drv["token"]})
    client.delete(f"/events/{rider_event['id']}", params={"owner": rdr["token"]})


def test_chat_thread_between_rider_and_driver():
    """Rider and driver exchange messages on a request thread (works while pending);
    outsiders are blocked, and `mine` is relative to the reader."""
    drv = client.post("/signup", json={"username": f"chd-{os.getpid()}", "password": "secret"}).json()
    rdr = client.post("/signup", json={"username": f"chr-{os.getpid()}", "password": "secret"}).json()
    out = client.post("/signup", json={"username": f"cho-{os.getpid()}", "password": "secret"}).json()
    drv_event = client.post("/events", json={
        "owner": drv["token"], "days": [], "trip": _me("driver", 37.7560, -122.4290, PARK, seats=3),
    }).json()
    rider_event = client.post("/events", json={
        "owner": rdr["token"], "days": [], "trip": _me("rider", 37.7585, -122.4280, PARK),
    }).json()
    client.post("/requests", json={
        "owner": rdr["token"], "rider_event_id": rider_event["id"], "driver_event_id": drv_event["id"],
    })
    req_id = client.get("/requests/incoming", params={"owner": drv["token"]}).json()["requests"][0]["id"]

    # Rider messages the driver while still PENDING.
    m = client.post(f"/requests/{req_id}/messages",
                    json={"owner": rdr["token"], "body": "Can you leave 5 min earlier?"})
    assert m.status_code == 200 and m.json()["mine"] is True
    # Empty messages are rejected.
    assert client.post(f"/requests/{req_id}/messages",
                       json={"owner": rdr["token"], "body": "   "}).status_code == 422
    # Driver replies.
    client.post(f"/requests/{req_id}/messages", json={"owner": drv["token"], "body": "Sure!"})

    # Driver reads the thread: it opens with a system message announcing the
    # request itself, then the rider's line (NOT mine), then their own reply.
    thread = client.get(f"/requests/{req_id}/messages", params={"owner": drv["token"]}).json()["messages"]
    assert [msg["body"] for msg in thread] == [
        f"📨 requested a ride to {PARK['label']}", "Can you leave 5 min earlier?", "Sure!",
    ]
    assert [msg["mine"] for msg in thread] == [False, False, True]
    assert thread[1]["sender_username"] == rdr["username"]

    # An outsider can neither read nor post.
    assert client.get(f"/requests/{req_id}/messages", params={"owner": out["token"]}).status_code == 403
    assert client.post(f"/requests/{req_id}/messages",
                       json={"owner": out["token"], "body": "hi"}).status_code == 403

    client.delete(f"/events/{drv_event['id']}", params={"owner": drv["token"]})
    client.delete(f"/events/{rider_event['id']}", params={"owner": rdr["token"]})


def test_chat_inbox_unread_and_note_seeds_thread():
    """The request note opens the thread; the recipient sees an unread badge and an
    inbox entry until they open it; chat_targets surface on the event."""
    drv = client.post("/signup", json={"username": f"ind-{os.getpid()}", "password": "secret"}).json()
    rdr = client.post("/signup", json={"username": f"inr-{os.getpid()}", "password": "secret"}).json()
    drv_event = client.post("/events", json={
        "owner": drv["token"], "days": [], "trip": _me("driver", 37.7560, -122.4290, PARK, seats=3),
    }).json()
    rider_event = client.post("/events", json={
        "owner": rdr["token"], "days": [], "trip": _me("rider", 37.7585, -122.4280, PARK),
    }).json()
    # Send a request WITH a note -> seeds the chat thread.
    client.post("/requests", json={
        "owner": rdr["token"], "rider_event_id": rider_event["id"],
        "driver_event_id": drv_event["id"], "message": "Hi! Room for one?",
    })
    req_id = client.get("/requests/incoming", params={"owner": drv["token"]}).json()["requests"][0]["id"]

    # The driver has 2 unread (the auto system message + the note) and an
    # inbox entry; the note is the LAST message (the system one opens it).
    chats = client.get("/chats", params={"owner": drv["token"]}).json()
    assert chats["total_unread"] == 2
    assert chats["chats"][0]["last_body"] == "Hi! Room for one?"
    assert chats["chats"][0]["unread"] == 2
    assert chats["chats"][0]["counterpart_owner"] == rdr["token"]

    # The driver's event lists the rider as a chat target with the unread count,
    # tagged 'pending' since the driver hasn't decided yet.
    dev = next(e for e in client.get("/events", params={"owner": drv["token"]}).json()["events"]
               if e["id"] == drv_event["id"])
    target = next(t for t in dev["chat_targets"] if t["username"] == rdr["username"])
    assert target["unread"] == 2
    assert target["status"] == "pending"

    # Opening the thread clears the badge.
    thread = client.get(f"/requests/{req_id}/messages", params={"owner": drv["token"]}).json()["messages"]
    assert thread[-1]["body"] == "Hi! Room for one?"
    assert client.get("/chats", params={"owner": drv["token"]}).json()["total_unread"] == 0

    # The sender (rider) has no unread for their own note.
    assert client.get("/chats", params={"owner": rdr["token"]}).json()["total_unread"] == 0

    # Once accepted, the same chat target's status flips to 'accepted'.
    client.post(f"/requests/{req_id}/respond", json={"owner": drv["token"], "decision": "accept"})
    dev = next(e for e in client.get("/events", params={"owner": drv["token"]}).json()["events"]
               if e["id"] == drv_event["id"])
    target = next(t for t in dev["chat_targets"] if t["username"] == rdr["username"])
    assert target["status"] == "accepted"

    client.delete(f"/events/{drv_event['id']}", params={"owner": drv["token"]})
    client.delete(f"/events/{rider_event['id']}", params={"owner": rdr["token"]})


def test_rider_can_cancel_with_a_note():
    """Rider cancels an accepted ride -> drops out of the car, leaves a note."""
    drv = client.post("/signup", json={"username": f"drv4-{os.getpid()}", "password": "secret"}).json()
    rdr = client.post("/signup", json={"username": f"rdr4-{os.getpid()}", "password": "secret"}).json()
    drv_event = client.post("/events", json={
        "owner": drv["token"], "days": [],
        "trip": _me("driver", 37.7560, -122.4290, PARK, seats=3),
    }).json()
    rider_event = client.post("/events", json={
        "owner": rdr["token"], "days": [], "trip": _me("rider", 37.7585, -122.4280, PARK),
    }).json()
    client.post("/requests", json={
        "owner": rdr["token"], "rider_event_id": rider_event["id"], "driver_event_id": drv_event["id"],
    })
    req_id = client.get("/requests/incoming", params={"owner": drv["token"]}).json()["requests"][0]["id"]
    client.post(f"/requests/{req_id}/respond", json={"owner": drv["token"], "decision": "accept"})

    # Rider cancels with a note.
    c = client.post(f"/requests/{req_id}/cancel",
                    json={"owner": rdr["token"], "message": "Sorry, plans changed!"})
    assert c.status_code == 200

    # Rider is back to choosing; the driver's car no longer holds them.
    rider_now = client.get("/events", params={"owner": rdr["token"]}).json()["events"][0]
    assert rider_now["request_status"] is None
    drv_now = client.get("/events", params={"owner": drv["token"]}).json()["events"][0]
    assert drv_now["your_carpool"] is None

    # The driver can read the cancellation note, then dismiss it.
    cancelled = client.get(
        "/requests/incoming", params={"owner": drv["token"], "status": "cancelled"}
    ).json()["requests"]
    assert cancelled and cancelled[0]["message"] == "Sorry, plans changed!"
    assert client.delete(f"/requests/{req_id}", params={"owner": drv["token"]}).json()["deleted"] is True

    for o, e in [(drv, drv_event), (rdr, rider_event)]:
        client.delete(f"/events/{e['id']}", params={"owner": o["token"]})


def test_driver_can_cancel_an_accepted_ride_and_rider_is_notified():
    """A DRIVER backing out of an accepted (rider-initiated) ride is a new
    capability — previously only the initiator (the rider here) could cancel.
    The rider, not just the driver, must see a cancellation notice."""
    drv = client.post("/signup", json={"username": f"dcan-{os.getpid()}", "password": "secret"}).json()
    rdr = client.post("/signup", json={"username": f"rcan-{os.getpid()}", "password": "secret"}).json()
    drv_event = client.post("/events", json={
        "owner": drv["token"], "days": [], "trip": _me("driver", 37.7560, -122.4290, PARK, seats=3),
    }).json()
    rider_event = client.post("/events", json={
        "owner": rdr["token"], "days": [], "trip": _me("rider", 37.7585, -122.4280, PARK),
    }).json()
    client.post("/requests", json={
        "owner": rdr["token"], "rider_event_id": rider_event["id"], "driver_event_id": drv_event["id"],
    })
    req_id = client.get("/requests/incoming", params={"owner": drv["token"]}).json()["requests"][0]["id"]
    client.post(f"/requests/{req_id}/respond", json={"owner": drv["token"], "decision": "accept"})

    # The DRIVER (the decider, not the initiator) cancels the now-accepted ride.
    c = client.post(f"/requests/{req_id}/cancel", json={"owner": drv["token"], "message": "Car broke down"})
    assert c.status_code == 200

    # The rider drops back to "choosing"; the driver's car no longer holds them.
    rider_now = client.get("/events", params={"owner": rdr["token"]}).json()["events"][0]
    assert rider_now["request_status"] is None
    drv_now = client.get("/events", params={"owner": drv["token"]}).json()["events"][0]
    assert drv_now["your_carpool"] is None

    # The RIDER (who initiated, but didn't cancel) sees the notice — this is
    # the gap that used to exist (decider-only notices missed this direction).
    notices = client.get(
        "/requests/incoming", params={"owner": rdr["token"], "status": "cancelled"}
    ).json()["requests"]
    assert len(notices) == 1
    assert notices[0]["message"] == "Car broke down"
    assert notices[0]["cancelled_by_username"] == drv["username"]
    assert notices[0]["counterpart_username"] == drv["username"]

    # The driver themselves does NOT get a notice about their own cancellation.
    drv_notices = client.get(
        "/requests/incoming", params={"owner": drv["token"], "status": "cancelled"}
    ).json()["requests"]
    assert drv_notices == []

    for o, e in [(drv, drv_event), (rdr, rider_event)]:
        client.delete(f"/events/{e['id']}", params={"owner": o["token"]})


def test_driver_event_exposes_accepted_request_ids_for_per_rider_cancel():
    """A driver event maps each accepted rider's event id to the request id
    that cancels JUST them — needed so the driver UI can drop one specific
    rider without touching the rest of the car."""
    drv = client.post("/signup", json={"username": f"arid-d-{os.getpid()}", "password": "secret"}).json()
    rdr = client.post("/signup", json={"username": f"arid-r-{os.getpid()}", "password": "secret"}).json()
    drv_event = client.post("/events", json={
        "owner": drv["token"], "days": [], "trip": _me("driver", 37.7560, -122.4290, PARK, seats=3),
    }).json()
    rider_event = client.post("/events", json={
        "owner": rdr["token"], "days": [], "trip": _me("rider", 37.7585, -122.4280, PARK),
    }).json()
    assert drv_event["accepted_request_ids"] == {}

    client.post("/requests", json={
        "owner": rdr["token"], "rider_event_id": rider_event["id"], "driver_event_id": drv_event["id"],
    })
    req_id = client.get("/requests/incoming", params={"owner": drv["token"]}).json()["requests"][0]["id"]
    client.post(f"/requests/{req_id}/respond", json={"owner": drv["token"], "decision": "accept"})

    drv_now = client.get("/events", params={"owner": drv["token"]}).json()["events"][0]
    assert drv_now["accepted_request_ids"] == {rider_event["id"]: req_id}

    for o, e in [(drv, drv_event), (rdr, rider_event)]:
        client.delete(f"/events/{e['id']}", params={"owner": o["token"]})


def test_decider_cannot_cancel_a_still_pending_request():
    """Cancelling is for withdrawing your OWN ask/invite (pending) or backing
    out of a confirmed ride (accepted) — a decider can't "cancel" someone
    else's still-pending ask; they should accept/decline instead."""
    drv = client.post("/signup", json={"username": f"nopecan-d-{os.getpid()}", "password": "secret"}).json()
    rdr = client.post("/signup", json={"username": f"nopecan-r-{os.getpid()}", "password": "secret"}).json()
    drv_event = client.post("/events", json={
        "owner": drv["token"], "days": [], "trip": _me("driver", 37.7560, -122.4290, PARK, seats=3),
    }).json()
    rider_event = client.post("/events", json={
        "owner": rdr["token"], "days": [], "trip": _me("rider", 37.7585, -122.4280, PARK),
    }).json()
    client.post("/requests", json={
        "owner": rdr["token"], "rider_event_id": rider_event["id"], "driver_event_id": drv_event["id"],
    })
    req_id = client.get("/requests/incoming", params={"owner": drv["token"]}).json()["requests"][0]["id"]

    # The driver (decider) tries to cancel a still-PENDING rider ask -> 404.
    assert client.post(f"/requests/{req_id}/cancel", json={"owner": drv["token"]}).status_code == 404

    for o, e in [(drv, drv_event), (rdr, rider_event)]:
        client.delete(f"/events/{e['id']}", params={"owner": o["token"]})


def test_chat_persists_after_event_deletion():
    """Deleting an event with chat history on it doesn't erase the conversation
    — it keeps showing up in /chats for both parties (the linked request is
    marked 'cancelled' instead of being deleted)."""
    drv = client.post("/signup", json={"username": f"cpd-{os.getpid()}", "password": "secret"}).json()
    rdr = client.post("/signup", json={"username": f"cpr-{os.getpid()}", "password": "secret"}).json()
    drv_event = client.post("/events", json={
        "owner": drv["token"], "days": [], "trip": _me("driver", 37.7560, -122.4290, PARK, seats=3),
    }).json()
    rider_event = client.post("/events", json={
        "owner": rdr["token"], "days": [], "trip": _me("rider", 37.7585, -122.4280, PARK),
    }).json()
    client.post("/requests", json={
        "owner": rdr["token"], "rider_event_id": rider_event["id"], "driver_event_id": drv_event["id"],
    })
    req_id = client.get("/requests/incoming", params={"owner": drv["token"]}).json()["requests"][0]["id"]
    client.post(f"/requests/{req_id}/messages", json={"owner": rdr["token"], "body": "On my way!"})

    # The rider deletes their OWN event entirely (not just cancels the ride).
    assert client.delete(f"/events/{rider_event['id']}", params={"owner": rdr["token"]}).json()["deleted"] is True

    # The conversation still shows up in /chats for BOTH parties, and still reads back.
    assert any(c["counterpart_owner"] == rdr["token"] for c in client.get("/chats", params={"owner": drv["token"]}).json()["chats"])
    assert any(c["counterpart_owner"] == drv["token"] for c in client.get("/chats", params={"owner": rdr["token"]}).json()["chats"])
    thread = client.get(f"/requests/{req_id}/messages", params={"owner": drv["token"]}).json()["messages"]
    assert thread[-1]["body"] == "On my way!"

    # The driver's own event no longer carries a phantom active ride.
    drv_now = client.get("/events", params={"owner": drv["token"]}).json()["events"][0]
    assert drv_now["your_carpool"] is None

    client.delete(f"/events/{drv_event['id']}", params={"owner": drv["token"]})


def test_dismissing_a_cancellation_notice_keeps_chat_history():
    """A driver dismissing a 'cancelled' notice with chat history on it drops it
    from the cancelled-notices list but keeps it in /chats."""
    drv = client.post("/signup", json={"username": f"dsd-{os.getpid()}", "password": "secret"}).json()
    rdr = client.post("/signup", json={"username": f"dsr-{os.getpid()}", "password": "secret"}).json()
    drv_event = client.post("/events", json={
        "owner": drv["token"], "days": [], "trip": _me("driver", 37.7560, -122.4290, PARK, seats=3),
    }).json()
    rider_event = client.post("/events", json={
        "owner": rdr["token"], "days": [], "trip": _me("rider", 37.7585, -122.4280, PARK),
    }).json()
    client.post("/requests", json={
        "owner": rdr["token"], "rider_event_id": rider_event["id"], "driver_event_id": drv_event["id"],
    })
    req_id = client.get("/requests/incoming", params={"owner": drv["token"]}).json()["requests"][0]["id"]
    client.post(f"/requests/{req_id}/respond", json={"owner": drv["token"], "decision": "accept"})
    client.post(f"/requests/{req_id}/messages", json={"owner": rdr["token"], "body": "See you soon!"})
    client.post(f"/requests/{req_id}/cancel", json={"owner": rdr["token"], "message": "Can't make it"})

    cancelled = client.get(
        "/requests/incoming", params={"owner": drv["token"], "status": "cancelled"}
    ).json()["requests"]
    assert any(r["id"] == req_id for r in cancelled)

    assert client.delete(f"/requests/{req_id}", params={"owner": drv["token"]}).json()["deleted"] is True

    # Gone from the driver's cancelled-notices list...
    cancelled_after = client.get(
        "/requests/incoming", params={"owner": drv["token"], "status": "cancelled"}
    ).json()["requests"]
    assert all(r["id"] != req_id for r in cancelled_after)
    # ...but still in the chat inbox, and the thread still reads back,
    # including the system message announcing the cancellation itself.
    assert any(c["counterpart_owner"] == rdr["token"] for c in client.get("/chats", params={"owner": drv["token"]}).json()["chats"])
    thread = client.get(f"/requests/{req_id}/messages", params={"owner": rdr["token"]}).json()["messages"]
    assert [msg["body"] for msg in thread[-2:]] == ["See you soon!", "❌ Ride cancelled."]

    for o, e in [(drv, drv_event), (rdr, rider_event)]:
        client.delete(f"/events/{e['id']}", params={"owner": o["token"]})


def test_chat_persists_across_separate_requests_with_the_same_person():
    """Asking the same person again later (a brand new request row) must
    continue the SAME conversation, not start a second empty-looking one —
    chat is keyed by the two accounts, not by any single ride request."""
    drv = client.post("/signup", json={"username": f"persist-d-{os.getpid()}", "password": "secret"}).json()
    rdr = client.post("/signup", json={"username": f"persist-r-{os.getpid()}", "password": "secret"}).json()
    drv_event = client.post("/events", json={
        "owner": drv["token"], "days": [], "trip": _me("driver", 37.7560, -122.4290, PARK, seats=3),
    }).json()
    rider_event = client.post("/events", json={
        "owner": rdr["token"], "days": [], "trip": _me("rider", 37.7585, -122.4280, PARK),
    }).json()

    # First request: ask, decline, dismiss the note so only the system
    # message remains, then send a chat message on top of it.
    client.post("/requests", json={
        "owner": rdr["token"], "rider_event_id": rider_event["id"], "driver_event_id": drv_event["id"],
    })
    req1 = client.get("/requests/incoming", params={"owner": drv["token"]}).json()["requests"][0]["id"]
    client.post(f"/requests/{req1}/messages", json={"owner": drv["token"], "body": "What time works?"})
    client.post(f"/requests/{req1}/respond", json={"owner": drv["token"], "decision": "decline"})

    # Second, completely separate request between the SAME two accounts.
    rider_event2 = client.post("/events", json={
        "owner": rdr["token"], "days": [], "trip": _me("rider", 37.7585, -122.4280, PARK),
    }).json()
    client.post("/requests", json={
        "owner": rdr["token"], "rider_event_id": rider_event2["id"], "driver_event_id": drv_event["id"],
    })
    req2 = [r for r in client.get("/requests/incoming", params={"owner": drv["token"]}).json()["requests"]
            if r["id"] != req1][0]["id"]

    # Exactly ONE chat-inbox entry for this counterpart, not two.
    chats = client.get("/chats", params={"owner": drv["token"]}).json()["chats"]
    matches = [c for c in chats if c["counterpart_owner"] == rdr["token"]]
    assert len(matches) == 1

    # The combined thread (keyed by counterpart, not request) carries
    # messages from BOTH requests, oldest first.
    thread = client.get(f"/chats/{rdr['token']}/messages", params={"owner": drv["token"]}).json()["messages"]
    bodies = [m["body"] for m in thread]
    assert "What time works?" in bodies
    assert any("requested a ride" in b for b in bodies)
    req_ids = {m["request_id"] for m in thread}
    assert req1 in req_ids and req2 in req_ids

    # Replying via the counterpart-keyed endpoint attaches to the MOST
    # RECENT request (req2), and immediately shows up in the combined read.
    client.post(f"/chats/{rdr['token']}/messages", json={"owner": drv["token"], "body": "Let's do this one"})
    thread2 = client.get(f"/chats/{drv['token']}/messages", params={"owner": rdr["token"]}).json()["messages"]
    last = thread2[-1]
    assert last["body"] == "Let's do this one"
    assert last["request_id"] == req2

    for o, e in [(drv, drv_event), (rdr, rider_event)]:
        client.delete(f"/events/{e['id']}", params={"owner": o["token"]})
    client.delete(f"/events/{rider_event2['id']}", params={"owner": rdr["token"]})


def test_private_rider_not_offered_an_occupied_car():
    """A share_ok=False rider can't be seated in a car that already has a rider —
    enforced at accept time, since browsing candidates no longer exists."""
    drv = client.post("/signup", json={"username": f"drv3-{os.getpid()}", "password": "secret"}).json()
    r1 = client.post("/signup", json={"username": f"r3a-{os.getpid()}", "password": "secret"}).json()
    r2 = client.post("/signup", json={"username": f"r3b-{os.getpid()}", "password": "secret"}).json()
    drv_event = client.post("/events", json={
        "owner": drv["token"], "days": [],
        "trip": _me("driver", 37.7560, -122.4290, PARK, seats=3),
    }).json()
    # r1 rides and is accepted.
    e1 = client.post("/events", json={
        "owner": r1["token"], "days": [], "trip": _me("rider", 37.7585, -122.4280, PARK),
    }).json()
    client.post("/requests", json={
        "owner": r1["token"], "rider_event_id": e1["id"], "driver_event_id": drv_event["id"],
    })
    req_id = client.get("/requests/incoming", params={"owner": drv["token"]}).json()["requests"][0]["id"]
    client.post(f"/requests/{req_id}/respond", json={"owner": drv["token"], "decision": "accept"})

    # r2 wants a PRIVATE ride -> asking the now-occupied car is refused at accept time.
    private = _me("rider", 37.7590, -122.4285, PARK)
    private["share_ok"] = False
    e2 = client.post("/events", json={"owner": r2["token"], "days": [], "trip": private}).json()
    client.post("/requests", json={
        "owner": r2["token"], "rider_event_id": e2["id"], "driver_event_id": drv_event["id"],
    })
    req_id2 = client.get("/requests/incoming", params={"owner": drv["token"]}).json()["requests"][0]["id"]
    resp = client.post(f"/requests/{req_id2}/respond", json={"owner": drv["token"], "decision": "accept"})
    assert resp.status_code == 409

    for o, e in [(drv, drv_event), (r1, e1), (r2, e2)]:
        client.delete(f"/events/{e['id']}", params={"owner": o["token"]})


def test_driver_invites_rider_and_rider_accepts():
    """Driver invites a rider they already know (found via invite code/link);
    the rider accepts."""
    drv = client.post("/signup", json={"username": f"drv6-{os.getpid()}", "password": "secret"}).json()
    rdr = client.post("/signup", json={"username": f"rdr6-{os.getpid()}", "password": "secret"}).json()
    drv_event = client.post("/events", json={
        "owner": drv["token"], "days": [], "trip": _me("driver", 37.7560, -122.4290, PARK, seats=3),
    }).json()
    rider_event = client.post("/events", json={
        "owner": rdr["token"], "days": [], "trip": _me("rider", 37.7585, -122.4280, PARK),
    }).json()

    # Driver invites the rider (initiated_by=driver).
    sent = client.post("/requests", json={
        "owner": drv["token"], "rider_event_id": rider_event["id"],
        "driver_event_id": drv_event["id"], "initiated_by": "driver",
        "message": "Want a lift?",
    })
    assert sent.status_code == 200

    # The RIDER now has the invitation in their inbox to decide.
    inbox = client.get("/requests/incoming", params={"owner": rdr["token"]}).json()["requests"]
    assert len(inbox) == 1
    assert inbox[0]["initiated_by"] == "driver"
    assert inbox[0]["counterpart_username"] == drv["username"]
    assert inbox[0]["message"] == "Want a lift?"
    req_id = inbox[0]["id"]

    # The rider's OWN event also shows the invite (not just the inbox above) —
    # a driver-initiated invite previously left `outgoing_requests` empty and
    # `driver_username`/`request_status` null on the rider's event, so opening
    # the event itself showed nothing despite the "N ride offers" badge.
    rider_with_invite = client.get("/events", params={"owner": rdr["token"]}).json()["events"][0]
    assert rider_with_invite["invite_count"] == 1
    assert len(rider_with_invite["incoming_invites"]) == 1
    invite = rider_with_invite["incoming_invites"][0]
    assert invite["request_id"] == req_id
    assert invite["driver_username"] == drv["username"]
    assert invite["preview_carpool"] is not None

    # The driver can't decide their own invitation; the rider can.
    assert client.post(f"/requests/{req_id}/respond",
                       json={"owner": drv["token"], "decision": "accept"}).status_code == 404
    assert client.post(f"/requests/{req_id}/respond",
                       json={"owner": rdr["token"], "decision": "accept"}).status_code == 200

    # Both now see the confirmed shared ride.
    rider_now = client.get("/events", params={"owner": rdr["token"]}).json()["events"][0]
    assert rider_now["request_status"] == "accepted" and rider_now["matched"] is True
    drv_now = client.get("/events", params={"owner": drv["token"]}).json()["events"][0]
    assert [r["family"] for r in drv_now["your_carpool"]["riders"]] == [rdr["username"]]

    for o, e in [(drv, drv_event), (rdr, rider_event)]:
        client.delete(f"/events/{e['id']}", params={"owner": o["token"]})


def test_driver_can_cancel_their_own_pending_invitation():
    """`pending_invites` used to be display strings only (no request id), so
    the app had no way to let a driver withdraw an invite they'd sent but the
    rider hadn't decided on yet — even though `POST /requests/{id}/cancel`
    already allows the INITIATOR to cancel a pending request. Now
    `pending_invite_requests` carries the request id too."""
    drv = client.post("/signup", json={"username": f"drv7-{os.getpid()}", "password": "secret"}).json()
    rdr = client.post("/signup", json={"username": f"rdr7-{os.getpid()}", "password": "secret"}).json()
    drv_event = client.post("/events", json={
        "owner": drv["token"], "days": [], "trip": _me("driver", 37.7560, -122.4290, PARK, seats=3),
    }).json()
    rider_event = client.post("/events", json={
        "owner": rdr["token"], "days": [], "trip": _me("rider", 37.7585, -122.4280, PARK),
    }).json()
    client.post("/requests", json={
        "owner": drv["token"], "rider_event_id": rider_event["id"],
        "driver_event_id": drv_event["id"], "initiated_by": "driver",
    })

    drv_now = client.get("/events", params={"owner": drv["token"]}).json()["events"][0]
    assert drv_now["pending_invites"] == [rdr["username"]]
    invite = drv_now["pending_invite_requests"][0]
    assert invite["username"] == rdr["username"]
    req_id = invite["request_id"]

    # The rider can't cancel the driver's own invite (they're the decider —
    # they should accept/decline instead), but the driver (the initiator) can.
    assert client.post(f"/requests/{req_id}/cancel", json={"owner": rdr["token"]}).status_code == 404
    assert client.post(f"/requests/{req_id}/cancel", json={"owner": drv["token"]}).status_code == 200

    drv_after = client.get("/events", params={"owner": drv["token"]}).json()["events"][0]
    assert drv_after["pending_invites"] == []
    assert drv_after["pending_invite_requests"] == []
    # The rider's invite count drops too — nothing left to decide.
    assert client.get("/events", params={"owner": rdr["token"]}).json()["events"][0]["invite_count"] == 0

    for o, e in [(drv, drv_event), (rdr, rider_event)]:
        client.delete(f"/events/{e['id']}", params={"owner": o["token"]})


def test_profile_update_and_contact_visible_to_candidate():
    """A driver's saved profile shows up as contact info in the route preview."""
    drv = client.post("/signup", json={"username": f"drv5-{os.getpid()}", "password": "secret"}).json()
    rdr = client.post("/signup", json={"username": f"rdr5-{os.getpid()}", "password": "secret"}).json()

    # Driver fills in their profile (phone/license + saved home + bio/neighborhood).
    upd = client.put("/profile", json={
        "owner": drv["token"], "phone": "555-0101", "license": "D1234",
        "home_lat": 37.7560, "home_lng": -122.4290, "home_label": "Home",
        "bio": "Dad of two, drives a minivan.", "neighborhood": "Noe Valley",
    })
    assert upd.status_code == 200 and upd.json()["phone"] == "555-0101"
    got = client.get("/profile", params={"owner": drv["token"]}).json()
    assert got["license"] == "D1234" and got["home_label"] == "Home"
    assert got["bio"] == "Dad of two, drives a minivan." and got["neighborhood"] == "Noe Valley"

    drv_event = client.post("/events", json={
        "owner": drv["token"], "days": [], "trip": _me("driver", 37.7560, -122.4290, PARK, seats=3),
    }).json()
    rider_event = client.post("/events", json={
        "owner": rdr["token"], "days": [], "trip": _me("rider", 37.7585, -122.4280, PARK),
    }).json()
    chosen = client.get("/preview-route", params={
        "owner": rdr["token"], "rider_event_id": rider_event["id"], "driver_event_id": drv_event["id"],
    }).json()
    assert chosen["contact"]["phone"] == "555-0101"
    assert chosen["contact"]["license"] == "D1234"
    assert chosen["contact"]["bio"] == "Dad of two, drives a minivan."
    assert chosen["contact"]["neighborhood"] == "Noe Valley"

    for o, e in [(drv, drv_event), (rdr, rider_event)]:
        client.delete(f"/events/{e['id']}", params={"owner": o["token"]})


def test_multi_preview_combines_two_pending_riders_in_chosen_order():
    """A driver with two pending riders can preview taking both, in either pickup
    order, before accepting either."""
    drv = client.post("/signup", json={"username": f"mpd-{os.getpid()}", "password": "secret"}).json()
    r1 = client.post("/signup", json={"username": f"mp1-{os.getpid()}", "password": "secret"}).json()
    r2 = client.post("/signup", json={"username": f"mp2-{os.getpid()}", "password": "secret"}).json()
    drv_event = client.post("/events", json={
        "owner": drv["token"], "days": [],
        "trip": _me("driver", 37.7560, -122.4290, PARK, seats=3),
    }).json()
    e1 = client.post("/events", json={
        "owner": r1["token"], "days": [], "trip": _me("rider", 37.7585, -122.4280, PARK),
    }).json()
    e2 = client.post("/events", json={
        "owner": r2["token"], "days": [], "trip": _me("rider", 37.7570, -122.4275, PARK),
    }).json()
    client.post("/requests", json={
        "owner": r1["token"], "rider_event_id": e1["id"], "driver_event_id": drv_event["id"],
    })
    client.post("/requests", json={
        "owner": r2["token"], "rider_event_id": e2["id"], "driver_event_id": drv_event["id"],
    })

    # A single id isn't enough to compare an order.
    assert client.get(
        f"/events/{drv_event['id']}/multi-preview",
        params={"owner": drv["token"], "rider_event_ids": e1["id"]},
    ).status_code == 422

    res = client.get(
        f"/events/{drv_event['id']}/multi-preview",
        params={"owner": drv["token"], "rider_event_ids": f"{e1['id']},{e2['id']}"},
    )
    assert res.status_code == 200
    body = res.json()
    assert body["feasible"] is True
    assert [r["family"] for r in body["carpool"]["riders"]] == [r1["username"], r2["username"]]

    # The reverse order is also a valid (different) preview.
    rev = client.get(
        f"/events/{drv_event['id']}/multi-preview",
        params={"owner": drv["token"], "rider_event_ids": f"{e2['id']},{e1['id']}"},
    ).json()
    assert [r["family"] for r in rev["carpool"]["riders"]] == [r2["username"], r1["username"]]

    # A stranger rider event isn't linked to this driver -> 404.
    other = client.post("/signup", json={"username": f"mp3-{os.getpid()}", "password": "secret"}).json()
    e3 = client.post("/events", json={
        "owner": other["token"], "days": [], "trip": _me("rider", 37.7570, -122.4275, PARK),
    }).json()
    assert client.get(
        f"/events/{drv_event['id']}/multi-preview",
        params={"owner": drv["token"], "rider_event_ids": f"{e1['id']},{e3['id']}"},
    ).status_code == 404

    for o, e in [(drv, drv_event), (r1, e1), (r2, e2), (other, e3)]:
        client.delete(f"/events/{e['id']}", params={"owner": o["token"]})


def test_multi_preview_mixes_an_accepted_rider_with_a_pending_one():
    """The common case: one rider already accepted, a second still pending —
    the driver can preview taking both together before deciding on the second."""
    drv = client.post("/signup", json={"username": f"mpx-{os.getpid()}", "password": "secret"}).json()
    r1 = client.post("/signup", json={"username": f"mpa-{os.getpid()}", "password": "secret"}).json()
    r2 = client.post("/signup", json={"username": f"mpb-{os.getpid()}", "password": "secret"}).json()
    drv_event = client.post("/events", json={
        "owner": drv["token"], "days": [],
        "trip": _me("driver", 37.7560, -122.4290, PARK, seats=3),
    }).json()
    e1 = client.post("/events", json={
        "owner": r1["token"], "days": [], "trip": _me("rider", 37.7585, -122.4280, PARK),
    }).json()
    e2 = client.post("/events", json={
        "owner": r2["token"], "days": [], "trip": _me("rider", 37.7570, -122.4275, PARK),
    }).json()
    client.post("/requests", json={
        "owner": r1["token"], "rider_event_id": e1["id"], "driver_event_id": drv_event["id"],
    })
    rid1 = client.get("/requests/incoming", params={"owner": drv["token"]}).json()["requests"][0]["id"]
    client.post(f"/requests/{rid1}/respond", json={"owner": drv["token"], "decision": "accept"})

    client.post("/requests", json={
        "owner": r2["token"], "rider_event_id": e2["id"], "driver_event_id": drv_event["id"],
    })

    res = client.get(
        f"/events/{drv_event['id']}/multi-preview",
        params={"owner": drv["token"], "rider_event_ids": f"{e1['id']},{e2['id']}"},
    )
    assert res.status_code == 200
    body = res.json()
    assert body["feasible"] is True
    assert [r["family"] for r in body["carpool"]["riders"]] == [r1["username"], r2["username"]]

    for o, e in [(drv, drv_event), (r1, e1), (r2, e2)]:
        client.delete(f"/events/{e['id']}", params={"owner": o["token"]})


def test_reorder_pickups_persists_and_survives_a_refresh():
    """A driver with two accepted riders commits a new pickup order; it sticks
    across a fresh GET /events (not just the response of the reorder call
    itself), and bad input (wrong rider set) is rejected without changing anything."""
    drv = client.post("/signup", json={"username": f"rod-{os.getpid()}", "password": "secret"}).json()
    r1 = client.post("/signup", json={"username": f"roa-{os.getpid()}", "password": "secret"}).json()
    r2 = client.post("/signup", json={"username": f"rob-{os.getpid()}", "password": "secret"}).json()
    drv_event = client.post("/events", json={
        "owner": drv["token"], "days": [],
        "trip": _me("driver", 37.7560, -122.4290, PARK, seats=3),
    }).json()
    e1 = client.post("/events", json={
        "owner": r1["token"], "days": [], "trip": _me("rider", 37.7585, -122.4280, PARK),
    }).json()
    e2 = client.post("/events", json={
        "owner": r2["token"], "days": [], "trip": _me("rider", 37.7570, -122.4275, PARK),
    }).json()
    for r, e in [(r1, e1), (r2, e2)]:
        client.post("/requests", json={
            "owner": r["token"], "rider_event_id": e["id"], "driver_event_id": drv_event["id"],
        })
    for req in client.get("/requests/incoming", params={"owner": drv["token"]}).json()["requests"]:
        client.post(f"/requests/{req['id']}/respond", json={"owner": drv["token"], "decision": "accept"})

    drv_now = next(
        e for e in client.get("/events", params={"owner": drv["token"]}).json()["events"]
        if e["id"] == drv_event["id"]
    )
    default_order = [r["id"] for r in drv_now["your_carpool"]["riders"]]
    flipped = list(reversed(default_order))

    # Someone else's reorder, or a wrong rider set, is refused.
    assert client.post(f"/events/{drv_event['id']}/reorder", json={
        "owner": "ghost", "rider_event_ids": flipped,
    }).status_code == 404
    assert client.post(f"/events/{drv_event['id']}/reorder", json={
        "owner": drv["token"], "rider_event_ids": [flipped[0]],
    }).status_code == 422

    # The real driver flips the order.
    res = client.post(f"/events/{drv_event['id']}/reorder", json={
        "owner": drv["token"], "rider_event_ids": flipped,
    })
    assert res.status_code == 200
    body = res.json()
    assert body["feasible"] is True
    assert [r["id"] for r in body["carpool"]["riders"]] == flipped

    # It sticks on a fresh GET /events, not just the reorder response.
    drv_now = next(
        e for e in client.get("/events", params={"owner": drv["token"]}).json()["events"]
        if e["id"] == drv_event["id"]
    )
    assert [r["id"] for r in drv_now["your_carpool"]["riders"]] == flipped

    for o, e in [(drv, drv_event), (r1, e1), (r2, e2)]:
        client.delete(f"/events/{e['id']}", params={"owner": o["token"]})


def test_profile_supports_name_and_age_fields():
    """First/last name and age round-trip through PUT/GET /profile and surface
    on a carpool member's contact card (via the route preview)."""
    drv = client.post("/signup", json={"username": f"nme-{os.getpid()}", "password": "secret"}).json()
    rdr = client.post("/signup", json={"username": f"nmr-{os.getpid()}", "password": "secret"}).json()

    upd = client.put("/profile", json={
        "owner": drv["token"], "first_name": "Pat", "last_name": "Nguyen", "age": 41,
    })
    assert upd.status_code == 200
    assert upd.json()["first_name"] == "Pat"
    assert upd.json()["last_name"] == "Nguyen"
    assert upd.json()["age"] == 41

    got = client.get("/profile", params={"owner": drv["token"]}).json()
    assert (got["first_name"], got["last_name"], got["age"]) == ("Pat", "Nguyen", 41)

    drv_event = client.post("/events", json={
        "owner": drv["token"], "days": [], "trip": _me("driver", 37.7560, -122.4290, PARK, seats=3),
    }).json()
    rider_event = client.post("/events", json={
        "owner": rdr["token"], "days": [], "trip": _me("rider", 37.7585, -122.4280, PARK),
    }).json()
    chosen = client.get("/preview-route", params={
        "owner": rdr["token"], "rider_event_id": rider_event["id"], "driver_event_id": drv_event["id"],
    }).json()
    assert chosen["contact"]["first_name"] == "Pat"
    assert chosen["contact"]["last_name"] == "Nguyen"

    for o, e in [(drv, drv_event), (rdr, rider_event)]:
        client.delete(f"/events/{e['id']}", params={"owner": o["token"]})


def test_driver_location_visible_to_confirmed_rider_only():
    """A driver's live position only shows up for a rider once accepted; pending
    riders, strangers, and the driver's own non-driver requests can't post it."""
    drv = client.post("/signup", json={"username": f"locd-{os.getpid()}", "password": "secret"}).json()
    rdr = client.post("/signup", json={"username": f"locr-{os.getpid()}", "password": "secret"}).json()
    drv_event = client.post("/events", json={
        "owner": drv["token"], "days": [], "trip": _me("driver", 37.7560, -122.4290, PARK, seats=3),
    }).json()
    rider_event = client.post("/events", json={
        "owner": rdr["token"], "days": [], "trip": _me("rider", 37.7585, -122.4280, PARK),
    }).json()
    client.post("/requests", json={
        "owner": rdr["token"], "rider_event_id": rider_event["id"], "driver_event_id": drv_event["id"],
    })

    # The rider isn't a driver event -> can't post a location for it.
    assert client.post(f"/events/{rider_event['id']}/location", json={
        "owner": rdr["token"], "lat": 37.76, "lng": -122.43,
    }).status_code == 400
    # Someone who doesn't own the driver event can't post for it either.
    assert client.post(f"/events/{drv_event['id']}/location", json={
        "owner": rdr["token"], "lat": 37.76, "lng": -122.43,
    }).status_code == 404

    # The driver shares their position WHILE THE RIDER IS STILL PENDING -> not shown yet.
    assert client.post(f"/events/{drv_event['id']}/location", json={
        "owner": drv["token"], "lat": 37.757, "lng": -122.429,
    }).status_code == 200
    pending_view = client.get("/events", params={"owner": rdr["token"]}).json()["events"][0]
    assert pending_view["driver_location"] is None

    # Once accepted, the rider sees the driver's last-reported position.
    req_id = client.get("/requests/incoming", params={"owner": drv["token"]}).json()["requests"][0]["id"]
    client.post(f"/requests/{req_id}/respond", json={"owner": drv["token"], "decision": "accept"})
    confirmed_view = client.get("/events", params={"owner": rdr["token"]}).json()["events"][0]
    assert confirmed_view["driver_location"] == {
        "lat": 37.757, "lng": -122.429, "updated_at": confirmed_view["driver_location"]["updated_at"],
    }

    for o, e in [(drv, drv_event), (rdr, rider_event)]:
        client.delete(f"/events/{e['id']}", params={"owner": o["token"]})


def test_car_details_and_photo_round_trip_to_contact_card():
    """Car make/model/color/plate and a profile photo round-trip through
    PUT/GET /profile and surface on a carpool member's contact card."""
    drv = client.post("/signup", json={"username": f"card-{os.getpid()}", "password": "secret"}).json()
    rdr = client.post("/signup", json={"username": f"carr-{os.getpid()}", "password": "secret"}).json()

    upd = client.put("/profile", json={
        "owner": drv["token"], "car_make": "Honda", "car_model": "Civic",
        "car_color": "Blue", "car_plate": "ABC123", "photo_base64": "ZmFrZWltYWdlZGF0YQ==",
    })
    assert upd.status_code == 200
    body = upd.json()
    assert (body["car_make"], body["car_model"], body["car_color"], body["car_plate"]) == (
        "Honda", "Civic", "Blue", "ABC123",
    )
    assert body["photo_base64"] == "ZmFrZWltYWdlZGF0YQ=="

    drv_event = client.post("/events", json={
        "owner": drv["token"], "days": [], "trip": _me("driver", 37.7560, -122.4290, PARK, seats=3),
    }).json()
    rider_event = client.post("/events", json={
        "owner": rdr["token"], "days": [], "trip": _me("rider", 37.7585, -122.4280, PARK),
    }).json()
    contact = client.get("/preview-route", params={
        "owner": rdr["token"], "rider_event_id": rider_event["id"], "driver_event_id": drv_event["id"],
    }).json()["contact"]
    assert (contact["car_make"], contact["car_model"], contact["car_color"], contact["car_plate"]) == (
        "Honda", "Civic", "Blue", "ABC123",
    )
    assert contact["photo_base64"] == "ZmFrZWltYWdlZGF0YQ=="
    # Unrated so far.
    assert contact["rating_avg"] is None and contact["rating_count"] == 0

    for o, e in [(drv, drv_event), (rdr, rider_event)]:
        client.delete(f"/events/{e['id']}", params={"owner": o["token"]})


def test_rider_rates_driver_after_confirmed_ride():
    """A rider rates their driver once accepted; the average surfaces on the
    driver's contact card; only the rider on that request can rate, and only
    once it's accepted."""
    drv = client.post("/signup", json={"username": f"rtd-{os.getpid()}", "password": "secret"}).json()
    r1 = client.post("/signup", json={"username": f"rt1-{os.getpid()}", "password": "secret"}).json()
    r2 = client.post("/signup", json={"username": f"rt2-{os.getpid()}", "password": "secret"}).json()
    drv_event = client.post("/events", json={
        "owner": drv["token"], "days": [], "trip": _me("driver", 37.7560, -122.4290, PARK, seats=3),
    }).json()
    e1 = client.post("/events", json={
        "owner": r1["token"], "days": [], "trip": _me("rider", 37.7585, -122.4280, PARK),
    }).json()
    e2 = client.post("/events", json={
        "owner": r2["token"], "days": [], "trip": _me("rider", 37.7570, -122.4275, PARK),
    }).json()

    # r1 isn't accepted yet -> can't rate.
    client.post("/requests", json={
        "owner": r1["token"], "rider_event_id": e1["id"], "driver_event_id": drv_event["id"],
    })
    req1 = client.get("/requests/incoming", params={"owner": drv["token"]}).json()["requests"][0]["id"]
    assert client.post(f"/requests/{req1}/rate", json={"owner": r1["token"], "stars": 5}).status_code == 400

    client.post(f"/requests/{req1}/respond", json={"owner": drv["token"], "decision": "accept"})

    # Bad input rejected; wrong rater rejected.
    assert client.post(f"/requests/{req1}/rate", json={"owner": r1["token"], "stars": 6}).status_code == 422
    assert client.post(f"/requests/{req1}/rate", json={"owner": r2["token"], "stars": 5}).status_code == 404

    # r1 rates 5 stars; it shows up as `my_rating` on their own event.
    assert client.post(f"/requests/{req1}/rate", json={"owner": r1["token"], "stars": 5}).status_code == 200
    r1_view = client.get("/events", params={"owner": r1["token"]}).json()["events"][0]
    assert r1_view["my_rating"] == 5

    # r2 also rides with this driver and rates 3 stars -> average is 4.0.
    client.post("/requests", json={
        "owner": r2["token"], "rider_event_id": e2["id"], "driver_event_id": drv_event["id"],
    })
    req2 = next(
        r for r in client.get("/requests/incoming", params={"owner": drv["token"]}).json()["requests"]
        if r["rider_event_id"] == e2["id"]
    )["id"]
    client.post(f"/requests/{req2}/respond", json={"owner": drv["token"], "decision": "accept"})
    client.post(f"/requests/{req2}/rate", json={"owner": r2["token"], "stars": 3})

    # Check the average via a THIRD rider's route preview against this driver.
    other = client.post("/signup", json={"username": f"rt3-{os.getpid()}", "password": "secret"}).json()
    e3 = client.post("/events", json={
        "owner": other["token"], "days": [], "trip": _me("rider", 37.7570, -122.4275, PARK),
    }).json()
    chosen = client.get("/preview-route", params={
        "owner": other["token"], "rider_event_id": e3["id"], "driver_event_id": drv_event["id"],
    }).json()
    assert chosen["contact"]["rating_avg"] == 4.0
    assert chosen["contact"]["rating_count"] == 2

    # Re-rating the same ride replaces the value, doesn't add a second rating.
    client.post(f"/requests/{req1}/rate", json={"owner": r1["token"], "stars": 1})
    chosen = client.get("/preview-route", params={
        "owner": other["token"], "rider_event_id": e3["id"], "driver_event_id": drv_event["id"],
    }).json()
    assert chosen["contact"]["rating_count"] == 2
    assert chosen["contact"]["rating_avg"] == 2.0  # (1 + 3) / 2

    for o, e in [(drv, drv_event), (r1, e1), (r2, e2), (other, e3)]:
        client.delete(f"/events/{e['id']}", params={"owner": o["token"]})


def test_recurrence_mismatch_blocks_requests():
    """A driver who only drives on days the one-time rider never travels never
    falls on the same day -> a direct request between them is rejected. The
    driver's recurrence is derived from the rider's actual (tomorrow's) weekday
    so this doesn't depend on what real day the suite happens to run — it used
    to hardcode Sun/Sat and broke every weekend."""
    # `_me` dates one-time events to tomorrow; app weekday convention is
    # 0=Sun..6=Sat. Pick three driver days that deliberately EXCLUDE it.
    tomorrow_dow = ((datetime.now() + timedelta(days=1)).weekday() + 1) % 7
    driver_days = sorted({(tomorrow_dow + off) % 7 for off in (1, 2, 3)})
    drv = client.post("/signup", json={"username": f"rec-d-{os.getpid()}", "password": "secret"}).json()
    drv_event = client.post("/events", json={
        "owner": drv["token"], "days": driver_days,
        "trip": _me("driver", 37.7560, -122.4290, PARK, seats=3),
    }).json()

    rider = client.post("/signup", json={"username": f"rec-r-{os.getpid()}", "password": "secret"}).json()
    rider_event = client.post("/events", json={
        "owner": rider["token"], "days": [],  # one-time, fixture date is a Tuesday
        "trip": _me("rider", 37.7570, -122.4275, PARK),
    }).json()

    r = client.post("/requests", json={
        "owner": rider["token"], "rider_event_id": rider_event["id"], "driver_event_id": drv_event["id"],
    })
    assert r.status_code == 409

    for o, e in [(drv, drv_event), (rider, rider_event)]:
        client.delete(f"/events/{e['id']}", params={"owner": o["token"]})


def test_recurring_trips_match_even_when_created_on_different_calendar_dates():
    """Two RECURRING events (same weekday set) created with different literal
    dates must still be feasible — the date a recurring event happened to be
    created on is meaningless (it repeats every week), but the matcher's
    feasibility check compares absolute datetimes. Without normalizing a
    recurring trip's date to a shared anchor (`db._normalize_recurring_trip`),
    these would spuriously fail to match just because the two users created
    their events on different real-world days, even though both recur on the
    exact same weekday at compatible times."""
    drv = client.post("/signup", json={"username": f"rdate-d-{os.getpid()}", "password": "secret"}).json()
    drv_trip = _me("driver", 37.7560, -122.4290, PARK, seats=3)
    drv_trip["pickup"] = {"earliest": "2026-07-01T07:30:00", "latest": "2026-07-01T07:50:00"}
    drv_trip["arrival"] = {"earliest": "2026-07-01T08:00:00", "latest": "2026-07-01T08:20:00"}
    drv_event = client.post("/events", json={
        "owner": drv["token"], "days": [3],  # every Wednesday
        "trip": drv_trip,
    }).json()

    rider = client.post("/signup", json={"username": f"rdate-r-{os.getpid()}", "password": "secret"}).json()
    rider_trip = _me("rider", 37.7570, -122.4275, PARK)
    # A full TWO WEEKS later than the driver's creation date — same weekday
    # and compatible times, but a wildly different absolute timestamp.
    rider_trip["pickup"] = {"earliest": "2026-07-15T07:35:00", "latest": "2026-07-15T07:50:00"}
    rider_trip["arrival"] = {"earliest": "2026-07-15T08:05:00", "latest": "2026-07-15T08:20:00"}
    rider_event = client.post("/events", json={
        "owner": rider["token"], "days": [3],  # every Wednesday too
        "trip": rider_trip,
    }).json()

    r = client.post("/requests", json={
        "owner": rider["token"], "rider_event_id": rider_event["id"], "driver_event_id": drv_event["id"],
    })
    assert r.status_code == 200
    req_id = client.get("/requests/incoming", params={"owner": drv["token"]}).json()["requests"][0]["id"]
    assert client.post(f"/requests/{req_id}/respond",
                       json={"owner": drv["token"], "decision": "accept"}).status_code == 200

    drv_now = client.get("/events", params={"owner": drv["token"]}).json()["events"][0]
    assert drv_now["matched"] is True
    assert [r["family"] for r in drv_now["your_carpool"]["riders"]] == [rider["username"]]

    for o, e in [(drv, drv_event), (rider, rider_event)]:
        client.delete(f"/events/{e['id']}", params={"owner": o["token"]})


def test_invite_code_redeem_creates_and_auto_accepts_a_rider_request():
    """A driver's code, redeemed by a rider, creates a rider-initiated request
    and immediately ACCEPTS it (no separate driver decision needed — the
    driver already agreed by sharing the code). Only drivers' codes are
    redeemable."""
    drv = client.post("/signup", json={"username": f"inv-d-{os.getpid()}", "password": "secret"}).json()
    drv_event = client.post("/events", json={
        "owner": drv["token"], "days": [],
        "trip": _me("driver", 37.7560, -122.4290, PARK, seats=3),
    }).json()
    code = drv_event["invite_code"]

    rider = client.post("/signup", json={"username": f"inv-r-{os.getpid()}", "password": "secret"}).json()
    rider_event = client.post("/events", json={
        "owner": rider["token"], "days": [], "trip": _me("rider", 37.7570, -122.4275, PARK),
    }).json()

    r = client.post("/invite/redeem", json={
        "owner": rider["token"], "code": code, "my_event_id": rider_event["id"],
    })
    assert r.status_code == 200
    body = r.json()
    assert body["driver_event_id"] == drv_event["id"]
    assert body["rider_event_id"] == rider_event["id"]
    assert body["accepted"] is True

    # Already accepted — nothing left in the driver's PENDING inbox, and the
    # rider's event reads as confirmed, not "waiting."
    incoming = client.get("/requests/incoming", params={"owner": drv["token"]}).json()["requests"]
    assert not any(req["id"] == body["request_id"] for req in incoming)
    rider_now = client.get("/events", params={"owner": rider["token"]}).json()["events"][0]
    assert rider_now["request_status"] == "accepted"
    drv_now = client.get("/events", params={"owner": drv["token"]}).json()["events"][0]
    assert rider_event["id"] in drv_now["accepted_request_ids"]

    # A second, lowercase-and-spaced redemption of the same code by a different
    # rider also works (codes are case/whitespace insensitive) and also auto-accepts.
    rider2 = client.post("/signup", json={"username": f"inv-r2-{os.getpid()}", "password": "secret"}).json()
    rider2_event = client.post("/events", json={
        "owner": rider2["token"], "days": [], "trip": _me("rider", 37.7565, -122.4280, PARK),
    }).json()
    r2 = client.post("/invite/redeem", json={
        "owner": rider2["token"], "code": f"  {code.lower()}  ", "my_event_id": rider2_event["id"],
    })
    assert r2.status_code == 200
    assert r2.json()["accepted"] is True

    for o, e in [(drv, drv_event), (rider, rider_event), (rider2, rider2_event)]:
        client.delete(f"/events/{e['id']}", params={"owner": o["token"]})


def test_invite_redeem_respects_auto_accept_preference():
    """A driver who's turned OFF auto_accept_invites gets a normal PENDING
    request from a code redemption instead of an immediate accept — same
    preference default (True) as the always-on legacy behavior when unset."""
    drv = client.post("/signup", json={"username": f"inv-pref-d-{os.getpid()}", "password": "secret"}).json()
    prof = client.get("/profile", params={"owner": drv["token"]}).json()
    assert prof["auto_accept_invites"] is True  # default for every account, set or not

    client.put("/profile", json={"owner": drv["token"], "auto_accept_invites": False})
    assert client.get("/profile", params={"owner": drv["token"]}).json()["auto_accept_invites"] is False

    drv_event = client.post("/events", json={
        "owner": drv["token"], "days": [],
        "trip": _me("driver", 37.7560, -122.4290, PARK, seats=3),
    }).json()
    code = drv_event["invite_code"]
    rider = client.post("/signup", json={"username": f"inv-pref-r-{os.getpid()}", "password": "secret"}).json()
    rider_event = client.post("/events", json={
        "owner": rider["token"], "days": [], "trip": _me("rider", 37.7570, -122.4275, PARK),
    }).json()

    r = client.post("/invite/redeem", json={
        "owner": rider["token"], "code": code, "my_event_id": rider_event["id"],
    })
    assert r.status_code == 200
    assert r.json()["accepted"] is False

    # It's a normal pending request in the driver's inbox now, not an
    # already-settled one.
    incoming = client.get("/requests/incoming", params={"owner": drv["token"]}).json()["requests"]
    assert len(incoming) == 1
    assert incoming[0]["rider_username"] == rider["username"]
    rider_now = client.get("/events", params={"owner": rider["token"]}).json()["events"][0]
    assert rider_now["request_status"] == "pending"

    client.delete(f"/events/{drv_event['id']}", params={"owner": drv["token"]})
    client.delete(f"/events/{rider_event['id']}", params={"owner": rider["token"]})


def test_invite_preview_shows_trip_without_redeeming():
    """GET /invite/preview returns the driver's trip/days WITHOUT creating a
    request — used to prefill a new rider event correctly."""
    drv = client.post("/signup", json={"username": f"prev-d-{os.getpid()}", "password": "secret"}).json()
    drv_event = client.post("/events", json={
        "owner": drv["token"], "days": [1, 3, 5],
        "trip": _me("driver", 37.7560, -122.4290, PARK, seats=3),
    }).json()
    code = drv_event["invite_code"]
    rider = client.post("/signup", json={"username": f"prev-r-{os.getpid()}", "password": "secret"}).json()

    preview = client.get("/invite/preview", params={"code": code, "owner": rider["token"]})
    assert preview.status_code == 200
    body = preview.json()
    assert body["driver_username"] == drv["username"]
    assert body["days"] == [1, 3, 5]
    assert body["trip"]["destination"]["label"] == PARK["label"]
    # No riders confirmed yet -> no real multi-stop carpool to preview, but
    # the driver's own solo route + contact card (photo/avatar) still show —
    # their trip is real regardless of riders, so a freshly-shared code
    # isn't a dead end with nothing to look at.
    assert body["preview_carpool"] is None
    assert body["solo_route"] is not None
    assert any(c["username"] == drv["username"] for c in body["contacts"])

    # No request was created by just previewing.
    assert client.get("/requests/incoming", params={"owner": drv["token"]}).json()["requests"] == []

    assert client.get("/invite/preview", params={"code": "ZZZZZZ", "owner": rider["token"]}).status_code == 404

    # Previewing your OWN code is rejected right here — before any prefilled
    # form gets built — not only later at redeem time.
    assert client.get("/invite/preview", params={"code": code, "owner": drv["token"]}).status_code == 400

    # Once a rider redeems, a SECOND redeemer previewing the same code sees
    # the first rider's actual route/car — the real itinerary they'd be
    # joining, not just destination/time text.
    rider2 = client.post("/signup", json={"username": f"prev-r2-{os.getpid()}", "password": "secret"}).json()
    # Real redemption flow prefills the new rider event from the driver's OWN
    # trip (via this same preview) so it actually lines up — an arbitrary
    # pickup/arrival window of the rider's own choosing could easily be
    # infeasible alongside the driver's, which would make `preview_carpool`
    # correctly (but unhelpfully, for this test) come back empty.
    r2_trip = dict(body["trip"])
    r2_trip.update(id="me", role="rider", origin={"lat": 37.7570, "lng": -122.4275, "label": "Home"})
    r2_event = client.post("/events", json={
        "owner": rider2["token"], "days": [1, 3, 5], "trip": r2_trip,
    }).json()
    client.post("/invite/redeem", json={
        "owner": rider2["token"], "code": code, "my_event_id": r2_event["id"],
    })
    rider3 = client.post("/signup", json={"username": f"prev-r3-{os.getpid()}", "password": "secret"}).json()
    preview2 = client.get("/invite/preview", params={"code": code, "owner": rider3["token"]}).json()
    assert preview2["preview_carpool"] is not None
    assert any(r["family"] == rider2["username"] for r in preview2["preview_carpool"]["riders"])

    client.delete(f"/events/{drv_event['id']}", params={"owner": drv["token"]})
    client.delete(f"/events/{r2_event['id']}", params={"owner": rider2["token"]})


def test_invite_route_preview_shows_real_combined_route_before_redeeming():
    """GET /invite/route-preview computes the ACTUAL combined route/itinerary
    a redeemer would get, from their chosen home, before the rider event is
    even created — so the Confirm screen can show a real route instead of a
    generic solo commute."""
    drv = client.post("/signup", json={"username": f"rprev-d-{os.getpid()}", "password": "secret"}).json()
    drv_event = client.post("/events", json={
        "owner": drv["token"], "days": [],
        "trip": _me("driver", 37.7560, -122.4290, PARK, seats=3),
    }).json()
    code = drv_event["invite_code"]
    rider = client.post("/signup", json={"username": f"rprev-r-{os.getpid()}", "password": "secret"}).json()

    resp = client.get("/invite/route-preview", params={
        "code": code, "owner": rider["token"], "home_lat": 37.7570, "home_lng": -122.4275,
        "home_label": "My Home", "seats": 1, "share_ok": True,
    })
    assert resp.status_code == 200
    body = resp.json()
    assert body["feasible"] is True
    assert body["carpool"] is not None
    assert body["carpool"]["driver"]["family"] == drv["username"]
    assert len(body["carpool"]["timeline"]) > 0
    assert any(c["username"] == drv["username"] for c in body["contacts"])

    # No rider event or request was created by just previewing.
    assert client.get("/requests/incoming", params={"owner": drv["token"]}).json()["requests"] == []

    # Invalid/own-code/non-driver-code guards mirror /invite/preview.
    assert client.get("/invite/route-preview", params={
        "code": "ZZZZZZ", "owner": rider["token"], "home_lat": 37.75, "home_lng": -122.42,
    }).status_code == 404
    assert client.get("/invite/route-preview", params={
        "code": code, "owner": drv["token"], "home_lat": 37.75, "home_lng": -122.42,
    }).status_code == 400

    client.delete(f"/events/{drv_event['id']}", params={"owner": drv["token"]})


def test_invite_code_rejects_invalid_own_code_and_non_driver_codes():
    drv = client.post("/signup", json={"username": f"inv-bad-d-{os.getpid()}", "password": "secret"}).json()
    drv_event = client.post("/events", json={
        "owner": drv["token"], "days": [],
        "trip": _me("driver", 37.7560, -122.4290, PARK, seats=3),
    }).json()
    rider = client.post("/signup", json={"username": f"inv-bad-r-{os.getpid()}", "password": "secret"}).json()
    rider_event = client.post("/events", json={
        "owner": rider["token"], "days": [], "trip": _me("rider", 37.7585, -122.4280, PARK),
    }).json()

    # Unknown code -> 404.
    assert client.post("/invite/redeem", json={
        "owner": rider["token"], "code": "ZZZZZZ", "my_event_id": rider_event["id"],
    }).status_code == 404

    # Redeeming your own code -> 400.
    assert client.post("/invite/redeem", json={
        "owner": drv["token"], "code": drv_event["invite_code"], "my_event_id": drv_event["id"],
    }).status_code == 400

    # A rider's code can't be redeemed (only drivers share codes) -> 400.
    assert client.post("/invite/redeem", json={
        "owner": drv["token"], "code": rider_event["invite_code"], "my_event_id": drv_event["id"],
    }).status_code == 400

    # A driver redeeming with a DRIVER event (not a rider event) -> 400.
    drv2 = client.post("/signup", json={"username": f"inv-bad-d2-{os.getpid()}", "password": "secret"}).json()
    drv2_event = client.post("/events", json={
        "owner": drv2["token"], "days": [], "trip": _me("driver", 37.7560, -122.4290, PARK, seats=3),
    }).json()
    assert client.post("/invite/redeem", json={
        "owner": drv2["token"], "code": drv_event["invite_code"], "my_event_id": drv2_event["id"],
    }).status_code == 400

    for o, e in [(drv, drv_event), (rider, rider_event), (drv2, drv2_event)]:
        client.delete(f"/events/{e['id']}", params={"owner": o["token"]})


def test_redeem_is_rejected_when_the_rider_does_not_fit_the_driver_car():
    """Redeeming auto-accepts, so an infeasible join (the redeemer's own
    window can't be worked into the driver's route) must be refused up front
    (409) — never auto-accepted into a car the matcher then silently drops
    them from, which used to leave them staring at the driver's OTHER rider
    as if it were their own ride."""
    drv = client.post("/signup", json={"username": f"redeemfit-d-{os.getpid()}", "password": "secret"}).json()
    drv_event = client.post("/events", json={
        "owner": drv["token"], "days": [],
        "trip": _me("driver", 37.7560, -122.4290, PARK, seats=3),
    }).json()
    code = drv_event["invite_code"]
    rider = client.post("/signup", json={"username": f"redeemfit-r-{os.getpid()}", "password": "secret"}).json()
    # A rider event whose arrival window ENDS before the driver could ever get
    # them to the destination — genuinely infeasible alongside this driver.
    d = (datetime.now() + timedelta(days=1)).strftime("%Y-%m-%d")
    bad_trip = {
        "id": "me", "family": "You", "role": "rider",
        "origin": {"lat": 37.7000, "lng": -122.5100, "label": "Far Home"},
        "destination": PARK,
        "pickup": {"earliest": f"{d}T07:30:00", "latest": f"{d}T07:31:00"},
        "arrival": {"earliest": f"{d}T07:32:00", "latest": f"{d}T07:33:00"},
        "seats": 1,
    }
    rider_event = client.post("/events", json={
        "owner": rider["token"], "days": [], "trip": bad_trip,
    }).json()
    resp = client.post("/invite/redeem", json={
        "owner": rider["token"], "code": code, "my_event_id": rider_event["id"],
    })
    assert resp.status_code == 409
    # Nothing was accepted — the driver has no pending/accepted request from this.
    assert client.get("/requests/incoming", params={"owner": drv["token"]}).json()["requests"] == []
    # And a feasible rider CAN still redeem the same code.
    good = client.post("/signup", json={"username": f"redeemfit-g-{os.getpid()}", "password": "secret"}).json()
    good_event = client.post("/events", json={
        "owner": good["token"], "days": [], "trip": _me("rider", 37.7570, -122.4275, PARK, seats=1),
    }).json()
    ok = client.post("/invite/redeem", json={
        "owner": good["token"], "code": code, "my_event_id": good_event["id"],
    })
    assert ok.status_code == 200
    assert ok.json()["accepted"] is True

    client.delete(f"/events/{drv_event['id']}", params={"owner": drv["token"]})
    client.delete(f"/events/{rider_event['id']}", params={"owner": rider["token"]})
    client.delete(f"/events/{good_event['id']}", params={"owner": good["token"]})


def test_every_event_gets_a_code_and_redemption_shows_up_for_the_owner():
    """Every event gets an invite code; redeeming it surfaces on the owner's
    event as `invite_redeemed_by`, and (since redeeming auto-accepts) the
    rider is immediately confirmed in the driver's carpool."""
    drv = client.post("/signup", json={"username": f"code-d-{os.getpid()}", "password": "secret"}).json()
    drv_event = client.post("/events", json={
        "owner": drv["token"], "days": [],
        "trip": _me("driver", 37.7560, -122.4290, PARK, seats=3),
    }).json()
    assert drv_event["invite_code"] and len(drv_event["invite_code"]) == 6
    assert drv_event["invite_redeemed_by"] == []

    rider = client.post("/signup", json={"username": f"code-r-{os.getpid()}", "password": "secret"}).json()
    rider_event = client.post("/events", json={
        "owner": rider["token"], "days": [], "trip": _me("rider", 37.7570, -122.4275, PARK),
    }).json()
    redeem = client.post("/invite/redeem", json={
        "owner": rider["token"], "code": drv_event["invite_code"], "my_event_id": rider_event["id"],
    })
    assert redeem.status_code == 200

    refreshed = client.get(f"/events", params={"owner": drv["token"]}).json()["events"][0]
    assert refreshed["invite_redeemed_by"] == [rider["username"]]

    # The rider is already confirmed — no pending ask to show.
    rider_refreshed = client.get(f"/events", params={"owner": rider["token"]}).json()["events"][0]
    assert rider_refreshed["request_status"] == "accepted"
    assert any(r["id"] == rider_event["id"] for r in rider_refreshed["your_carpool"]["riders"])

    for o, e in [(drv, drv_event), (rider, rider_event)]:
        client.delete(f"/events/{e['id']}", params={"owner": o["token"]})


def test_business_rule_violation_is_rejected_422():
    """A Trip-level validator (arrival before pickup) surfaces as a 422 —
    checked via POST /events, since that's the only endpoint left that
    accepts a raw Trip body straight from the client."""
    owner = client.post("/signup", json={"username": f"badtrip-{os.getpid()}", "password": "secret"}).json()
    bad = _me("driver", 37.7560, -122.4290, PARK)
    # Force arrival window entirely before the pickup window.
    bad["arrival"] = {"earliest": "2026-06-23T06:00:00", "latest": "2026-06-23T06:10:00"}
    r = client.post("/events", json={"owner": owner["token"], "days": [], "trip": bad})
    assert r.status_code == 422


def test_mark_ride_as_done_is_local_and_does_not_touch_the_other_party():
    """Marking your own event done is a per-owner, local action — it doesn't
    cancel anything, and the OTHER party's own event is completely
    unaffected (no shared carpool object; each side has its own event row)."""
    drv = client.post("/signup", json={"username": f"done-d-{os.getpid()}", "password": "secret"}).json()
    rdr = client.post("/signup", json={"username": f"done-r-{os.getpid()}", "password": "secret"}).json()
    drv_event = client.post("/events", json={
        "owner": drv["token"], "days": [],
        "trip": _me("driver", 37.7560, -122.4290, PARK, seats=3),
    }).json()
    assert drv_event["completed_early"] is False

    # A stranger can't mark someone else's event done.
    assert client.post(f"/events/{drv_event['id']}/complete", json={"owner": rdr["token"]}).status_code == 404
    # A made-up event id likewise 404s.
    assert client.post("/events/not-a-real-id/complete", json={"owner": drv["token"]}).status_code == 404

    ok = client.post(f"/events/{drv_event['id']}/complete", json={"owner": drv["token"]})
    assert ok.status_code == 200
    drv_now = client.get("/events", params={"owner": drv["token"]}).json()["events"][0]
    assert drv_now["completed_early"] is True

    client.delete(f"/events/{drv_event['id']}", params={"owner": drv["token"]})


def test_declined_request_cannot_be_re_accepted_bypassing_feasibility():
    """A request only moves pending -> accepted. Once declined (or cancelled),
    a stale/duplicate "accept" must be rejected rather than silently flipping
    it back to accepted — which would bypass the feasibility re-check (that
    check is scoped to the pending->accepted transition) and could overfill
    the car or resurrect a ghost match."""
    drv = client.post("/signup", json={"username": f"reaccept-d-{os.getpid()}", "password": "secret"}).json()
    rdr = client.post("/signup", json={"username": f"reaccept-r-{os.getpid()}", "password": "secret"}).json()
    drv_event = client.post("/events", json={
        "owner": drv["token"], "days": [],
        "trip": _me("driver", 37.7560, -122.4290, PARK, seats=3),
    }).json()
    rider_event = client.post("/events", json={
        "owner": rdr["token"], "days": [], "trip": _me("rider", 37.7570, -122.4275, PARK),
    }).json()
    client.post("/requests", json={
        "owner": rdr["token"], "rider_event_id": rider_event["id"], "driver_event_id": drv_event["id"],
    })
    req_id = client.get("/requests/incoming", params={"owner": drv["token"]}).json()["requests"][0]["id"]

    # Driver declines.
    assert client.post(f"/requests/{req_id}/respond",
                       json={"owner": drv["token"], "decision": "decline"}).status_code == 200

    # A stale/second "accept" on the now-declined request is rejected, not
    # silently flipped back to accepted.
    resp = client.post(f"/requests/{req_id}/respond", json={"owner": drv["token"], "decision": "accept"})
    assert resp.status_code == 409

    # The rider still has no confirmed ride.
    rider_now = client.get("/events", params={"owner": rdr["token"]}).json()["events"][0]
    assert rider_now["request_status"] != "accepted"

    client.delete(f"/events/{drv_event['id']}", params={"owner": drv["token"]})
    client.delete(f"/events/{rider_event['id']}", params={"owner": rdr["token"]})


def test_avatar_emoji_length_is_capped():
    """A backstop against a client storing a huge avatar_emoji string that
    would bloat every response the profile appears in (the real XSS defense
    is esc() in the map WebView; this just bounds the size)."""
    u = client.post("/signup", json={"username": f"avatarcap-{os.getpid()}", "password": "secret"}).json()
    ok = client.put("/profile", json={"owner": u["token"], "avatar_emoji": "😎"})
    assert ok.status_code == 200
    assert ok.json()["avatar_emoji"] == "😎"
    too_long = client.put("/profile", json={"owner": u["token"], "avatar_emoji": "x" * 100})
    assert too_long.status_code == 422


def test_marking_done_auto_declines_a_still_pending_request():
    """Reproduces a real ghost-match bug: a driver marks their event done
    while a rider's request is still PENDING (never accepted). The pending
    request must not survive as an actionable "accept me" — it gets
    auto-cancelled, since accepting it later would create an "accepted"
    request pointing at a driver event that's already moved to History
    (the rider would show as having a confirmed ride the driver's own event
    no longer reflects at all)."""
    drv = client.post("/signup", json={"username": f"donepend-d-{os.getpid()}", "password": "secret"}).json()
    rdr = client.post("/signup", json={"username": f"donepend-r-{os.getpid()}", "password": "secret"}).json()
    drv_event = client.post("/events", json={
        "owner": drv["token"], "days": [],
        "trip": _me("driver", 37.7560, -122.4290, PARK, seats=3),
    }).json()
    rider_event = client.post("/events", json={
        "owner": rdr["token"], "days": [], "trip": _me("rider", 37.7570, -122.4275, PARK),
    }).json()
    client.post("/requests", json={
        "owner": rdr["token"], "rider_event_id": rider_event["id"], "driver_event_id": drv_event["id"],
    })
    req_id = client.get("/requests/incoming", params={"owner": drv["token"]}).json()["requests"][0]["id"]

    # Driver marks their event done WITHOUT ever accepting the pending request.
    assert client.post(f"/events/{drv_event['id']}/complete", json={"owner": drv["token"]}).status_code == 200

    # The request is no longer pending — it's been auto-declined.
    incoming_after = client.get("/requests/incoming", params={"owner": drv["token"]}).json()["requests"]
    assert not any(r["id"] == req_id for r in incoming_after)

    # Trying to accept it now (e.g. a stale client that already had it
    # loaded) is rejected outright — the completed_early guard fires before
    # ever looking at the row's (already-cancelled) status — never silently
    # "succeeds" into a ghost match.
    resp = client.post(f"/requests/{req_id}/respond", json={"owner": drv["token"], "decision": "accept"})
    assert resp.status_code == 409

    rider_now = client.get("/events", params={"owner": rdr["token"]}).json()["events"][0]
    assert rider_now["request_status"] != "accepted"

    client.delete(f"/events/{drv_event['id']}", params={"owner": drv["token"]})
    client.delete(f"/events/{rider_event['id']}", params={"owner": rdr["token"]})


def test_accept_rejected_once_either_side_already_marked_done():
    """Direct test of the accept-time guard: even if a pending request
    somehow survives (e.g. it was created in the same instant the event was
    marked done), accepting it once either linked event is completed_early
    is rejected rather than producing an accepted request with no real ride
    behind it on the done side."""
    drv = client.post("/signup", json={"username": f"lateaccept-d-{os.getpid()}", "password": "secret"}).json()
    rdr = client.post("/signup", json={"username": f"lateaccept-r-{os.getpid()}", "password": "secret"}).json()
    drv_event = client.post("/events", json={
        "owner": drv["token"], "days": [],
        "trip": _me("driver", 37.7560, -122.4290, PARK, seats=3),
    }).json()
    rider_event = client.post("/events", json={
        "owner": rdr["token"], "days": [], "trip": _me("rider", 37.7570, -122.4275, PARK),
    }).json()
    client.post("/requests", json={
        "owner": rdr["token"], "rider_event_id": rider_event["id"], "driver_event_id": drv_event["id"],
    })
    req_id = client.get("/requests/incoming", params={"owner": drv["token"]}).json()["requests"][0]["id"]

    # Mark the RIDER's own event done (not the driver's) — the guard checks
    # both sides, not just the one initiating the accept.
    assert client.post(f"/events/{rider_event['id']}/complete", json={"owner": rdr["token"]}).status_code == 200
    # That also auto-declines the request, so force it back to pending to
    # isolate the accept-time guard itself (rather than re-testing the
    # auto-decline path covered above).
    from app import db as _db
    conn = _db._connect()
    conn.execute("UPDATE requests SET status='pending' WHERE id=?", (req_id,))
    conn.commit()
    conn.close()

    resp = client.post(f"/requests/{req_id}/respond", json={"owner": drv["token"], "decision": "accept"})
    assert resp.status_code == 409

    client.delete(f"/events/{drv_event['id']}", params={"owner": drv["token"]})
    client.delete(f"/events/{rider_event['id']}", params={"owner": rdr["token"]})


def test_done_confirmation_is_per_ride_never_a_group_cascade():
    """A driver with TWO accepted riders marks their own event done. Both
    riders get a "done?" prompt independently. One rider confirming (marking
    THEIR OWN event done) must not affect the driver's event, the other
    rider's event, or clear the other rider's own prompt — the core safety
    property: no single confirmation can end the ride for the group."""
    drv = client.post("/signup", json={"username": f"doneconf-d-{os.getpid()}", "password": "secret"}).json()
    drv_event = client.post("/events", json={
        "owner": drv["token"], "days": [],
        "trip": _me("driver", 37.7560, -122.4290, PARK, seats=3),
    }).json()
    rdr1 = client.post("/signup", json={"username": f"doneconf-r1-{os.getpid()}", "password": "secret"}).json()
    r1_event = client.post("/events", json={
        "owner": rdr1["token"], "days": [], "trip": _me("rider", 37.7570, -122.4275, PARK),
    }).json()
    rdr2 = client.post("/signup", json={"username": f"doneconf-r2-{os.getpid()}", "password": "secret"}).json()
    r2_event = client.post("/events", json={
        "owner": rdr2["token"], "days": [], "trip": _me("rider", 37.7575, -122.4270, PARK),
    }).json()
    for rdr, r_event in [(rdr1, r1_event), (rdr2, r2_event)]:
        client.post("/requests", json={
            "owner": rdr["token"], "rider_event_id": r_event["id"], "driver_event_id": drv_event["id"],
        })
    incoming = client.get("/requests/incoming", params={"owner": drv["token"]}).json()["requests"]
    for r in incoming:
        client.post(f"/requests/{r['id']}/respond", json={"owner": drv["token"], "decision": "accept"})

    # Nobody has anything to confirm yet.
    assert client.get("/requests/done-confirmations", params={"owner": rdr1["token"]}).json() == []
    assert client.get("/requests/done-confirmations", params={"owner": rdr2["token"]}).json() == []

    # Driver marks their own ride done.
    client.post(f"/events/{drv_event['id']}/complete", json={"owner": drv["token"]})

    # Both riders independently see a prompt now.
    conf1 = client.get("/requests/done-confirmations", params={"owner": rdr1["token"]}).json()
    conf2 = client.get("/requests/done-confirmations", params={"owner": rdr2["token"]}).json()
    assert len(conf1) == 1 and conf1[0]["counterpart_username"] == drv["username"]
    assert len(conf2) == 1 and conf2[0]["counterpart_username"] == drv["username"]

    # Rider 1 confirms (marks THEIR OWN event done).
    client.post(f"/events/{conf1[0]['my_event_id']}/complete", json={"owner": rdr1["token"]})

    # Rider 1's own event is now done; rider 2's is UNTOUCHED, and rider 2's
    # own prompt is still there (rider 1 confirming didn't clear it).
    r1_now = client.get("/events", params={"owner": rdr1["token"]}).json()["events"][0]
    r2_now = client.get("/events", params={"owner": rdr2["token"]}).json()["events"][0]
    assert r1_now["completed_early"] is True
    assert r2_now["completed_early"] is False
    assert client.get("/requests/done-confirmations", params={"owner": rdr2["token"]}).json() == conf2
    # Rider 1's own prompt is gone now that they've acted on it.
    assert client.get("/requests/done-confirmations", params={"owner": rdr1["token"]}).json() == []

    # The driver's own event and car are unaffected by either rider's action.
    drv_now = client.get("/events", params={"owner": drv["token"]}).json()["events"][0]
    assert drv_now["completed_early"] is True  # their own action, from earlier
    assert len(drv_now["your_carpool"]["riders"]) == 2  # neither rider was dropped

    # Rider 2 dismisses instead of confirming — also purely local.
    dismiss = client.post(f"/requests/{conf2[0]['request_id']}/dismiss-done-notice", json={"owner": rdr2["token"]})
    assert dismiss.status_code == 200
    assert client.get("/requests/done-confirmations", params={"owner": rdr2["token"]}).json() == []
    r2_after_dismiss = client.get("/events", params={"owner": rdr2["token"]}).json()["events"][0]
    assert r2_after_dismiss["completed_early"] is False  # dismissing != marking done

    for o, e in [(drv, drv_event), (rdr1, r1_event), (rdr2, r2_event)]:
        client.delete(f"/events/{e['id']}", params={"owner": o["token"]})


def test_editing_a_confirmed_event_notifies_the_counterpart():
    """Editing your own event (e.g. changing seats) flags the linked
    accepted request so the counterpart gets an "this ride changed" notice —
    never the other direction (editing doesn't notify yourself), and
    dismissing clears it without touching either side's actual event."""
    drv = client.post("/signup", json={"username": f"editnotif-d-{os.getpid()}", "password": "secret"}).json()
    drv_event = client.post("/events", json={
        "owner": drv["token"], "days": [],
        "trip": _me("driver", 37.7560, -122.4290, PARK, seats=3),
    }).json()
    rdr = client.post("/signup", json={"username": f"editnotif-r-{os.getpid()}", "password": "secret"}).json()
    rider_event = client.post("/events", json={
        "owner": rdr["token"], "days": [], "trip": _me("rider", 37.7570, -122.4275, PARK),
    }).json()
    client.post("/requests", json={
        "owner": rdr["token"], "rider_event_id": rider_event["id"], "driver_event_id": drv_event["id"],
    })
    req_id = client.get("/requests/incoming", params={"owner": drv["token"]}).json()["requests"][0]["id"]
    client.post(f"/requests/{req_id}/respond", json={"owner": drv["token"], "decision": "accept"})

    # No notice yet — nothing has been edited.
    assert client.get("/requests/edit-notices", params={"owner": rdr["token"]}).json() == []

    # Driver edits their own event (fewer seats).
    new_trip = _me("driver", 37.7560, -122.4290, PARK, seats=1)
    client.put(f"/events/{drv_event['id']}", json={"owner": drv["token"], "days": [], "trip": new_trip})

    # The RIDER gets notified; the driver (who made the edit) does not.
    rider_notices = client.get("/requests/edit-notices", params={"owner": rdr["token"]}).json()
    assert len(rider_notices) == 1
    assert rider_notices[0]["counterpart_username"] == drv["username"]
    assert rider_notices[0]["my_event_id"] == rider_event["id"]
    assert client.get("/requests/edit-notices", params={"owner": drv["token"]}).json() == []

    # Dismissing clears it without touching either event.
    dismiss = client.post(f"/requests/{req_id}/dismiss-edit-notice", json={"owner": rdr["token"]})
    assert dismiss.status_code == 200
    assert client.get("/requests/edit-notices", params={"owner": rdr["token"]}).json() == []
    rider_after = client.get("/events", params={"owner": rdr["token"]}).json()["events"][0]
    assert rider_after["your_carpool"]["driver"]["seats"] == 1  # the actual edit is still live

    client.delete(f"/events/{drv_event['id']}", params={"owner": drv["token"]})
    client.delete(f"/events/{rider_event['id']}", params={"owner": rdr["token"]})


def test_riders_cannot_edit_their_own_event():
    """Editing is driver-only now — a rider's PUT /events/{id} is rejected
    outright (403), regardless of whether they have any active request."""
    rdr = client.post("/signup", json={"username": f"noedit-r-{os.getpid()}", "password": "secret"}).json()
    rider_event = client.post("/events", json={
        "owner": rdr["token"], "days": [], "trip": _me("rider", 37.7570, -122.4275, PARK, seats=1),
    }).json()
    edited = _me("rider", 37.7570, -122.4275, PARK, seats=2)
    resp = client.put(f"/events/{rider_event['id']}", json={"owner": rdr["token"], "days": [], "trip": edited})
    assert resp.status_code == 403
    client.delete(f"/events/{rider_event['id']}", params={"owner": rdr["token"]})


def test_driver_edit_is_rejected_if_it_would_break_an_accepted_rider():
    """Driver has 3 seats and one accepted rider. Any edit that the accepted
    rider can no longer actually make with — fewer seats, a shifted time
    window, or a different destination — must be rejected (409), not
    silently saved and leave the rider stranded with no error anywhere. An
    edit that doesn't touch anything the rider relies on still goes through."""
    drv = client.post("/signup", json={"username": f"editcap-d-{os.getpid()}", "password": "secret"}).json()
    drv_event = client.post("/events", json={
        "owner": drv["token"], "days": [],
        "trip": _me("driver", 37.7560, -122.4290, PARK, seats=3),
    }).json()
    rdr = client.post("/signup", json={"username": f"editcap-r-{os.getpid()}", "password": "secret"}).json()
    rider_event = client.post("/events", json={
        "owner": rdr["token"], "days": [], "trip": _me("rider", 37.7570, -122.4275, PARK, seats=2),
    }).json()
    client.post("/requests", json={
        "owner": rdr["token"], "rider_event_id": rider_event["id"], "driver_event_id": drv_event["id"],
    })
    req_id = client.get("/requests/incoming", params={"owner": drv["token"]}).json()["requests"][0]["id"]
    client.post(f"/requests/{req_id}/respond", json={"owner": drv["token"], "decision": "accept"})

    # Shrink seats below the already-accepted rider's party of 2 — rejected.
    shrunk_trip = _me("driver", 37.7560, -122.4290, PARK, seats=1)
    shrink = client.put(f"/events/{drv_event['id']}", json={"owner": drv["token"], "days": [], "trip": shrunk_trip})
    assert shrink.status_code == 409
    drv_now = client.get("/events", params={"owner": drv["token"]}).json()["events"][0]
    assert drv_now["trip"]["seats"] == 3  # rejected edit didn't partially apply

    # Move the destination somewhere the accepted rider isn't headed — rejected.
    moved_trip = _me("driver", 37.7560, -122.4290, SCHOOL, seats=3)
    moved = client.put(f"/events/{drv_event['id']}", json={"owner": drv["token"], "days": [], "trip": moved_trip})
    assert moved.status_code == 409

    # An edit that keeps everything the rider relies on intact still saves —
    # e.g. just adjusting the driver's own share_ok/title has no bearing on
    # the accepted rider's fit.
    fine_trip = _me("driver", 37.7560, -122.4290, PARK, seats=3)
    fine_trip["title"] = "Carpool to the park"
    fine = client.put(f"/events/{drv_event['id']}", json={"owner": drv["token"], "days": [], "trip": fine_trip})
    assert fine.status_code == 200

    client.delete(f"/events/{drv_event['id']}", params={"owner": drv["token"]})
    client.delete(f"/events/{rider_event['id']}", params={"owner": rdr["token"]})


def test_route_between_arbitrary_points_needs_no_saved_event():
    """/route-between computes a route for two raw coordinates — used by the
    new-event form's Confirm/Review screen, before the event is even saved."""
    r = client.get("/route-between", params={
        "o_lat": 37.7749, "o_lng": -122.4194, "d_lat": 37.7849, "d_lng": -122.4094,
    })
    assert r.status_code == 200
    body = r.json()
    assert "geometry" in body and "duration_minutes" in body
