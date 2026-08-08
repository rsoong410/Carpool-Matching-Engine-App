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


# Real destinations, used throughout as stable, geocodable places.
SCHOOL = {"lat": 37.76352, "lng": -122.42941, "label": "Everett Middle School"}
PARK = {"lat": 37.75972, "lng": -122.42713, "label": "Mission Dolores Park"}


def test_profile_fields_round_trip():
    """Name/age/car details/photo round-trip through PUT/GET /profile —
    the contact surface every carpool-mate sees."""
    u = client.post("/signup", json={"username": f"prof-{os.getpid()}", "password": "secret"}).json()
    upd = client.put("/profile", json={
        "owner": u["token"], "first_name": "Pat", "last_name": "Nguyen", "age": 41,
        "phone": "555-0101", "car_make": "Honda", "car_model": "Civic",
        "car_color": "Blue", "car_plate": "ABC123", "photo_base64": "ZmFrZWltYWdlZGF0YQ==",
        "bio": "Dad of two.", "neighborhood": "Noe Valley",
    })
    assert upd.status_code == 200
    got = client.get("/profile", params={"owner": u["token"]}).json()
    assert (got["first_name"], got["last_name"], got["age"]) == ("Pat", "Nguyen", 41)
    assert (got["car_make"], got["car_model"], got["car_color"], got["car_plate"]) == (
        "Honda", "Civic", "Blue", "ABC123",
    )
    assert got["photo_base64"] == "ZmFrZWltYWdlZGF0YQ=="
    assert got["bio"] == "Dad of two." and got["neighborhood"] == "Noe Valley"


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


def test_delete_account_blocks_login_and_leaves_their_group_events():
    """Account deletion soft-deletes the user (login blocked) and marks them
    as LEFT on any group event they'd joined — the event itself survives for
    the other families, with the departed account out of the participant
    pool but their username still resolvable (see the chat-history test)."""
    name = f"delme-{os.getpid()}"
    s = client.post("/signup", json={"username": name, "password": "secret"}).json()
    token = s["token"]
    other = client.post("/signup", json={"username": f"delme-o-{os.getpid()}", "password": "secret"}).json()
    ge = client.post("/group-events", json=_group_event_body(other["token"])).json()
    client.post("/group-events/redeem", json={
        "owner": token, "code": ge["invite_code"],
        "participant": _participant(37.7570, -122.4275),
    })

    assert client.delete("/account", params={"owner": token}).json()["deleted"] is True

    # Login no longer works; the event survives with them marked left.
    assert client.post("/login", json={"username": name, "password": "secret"}).status_code == 401
    view = client.get(f"/group-events/{ge['id']}", params={"owner": other["token"]}).json()
    mine = next(p for p in view["participants"] if p["owner"] == token)
    assert mine["status"] == "left"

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


def _participant(lat, lng, out=True, ret=False, two_way=False, can_drive=False, seats=1, prefers=False,
                 can_drive_out=None, can_drive_ret=None, ret_destination=None, party_size=1):
    """A ParticipantIn body for the group-event tests. `out`/`ret` control
    join_outbound/join_return; only include the single time a joined leg
    needs. The convenience `can_drive`/`prefers` kwargs apply to BOTH legs
    (most tests don't care about the split); pass `can_drive_out`/
    `can_drive_ret` explicitly to differ per leg. `seats` = capacity offered
    to OTHERS if they drive; `party_size` = how many of them need the ride."""
    d = (datetime.now() + timedelta(days=1)).strftime("%Y-%m-%d")
    body = {
        "origin": {"lat": lat, "lng": lng, "label": "Home"},
        "can_drive_out": can_drive if can_drive_out is None else can_drive_out,
        "prefers_drive_out": prefers,
        "can_drive_ret": can_drive if can_drive_ret is None else can_drive_ret,
        "prefers_drive_ret": prefers,
        "seats": seats,
        "party_size": party_size,
        "join_outbound": out, "join_return": ret,
    }
    if out:
        body["out_earliest_leave"] = f"{d}T07:30:00"
    if ret:
        body["ret_home_by"] = f"{d}T16:00:00"
    if ret_destination is not None:
        body["ret_destination"] = ret_destination
    return body


def _group_event_body(owner_token, two_way=False, participant=None):
    d = (datetime.now() + timedelta(days=1)).strftime("%Y-%m-%d")
    body = {
        "owner": owner_token, "destination": PARK, "days": [], "two_way": two_way,
        "out_arrive_by": f"{d}T08:20:00",
        "participant": participant or _participant(37.7560, -122.4290),
    }
    if two_way:
        body["ret_leave_at"] = f"{d}T15:00:00"
    return body


def test_create_group_event_adds_creator_as_participant():
    owner = client.post("/signup", json={"username": f"ge-o-{os.getpid()}", "password": "secret"}).json()
    ge = client.post("/group-events", json=_group_event_body(owner["token"])).json()
    assert ge["destination"]["label"] == PARK["label"]
    assert len(ge["participants"]) == 1
    assert ge["participants"][0]["owner"] == owner["token"]
    assert ge["participants"][0]["can_drive_out"] is False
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
    assert riders_by_owner[rider["token"]]["can_drive_out"] is True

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
    # Two-way event requires its leave-there-at time at creation time.
    d = (datetime.now() + timedelta(days=1)).strftime("%Y-%m-%d")
    bad = {
        "owner": owner["token"], "destination": PARK, "days": [], "two_way": True,
        "out_arrive_by": f"{d}T08:20:00",
        "participant": _participant(37.7560, -122.4290),
    }
    assert client.post("/group-events", json=bad).status_code == 422

    ge = client.post("/group-events", json=_group_event_body(owner["token"], two_way=True)).json()
    assert ge["ret_leave_at"] is not None

    # Joining the return leg on a one-way event is rejected.
    oneway = client.post("/group-events", json=_group_event_body(owner["token"])).json()
    rider = client.post("/signup", json={"username": f"ge-leg-r-{os.getpid()}", "password": "secret"}).json()
    assert client.post("/group-events/redeem", json={
        "owner": rider["token"], "code": oneway["invite_code"],
        "participant": _participant(37.7570, -122.4275, out=False, ret=True),
    }).status_code == 422

    # Joining a leg without giving its single time is allowed now — a blank
    # time means "no preference" (fully unconstrained), not an error.
    no_pref = client.post("/group-events/redeem", json={
        "owner": rider["token"], "code": oneway["invite_code"],
        "participant": {"origin": {"lat": 37.75, "lng": -122.42}, "join_outbound": True, "join_return": False},
    })
    assert no_pref.status_code == 200
    joined_no_pref = next(p for p in no_pref.json()["participants"] if p["owner"] == rider["token"])
    assert joined_no_pref["out_earliest_leave"] is None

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
    assert rider_rows[0]["can_drive_out"] is True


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
    assert mine["can_drive_out"] is True and mine["seats"] == 4


def test_my_route_trims_return_leg_to_the_viewer():
    """A rider's `my-route` for the RETURN leg stops at their own drop-off:
    no rider pins (riders=[]), just depart + 'Drop off {me}' in the itinerary,
    the driver's destination moved to the viewer's home."""
    a = client.post("/signup", json={"username": f"mr-a-{os.getpid()}", "password": "secret"}).json()
    ge = client.post("/group-events", json=_group_event_body(
        a["token"], two_way=True,
        participant=_participant(37.7560, -122.4290, can_drive=True, seats=3, ret=True),
    )).json()
    b = client.post("/signup", json={"username": f"mr-b-{os.getpid()}", "password": "secret"}).json()
    client.post("/group-events/redeem", json={
        "owner": b["token"], "code": ge["invite_code"],
        "participant": _participant(37.7700, -122.4100, ret=True),
    })

    # b (a rider heading home) — their return route trims to their own drop.
    cp = client.get(f"/group-events/{ge['id']}/my-route",
                    params={"owner": b["token"], "leg": "return"}).json()
    assert cp is not None
    assert cp["leg_mode"] == "dropoff"
    assert cp["riders"] == []  # no other pins
    kinds = [s["kind"] for s in cp["timeline"]]
    assert kinds == ["depart", "dropoff"]  # just my two rows
    assert "Drop off" in cp["timeline"][-1]["label"]
    # The route ends at b's own home (their return destination = their origin).
    assert abs(cp["driver"]["destination"]["lat"] - 37.7700) < 1e-6

    # The DRIVER's own return route is the whole thing (ends at their home).
    cp_a = client.get(f"/group-events/{ge['id']}/my-route",
                      params={"owner": a["token"], "leg": "return"}).json()
    assert cp_a is not None and len(cp_a["riders"]) >= 1


def test_drive_request_switches_driver_on_approval():
    """A rider asks to take over driving; the current driver accepts (from now
    on) → the requester becomes the driver and the old driver a rider."""
    a = client.post("/signup", json={"username": f"dr-a-{os.getpid()}", "password": "secret"}).json()
    ge = client.post("/group-events", json=_group_event_body(
        a["token"], participant=_participant(37.7560, -122.4290, can_drive=True, seats=3),
    )).json()
    b = client.post("/signup", json={"username": f"dr-b-{os.getpid()}", "password": "secret"}).json()
    client.post("/group-events/redeem", json={
        "owner": b["token"], "code": ge["invite_code"],
        "participant": _participant(37.7570, -122.4275, can_drive=True, seats=3),
    })

    view = client.get(f"/group-events/{ge['id']}/assignments", params={"owner": a["token"]}).json()
    driver = view["outbound"]["cars"][0]["driver_owner"]
    rider = b["token"] if driver == a["token"] else a["token"]

    # The rider asks to drive; a pending drive_request lands on the driver.
    r = client.post(f"/group-events/{ge['id']}/drive-request", json={
        "owner": rider, "leg": "outbound", "from_now_on": True,
    })
    assert r.status_code == 200 and r.json()["status"] == "pending"
    ev = client.get(f"/group-events/{ge['id']}", params={"owner": driver}).json()
    assert len(ev["drive_requests"]) == 1
    req_id = ev["drive_requests"][0]["id"]
    assert ev["drive_requests"][0]["approver_owner"] == driver

    # The driver accepts → the requester is now the driver.
    client.post(f"/group-events/{ge['id']}/drive-request/{req_id}/respond",
                json={"owner": driver, "decision": "approve"})
    view = client.get(f"/group-events/{ge['id']}/assignments", params={"owner": a["token"]}).json()
    assert {c["driver_owner"] for c in view["outbound"]["cars"]} == {rider}
    # The request row is cleared.
    ev = client.get(f"/group-events/{ge['id']}", params={"owner": driver}).json()
    assert ev["drive_requests"] == []


def test_from_now_on_drive_switch_does_not_rewrite_past():
    """A "from now on" driver switch changes the DEFAULT (and future) plan but
    freezes already-past occurrences — history isn't rewritten."""
    import datetime as _dt
    yesterday = (_dt.date.today() - _dt.timedelta(days=1)).isoformat()
    a = client.post("/signup", json={"username": f"frz-a-{os.getpid()}", "password": "secret"}).json()
    body = _group_event_body(a["token"], participant=_participant(37.7560, -122.4290, can_drive=True, seats=3))
    body["days"] = [0, 1, 2, 3, 4, 5, 6]  # every day, so yesterday is an occurrence
    ge = client.post("/group-events", json=body).json()
    # Freezing only covers dates the event actually EXISTED for — backdate
    # creation so yesterday is a real past occurrence, not a phantom one.
    import sqlite3 as _sq
    conn = _sq.connect(os.environ["CARPOOL_DB"])
    conn.execute("UPDATE group_events SET created_at = ? WHERE id = ?",
                 ((_dt.datetime.now() - _dt.timedelta(days=7)).isoformat(), ge["id"]))
    conn.commit(); conn.close()
    b = client.post("/signup", json={"username": f"frz-b-{os.getpid()}", "password": "secret"}).json()
    client.post("/group-events/redeem", json={
        "owner": b["token"], "code": ge["invite_code"],
        "participant": _participant(37.7570, -122.4275, can_drive=True, seats=3),
    })
    # Pin A as today's driver deterministically (both could drive) so the switch
    # to B is an unambiguous change.
    client.post(f"/group-events/{ge['id']}/volunteer",
                json={"owner": a["token"], "leg": "outbound", "volunteering": True})

    view = client.get(f"/group-events/{ge['id']}/assignments", params={"owner": a["token"]}).json()
    assert {c["driver_owner"] for c in view["outbound"]["cars"]} == {a["token"]}

    # Snapshot yesterday BEFORE the switch (it was frozen by an earlier auto-solve).
    y_before = client.get(f"/group-events/{ge['id']}/assignments",
                          params={"owner": a["token"], "occ_date": yesterday}).json()
    y_drivers = {c["driver_owner"] for c in y_before["outbound"]["cars"]}
    assert b["token"] not in y_drivers  # B did not drive in the past

    # B asks to drive from now on; A accepts.
    client.post(f"/group-events/{ge['id']}/drive-request",
                json={"owner": b["token"], "leg": "outbound", "from_now_on": True})
    ev = client.get(f"/group-events/{ge['id']}", params={"owner": a["token"]}).json()
    req_id = ev["drive_requests"][0]["id"]
    client.post(f"/group-events/{ge['id']}/drive-request/{req_id}/respond",
                json={"owner": a["token"], "decision": "approve"})

    # Default/future now driven by B...
    view2 = client.get(f"/group-events/{ge['id']}/assignments", params={"owner": a["token"]}).json()
    assert {c["driver_owner"] for c in view2["outbound"]["cars"]} == {b["token"]}
    # ...but yesterday is UNCHANGED (still no B driving).
    y_after = client.get(f"/group-events/{ge['id']}/assignments",
                         params={"owner": a["token"], "occ_date": yesterday}).json()
    assert {c["driver_owner"] for c in y_after["outbound"]["cars"]} == y_drivers


def test_assignment_runs_automatically_no_propose_needed():
    """The app decides who drives on its own: after a plain create+join,
    the current assignment is already there to view — nobody ever calls
    /propose."""
    a = client.post("/signup", json={"username": f"auto-a-{os.getpid()}", "password": "secret"}).json()
    ge = client.post("/group-events", json=_group_event_body(
        a["token"], participant=_participant(37.7560, -122.4290, can_drive=True, seats=3),
    )).json()
    b = client.post("/signup", json={"username": f"auto-b-{os.getpid()}", "password": "secret"}).json()
    client.post("/group-events/redeem", json={
        "owner": b["token"], "code": ge["invite_code"],
        "participant": _participant(37.7570, -122.4275),
    })

    view = client.get(f"/group-events/{ge['id']}/assignments", params={"owner": b["token"]}).json()
    assert view["outbound"] is not None
    owners = {m["owner"] for car in view["outbound"]["cars"] for m in car["members"]}
    assert owners == {a["token"], b["token"]}
    assert {c["driver_owner"] for c in view["outbound"]["cars"]} == {a["token"]}


def test_volunteering_flips_the_driver_and_identical_resolves_keep_answers():
    """Volunteering re-runs assignment and wins the seat; meanwhile edits
    that DON'T change the plan keep the same generation, so accept/decline
    answers survive them."""
    a = client.post("/signup", json={"username": f"vol-a-{os.getpid()}", "password": "secret"}).json()
    ge = client.post("/group-events", json=_group_event_body(
        a["token"], participant=_participant(37.7560, -122.4290, can_drive=True, seats=3),
    )).json()
    b = client.post("/signup", json={"username": f"vol-b-{os.getpid()}", "password": "secret"}).json()
    client.post("/group-events/redeem", json={
        "owner": b["token"], "code": ge["invite_code"],
        "participant": _participant(37.7570, -122.4275, can_drive=True, seats=3),
    })

    view = client.get(f"/group-events/{ge['id']}/assignments", params={"owner": a["token"]}).json()
    first_driver = view["outbound"]["cars"][0]["driver_owner"]
    other = b["token"] if first_driver == a["token"] else a["token"]

    # a accepts their seat in the current plan.
    my_car = view["outbound"]["cars"][0]
    client.post(f"/assignments/{my_car['id']}/respond", json={"owner": a["token"], "decision": "accept"})
    gen_before = view["outbound"]["generation"]

    # An identical participation re-save changes nothing: same generation,
    # a's acceptance still recorded.
    client.patch(f"/group-events/{ge['id']}/participation", json={
        "owner": b["token"],
        "participant": _participant(37.7570, -122.4275, can_drive=True, seats=3),
    })
    view = client.get(f"/group-events/{ge['id']}/assignments", params={"owner": a["token"]}).json()
    assert view["outbound"]["generation"] == gen_before
    a_member = next(m for car in view["outbound"]["cars"] for m in car["members"] if m["owner"] == a["token"])
    assert a_member["response"] == "accepted"

    # The OTHER family volunteers — the solver honors the raised hand.
    client.post(f"/group-events/{ge['id']}/volunteer", json={
        "owner": other, "leg": "outbound", "volunteering": True,
    })
    view = client.get(f"/group-events/{ge['id']}/assignments", params={"owner": a["token"]}).json()
    assert {c["driver_owner"] for c in view["outbound"]["cars"]} == {other}


def test_creator_can_edit_event_details_others_cannot():
    """PATCH /group-events/{id} edits the plan (place/days/times) — creator
    only, same id + invite code, participants kept, re-solved afterward."""
    a = client.post("/signup", json={"username": f"edit-a-{os.getpid()}", "password": "secret"}).json()
    ge = client.post("/group-events", json=_group_event_body(a["token"])).json()
    b = client.post("/signup", json={"username": f"edit-b-{os.getpid()}", "password": "secret"}).json()
    client.post("/group-events/redeem", json={
        "owner": b["token"], "code": ge["invite_code"],
        "participant": _participant(37.7570, -122.4275),
    })

    d = (datetime.now() + timedelta(days=1)).strftime("%Y-%m-%d")
    edit = {
        "owner": a["token"], "title": "New title", "destination": PARK,
        "days": [1, 3], "two_way": False, "out_arrive_by": f"{d}T09:00:00",
    }
    # A non-creator can't edit.
    assert client.patch(f"/group-events/{ge['id']}", json={**edit, "owner": b["token"]}).status_code == 403
    # The creator can; the change sticks and nothing else is lost.
    updated = client.patch(f"/group-events/{ge['id']}", json=edit).json()
    assert updated["title"] == "New title"
    assert updated["days"] == [1, 3]
    assert updated["out_arrive_by"].endswith("09:00:00")
    assert updated["invite_code"] == ge["invite_code"]
    assert len(updated["participants"]) == 2


def test_rider_backing_out_is_removed_from_the_route():
    """Declining a RIDER seat drops that person from the leg entirely and
    re-solves, so the route/roster no longer includes them (the old behavior
    just recorded the decline, leaving their pickup stop in the route)."""
    a = client.post("/signup", json={"username": f"out-a-{os.getpid()}", "password": "secret"}).json()
    ge = client.post("/group-events", json=_group_event_body(
        a["token"], participant=_participant(37.7560, -122.4290, can_drive=True, seats=3),
    )).json()
    b = client.post("/signup", json={"username": f"out-b-{os.getpid()}", "password": "secret"}).json()
    client.post("/group-events/redeem", json={
        "owner": b["token"], "code": ge["invite_code"],
        "participant": _participant(37.7570, -122.4275),
    })

    view = client.get(f"/group-events/{ge['id']}/assignments", params={"owner": a["token"]}).json()
    car = view["outbound"]["cars"][0]
    assert {m["owner"] for m in car["members"]} == {a["token"], b["token"]}

    # b (a rider) backs out.
    client.post(f"/assignments/{car['id']}/respond", json={"owner": b["token"], "decision": "decline"})

    view = client.get(f"/group-events/{ge['id']}/assignments", params={"owner": a["token"]}).json()
    owners = {m["owner"] for c in view["outbound"]["cars"] for m in c["members"]}
    assert b["token"] not in owners  # gone from the route entirely


def test_join_request_needs_driver_approval_then_commits():
    """Requesting to join an EXISTING driver's car creates a pending request
    (you stay OUT of the route); the driver approving commits you and re-solves.
    A join with no driver to burden auto-approves instead."""
    a = client.post("/signup", json={"username": f"jr-a-{os.getpid()}", "password": "secret"}).json()
    ge = client.post("/group-events", json=_group_event_body(
        a["token"], participant=_participant(37.7560, -122.4290, can_drive=True, seats=3),
    )).json()
    b = client.post("/signup", json={"username": f"jr-b-{os.getpid()}", "password": "secret"}).json()
    client.post("/group-events/redeem", json={
        "owner": b["token"], "code": ge["invite_code"],
        "participant": _participant(37.7570, -122.4275),
    })
    # b backs out so they're a participant not currently riding.
    view = client.get(f"/group-events/{ge['id']}/assignments", params={"owner": b["token"]}).json()
    car = view["outbound"]["cars"][0]
    client.post(f"/assignments/{car['id']}/respond", json={"owner": b["token"], "decision": "decline"})

    d = (datetime.now() + timedelta(days=1)).strftime("%Y-%m-%d")
    req = client.post(f"/group-events/{ge['id']}/join-request", json={
        "owner": b["token"], "leg": "outbound",
        "out_earliest_leave": f"{d}T07:30:00", "seats": 1, "can_drive": False,
    }).json()
    assert req["status"] == "pending"  # a is the driver whose car b would join

    # b is NOT yet in the route, but the pending request is visible to a.
    view = client.get(f"/group-events/{ge['id']}", params={"owner": a["token"]}).json()
    assert len(view["join_requests"]) == 1
    jr = view["join_requests"][0]
    assert jr["requester_owner"] == b["token"] and jr["approver_owner"] == a["token"]
    assigns = client.get(f"/group-events/{ge['id']}/assignments", params={"owner": a["token"]}).json()
    owners = {m["owner"] for c in assigns["outbound"]["cars"] for m in c["members"]}
    assert b["token"] not in owners

    # A stranger can't approve; the affected driver can.
    stranger = client.post("/signup", json={"username": f"jr-x-{os.getpid()}", "password": "secret"}).json()
    assert client.post(f"/group-events/{ge['id']}/join-request/{jr['id']}/respond",
                       json={"owner": stranger["token"], "decision": "approve"}).status_code == 403
    after = client.post(f"/group-events/{ge['id']}/join-request/{jr['id']}/respond",
                        json={"owner": a["token"], "decision": "approve"}).json()
    assert after["join_requests"] == []
    assigns = client.get(f"/group-events/{ge['id']}/assignments", params={"owner": a["token"]}).json()
    owners = {m["owner"] for c in assigns["outbound"]["cars"] for m in c["members"]}
    assert b["token"] in owners  # now committed


def test_return_leg_departs_when_the_event_lets_out():
    """A return leg's driver departs at the event's lets-out time
    (ret_leave_at), not 'as late as feasible' — the first timeline stop's time
    equals ret_leave_at, not something later."""
    a = client.post("/signup", json={"username": f"ret-a-{os.getpid()}", "password": "secret"}).json()
    ge = client.post("/group-events", json=_group_event_body(
        a["token"], two_way=True, participant=_participant(37.7560, -122.4290, ret=True, can_drive=True, seats=3),
    )).json()
    b = client.post("/signup", json={"username": f"ret-b-{os.getpid()}", "password": "secret"}).json()
    client.post("/group-events/redeem", json={
        "owner": b["token"], "code": ge["invite_code"],
        "participant": _participant(37.7570, -122.4275, ret=True),
    })

    view = client.get(f"/group-events/{ge['id']}/assignments", params={"owner": a["token"]}).json()
    ret = view["return_leg"]
    car = next(c for c in ret["cars"] if c["carpool"])
    depart = car["carpool"]["timeline"][0]["time"]
    assert depart.endswith("15:00:00")  # ret_leave_at from _group_event_body


def test_join_preview_includes_the_requester():
    """POST /join-preview returns the route you'd get IF you joined — with you
    in it — without persisting anything."""
    a = client.post("/signup", json={"username": f"jp-a-{os.getpid()}", "password": "secret"}).json()
    ge = client.post("/group-events", json=_group_event_body(
        a["token"], participant=_participant(37.7560, -122.4290, can_drive=True, seats=3),
    )).json()
    b = client.post("/signup", json={"username": f"jp-b-{os.getpid()}", "password": "secret"}).json()
    # b joins then backs out, so they're a participant not currently riding.
    client.post("/group-events/redeem", json={
        "owner": b["token"], "code": ge["invite_code"],
        "participant": _participant(37.7570, -122.4275),
    })
    view = client.get(f"/group-events/{ge['id']}/assignments", params={"owner": b["token"]}).json()
    car = view["outbound"]["cars"][0]
    client.post(f"/assignments/{car['id']}/respond", json={"owner": b["token"], "decision": "decline"})

    d = (datetime.now() + timedelta(days=1)).strftime("%Y-%m-%d")
    preview = client.post(f"/group-events/{ge['id']}/join-preview", json={
        "owner": b["token"], "leg": "outbound",
        "out_earliest_leave": f"{d}T07:30:00", "seats": 1, "can_drive": False,
    })
    assert preview.status_code == 200
    cp = preview.json()
    assert cp is not None
    # The preview solve did NOT persist: b is still absent from the real plan.
    view2 = client.get(f"/group-events/{ge['id']}/assignments", params={"owner": a["token"]}).json()
    owners = {m["owner"] for c in view2["outbound"]["cars"] for m in c["members"]}
    assert b["token"] not in owners


def test_group_members_see_posted_events_as_invitations():
    """An event posted to a group shows up for EVERY member — joined for the
    poster, `joined: false` (an invitation) for members who haven't joined.
    Joining flips it to a normal joined event with no duplicate row."""
    owner = client.post("/signup", json={"username": f"vis-o-{os.getpid()}", "password": "secret"}).json()
    member = client.post("/signup", json={"username": f"vis-m-{os.getpid()}", "password": "secret"}).json()
    outsider = client.post("/signup", json={"username": f"vis-x-{os.getpid()}", "password": "secret"}).json()
    group = client.post("/groups", json={"owner": owner["token"], "name": "Visibility"}).json()
    client.post("/groups/redeem", json={"owner": member["token"], "code": group["invite_code"]})
    ge = client.post("/group-events", json={**_group_event_body(owner["token"]), "group_id": group["id"]}).json()

    # The member sees it (unjoined) without any invite/code, and can preview it.
    listed = client.get("/group-events", params={"owner": member["token"]}).json()["group_events"]
    mine = [g for g in listed if g["id"] == ge["id"]]
    assert len(mine) == 1 and mine[0]["joined"] is False
    preview = client.get(f"/group-events/{ge['id']}", params={"owner": member["token"]}).json()
    assert preview["joined"] is False

    # An outsider sees nothing.
    assert not any(g["id"] == ge["id"] for g in
                   client.get("/group-events", params={"owner": outsider["token"]}).json()["group_events"])
    assert client.get(f"/group-events/{ge['id']}", params={"owner": outsider["token"]}).status_code == 404

    # Joining flips it to joined — exactly one row, no invitation duplicate.
    client.post(f"/group-events/{ge['id']}/join", json={
        "owner": member["token"], "participant": _participant(37.7570, -122.4275),
    })
    listed = client.get("/group-events", params={"owner": member["token"]}).json()["group_events"]
    mine = [g for g in listed if g["id"] == ge["id"]]
    assert len(mine) == 1 and mine[0]["joined"] is True


def test_delete_group_event_is_creator_only_and_cascades():
    owner = client.post("/signup", json={"username": f"del-o-{os.getpid()}", "password": "secret"}).json()
    ge = client.post("/group-events", json=_group_event_body(
        owner["token"], participant=_participant(37.7560, -122.4290, can_drive=True, seats=3),
    )).json()
    joiner = client.post("/signup", json={"username": f"del-j-{os.getpid()}", "password": "secret"}).json()
    client.post("/group-events/redeem", json={
        "owner": joiner["token"], "code": ge["invite_code"],
        "participant": _participant(37.7570, -122.4275),
    })
    client.post(f"/group-events/{ge['id']}/propose", json={"owner": owner["token"]})

    # A non-creator can't delete it.
    assert client.delete(f"/group-events/{ge['id']}", params={"owner": joiner["token"]}).status_code == 403

    assert client.delete(f"/group-events/{ge['id']}", params={"owner": owner["token"]}).json()["deleted"] is True
    # Gone for everyone, along with everything hanging off it.
    assert client.get(f"/group-events/{ge['id']}", params={"owner": owner["token"]}).status_code == 404
    assert not any(g["id"] == ge["id"] for g in
                   client.get("/group-events", params={"owner": joiner["token"]}).json()["group_events"])
    assert client.get(f"/group-events/{ge['id']}/assignments",
                      params={"owner": owner["token"]}).status_code == 404
    # Deleting again -> 404.
    assert client.delete(f"/group-events/{ge['id']}", params={"owner": owner["token"]}).status_code == 404


def test_single_time_ordering_is_validated():
    """The single-time model still catches impossible inputs: leaving after
    the event starts, or needing to be home before it even lets out."""
    owner = client.post("/signup", json={"username": f"ord-o-{os.getpid()}", "password": "secret"}).json()
    d = (datetime.now() + timedelta(days=1)).strftime("%Y-%m-%d")

    late_leave = _participant(37.7560, -122.4290)
    late_leave["out_earliest_leave"] = f"{d}T09:00:00"   # after the 08:20 arrive-by
    body = _group_event_body(owner["token"], participant=late_leave)
    assert client.post("/group-events", json=body).status_code == 422

    impossible_home = _participant(37.7560, -122.4290, out=True, ret=True, two_way=True)
    impossible_home["ret_home_by"] = f"{d}T14:00:00"     # before the 15:00 leave-at
    body = _group_event_body(owner["token"], two_way=True, participant=impossible_home)
    assert client.post("/group-events", json=body).status_code == 422


def test_can_drive_one_leg_only_is_never_the_other_legs_driver():
    """Per-leg driving: a family that can take everyone THERE but not back
    drives outbound and rides home; the family that can only drive back
    covers the return."""
    a = client.post("/signup", json={"username": f"leg-a-{os.getpid()}", "password": "secret"}).json()
    ge = client.post("/group-events", json=_group_event_body(
        a["token"], two_way=True,
        participant=_participant(37.7560, -122.4290, out=True, ret=True, two_way=True,
                                 can_drive_out=True, can_drive_ret=False, seats=3),
    )).json()
    b = client.post("/signup", json={"username": f"leg-b-{os.getpid()}", "password": "secret"}).json()
    client.post("/group-events/redeem", json={
        "owner": b["token"], "code": ge["invite_code"],
        "participant": _participant(37.7570, -122.4275, out=True, ret=True,
                                    can_drive_out=False, can_drive_ret=True, seats=3),
    })

    resp = client.post(f"/group-events/{ge['id']}/propose", json={"owner": a["token"]}).json()
    assert {c["driver_owner"] for c in resp["outbound"]["cars"]} == {a["token"]}
    assert {c["driver_owner"] for c in resp["return_leg"]["cars"]} == {b["token"]}


def test_return_dropoff_address_is_where_they_get_out():
    """A family dropped somewhere OTHER than home (grandma's, practice) —
    the return-leg trip's destination is their chosen drop-off, visible in
    the dropoff timeline stops."""
    a = client.post("/signup", json={"username": f"rda-a-{os.getpid()}", "password": "secret"}).json()
    ge = client.post("/group-events", json=_group_event_body(
        a["token"], two_way=True,
        participant=_participant(37.7560, -122.4290, out=True, ret=True, two_way=True,
                                 can_drive=True, seats=3),
    )).json()
    b = client.post("/signup", json={"username": f"rda-b-{os.getpid()}", "password": "secret"}).json()
    grandma = {"lat": 37.7800, "lng": -122.4000, "label": "Grandma's"}
    client.post("/group-events/redeem", json={
        "owner": b["token"], "code": ge["invite_code"],
        "participant": _participant(37.7570, -122.4275, out=True, ret=True, ret_destination=grandma),
    })

    # The stored participation echoes the drop-off back.
    view = client.get(f"/group-events/{ge['id']}", params={"owner": b["token"]}).json()
    mine = next(p for p in view["participants"] if p["owner"] == b["token"])
    assert mine["ret_destination"]["label"] == "Grandma's"

    resp = client.post(f"/group-events/{ge['id']}/propose", json={"owner": a["token"]}).json()
    ret_car = resp["return_leg"]["cars"][0]
    rider_trip = next(r for r in ret_car["carpool"]["riders"])
    assert rider_trip["destination"]["label"] == "Grandma's"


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


def test_declining_driver_role_backs_out_of_the_leg_and_rejoin_works():
    """A driver's decline is a full back-out of that leg (same as a rider's):
    they're off the route everywhere, someone else drives if they can, and the
    backed-out driver can REJOIN via the leg's join-request flow. (The old
    behavior kept them as a rider candidate via a one-shot exclude-as-driver,
    which the very next auto-solve forgot — and left a ghost route when nobody
    else could drive.)"""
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
    # A is out entirely; B (who can drive) carries on without them.
    new_car = reproposed["cars"][0]
    assert new_car["driver_owner"] == b["token"]
    assert all(m["owner"] != a["token"] for m in new_car["members"])
    mine = client.get(f"/group-events/{ge['id']}", params={"owner": a["token"]}).json()
    a_part = next(p for p in mine["participants"] if p["owner"] == a["token"])
    assert a_part["join_outbound"] is False  # backed out, not just "declined"

    # And the way back in works: request to join -> B approves -> A rides.
    d = (datetime.now() + timedelta(days=1)).strftime("%Y-%m-%d")
    req = client.post(f"/group-events/{ge['id']}/join-request", json={
        "owner": a["token"], "leg": "outbound",
        "out_earliest_leave": f"{d}T07:30:00", "seats": 1, "can_drive": False,
    }).json()
    assert req["status"] == "pending"
    view = client.get(f"/group-events/{ge['id']}", params={"owner": b["token"]}).json()
    jr = view["join_requests"][0]
    after = client.post(f"/group-events/{ge['id']}/join-request/{jr['id']}/respond",
                        json={"owner": b["token"], "decision": "approve"}).json()
    assert after["join_requests"] == []
    assigns = client.get(f"/group-events/{ge['id']}/assignments", params={"owner": a["token"]}).json()
    owners = {m["owner"] for c in assigns["outbound"]["cars"] for m in c["members"]}
    assert a["token"] in owners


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


def test_event_invite_lifecycle_accept_joins_with_own_participation():
    """Share an event straight to a friend: they see it (with a full preview)
    in their invite inbox, accept with their OWN participation, and appear in
    the participants list — no code typed anywhere."""
    a = client.post("/signup", json={"username": f"evi-a-{os.getpid()}", "password": "secret"}).json()
    b = client.post("/signup", json={"username": f"evi-b-{os.getpid()}", "password": "secret"}).json()
    code = client.post("/friends/invite", params={"owner": a["token"]}).json()["code"]
    client.post("/friends/redeem", json={"owner": b["token"], "code": code})

    ge = client.post("/group-events", json=_group_event_body(
        a["token"], participant=_participant(37.7560, -122.4290, can_drive=True, seats=3),
    )).json()
    r = client.post(f"/group-events/{ge['id']}/invite", json={
        "owner": a["token"], "to_owners": [b["token"]],
    })
    assert r.status_code == 200 and r.json()["invited"] == 1

    inbox = client.get("/group-events/invites", params={"owner": b["token"]}).json()["invites"]
    assert len(inbox) == 1
    assert inbox[0]["from_username"] == a["username"]
    assert inbox[0]["group_event"]["id"] == ge["id"]           # full preview rides along
    assert inbox[0]["group_event"]["destination"]["label"] == PARK["label"]

    accepted = client.post(f"/group-events/{ge['id']}/invite/respond", json={
        "owner": b["token"], "decision": "accept",
        "participant": _participant(37.7585, -122.4280),
    }).json()
    assert any(p["owner"] == b["token"] for p in accepted["participants"])
    # Decided — gone from the inbox.
    assert client.get("/group-events/invites", params={"owner": b["token"]}).json()["invites"] == []


def test_event_invite_decline_and_gates():
    """Declining clears the invite; accepting without participation 422s;
    non-friends can't be invited; non-participants can't invite."""
    a = client.post("/signup", json={"username": f"evg-a-{os.getpid()}", "password": "secret"}).json()
    b = client.post("/signup", json={"username": f"evg-b-{os.getpid()}", "password": "secret"}).json()
    stranger = client.post("/signup", json={"username": f"evg-s-{os.getpid()}", "password": "secret"}).json()
    code = client.post("/friends/invite", params={"owner": a["token"]}).json()["code"]
    client.post("/friends/redeem", json={"owner": b["token"], "code": code})
    ge = client.post("/group-events", json=_group_event_body(a["token"])).json()

    # Only friends can be invited.
    assert client.post(f"/group-events/{ge['id']}/invite", json={
        "owner": a["token"], "to_owners": [stranger["token"]],
    }).status_code == 403
    # Only a joined participant can invite.
    assert client.post(f"/group-events/{ge['id']}/invite", json={
        "owner": b["token"], "to_owners": [a["token"]],
    }).status_code == 404

    client.post(f"/group-events/{ge['id']}/invite", json={"owner": a["token"], "to_owners": [b["token"]]})
    # Accept without participation is rejected; the invite survives.
    assert client.post(f"/group-events/{ge['id']}/invite/respond", json={
        "owner": b["token"], "decision": "accept",
    }).status_code == 422
    # Decline clears it.
    client.post(f"/group-events/{ge['id']}/invite/respond", json={
        "owner": b["token"], "decision": "decline",
    })
    assert client.get("/group-events/invites", params={"owner": b["token"]}).json()["invites"] == []
    # Deciding twice is a 404 (nothing pending anymore)...
    assert client.post(f"/group-events/{ge['id']}/invite/respond", json={
        "owner": b["token"], "decision": "decline",
    }).status_code == 404
    # ...but a RE-invite resets it to pending.
    client.post(f"/group-events/{ge['id']}/invite", json={"owner": a["token"], "to_owners": [b["token"]]})
    assert len(client.get("/group-events/invites", params={"owner": b["token"]}).json()["invites"]) == 1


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
        "owner": a["token"], "occ_date": occ_date, "leg": "outbound", "state": "no",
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
        "owner": a["token"], "occ_date": occ_date, "leg": "outbound", "state": "unsure",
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
        "owner": a["token"], "occ_date": occ_date, "leg": "outbound", "state": "yes",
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
        "owner": a["token"], "occ_date": occ_date, "leg": "outbound", "state": "unsure",
    })
    listed = client.get("/group-events", params={"owner": a["token"]}).json()["group_events"]
    mine = next(g for g in listed if g["id"] == ge["id"])
    assert mine["availability"] == [{
        "owner": a["token"], "occ_date": occ_date, "state": "unsure", "state_ret": None,
        "ride_leg": None, "ride_count": None, "seats_offered": None, "seats_offered_ret": None,
        "ret_leave_at": None, "out_earliest_leave": None,
    }]

    # Re-answering replaces, and clearing removes.
    client.post(f"/group-events/{ge['id']}/availability", json={
        "owner": a["token"], "occ_date": occ_date, "leg": "outbound", "state": "yes",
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
    """A hard DELETE of the `users` row would orphan `get_username` lookups
    for the surviving party's chat threads, silently turning the other
    party's name into "Someone" forever. Account deletion must soft-delete
    (blank profile fields, block login) instead, so the username keeps
    resolving for the surviving party's chat history."""
    a = client.post("/signup", json={"username": f"gone-a-{os.getpid()}", "password": "secret"}).json()
    b = client.post("/signup", json={"username": f"gone-b-{os.getpid()}", "password": "secret"}).json()
    # Befriend so they may chat, then exchange a message.
    code = client.post("/friends/invite", params={"owner": a["token"]}).json()["code"]
    client.post("/friends/redeem", json={"owner": b["token"], "code": code})
    client.post(f"/chats/{a['token']}/messages", json={"owner": b["token"], "body": "See you soon!"})

    # a deletes their account entirely.
    assert client.delete("/account", params={"owner": a["token"]}).json()["deleted"] is True

    chats = client.get("/chats", params={"owner": b["token"]}).json()["chats"]
    mine = next(c for c in chats if c["counterpart_owner"] == a["token"])
    assert mine["counterpart_username"] == a["username"]


def test_signup_rejects_too_short():
    assert client.post("/signup", json={"username": "a", "password": "abcd"}).status_code == 422
    assert client.post("/signup", json={"username": "abc", "password": "x"}).status_code == 422


def test_direct_chat_between_friends_with_unread_and_inbox():
    """Friends message each other directly (no ride request involved); the
    recipient sees an unread badge and an inbox entry until they open it."""
    a = client.post("/signup", json={"username": f"dm-a-{os.getpid()}", "password": "secret"}).json()
    b = client.post("/signup", json={"username": f"dm-b-{os.getpid()}", "password": "secret"}).json()
    code = client.post("/friends/invite", params={"owner": a["token"]}).json()["code"]
    client.post("/friends/redeem", json={"owner": b["token"], "code": code})

    client.post(f"/chats/{a['token']}/messages", json={"owner": b["token"], "body": "Hi!"})
    client.post(f"/chats/{a['token']}/messages", json={"owner": b["token"], "body": "Free tomorrow?"})

    chats = client.get("/chats", params={"owner": a["token"]}).json()
    assert chats["total_unread"] == 2
    assert chats["chats"][0]["kind"] == "direct"
    assert chats["chats"][0]["counterpart_owner"] == b["token"]
    assert chats["chats"][0]["last_body"] == "Free tomorrow?"

    # Opening the thread reads it in order and clears the badge.
    thread = client.get(f"/chats/{b['token']}/messages", params={"owner": a["token"]}).json()["messages"]
    assert [m["body"] for m in thread] == ["Hi!", "Free tomorrow?"]
    assert all(m["mine"] is False for m in thread)
    assert client.get("/chats", params={"owner": a["token"]}).json()["total_unread"] == 0
    # The sender never had an unread for their own messages.
    assert client.get("/chats", params={"owner": b["token"]}).json()["total_unread"] == 0


def test_direct_chat_requires_a_real_connection():
    """Total strangers can't cold-message each other; sharing a group event
    is connection enough (so carpool-mates can coordinate without
    friending first)."""
    a = client.post("/signup", json={"username": f"str-a-{os.getpid()}", "password": "secret"}).json()
    b = client.post("/signup", json={"username": f"str-b-{os.getpid()}", "password": "secret"}).json()
    assert client.post(f"/chats/{a['token']}/messages",
                       json={"owner": b["token"], "body": "hi"}).status_code == 403
    assert client.get(f"/chats/{a['token']}/messages",
                      params={"owner": b["token"]}).status_code == 403

    # Joining the same group event connects them.
    ge = client.post("/group-events", json=_group_event_body(a["token"])).json()
    client.post("/group-events/redeem", json={
        "owner": b["token"], "code": ge["invite_code"],
        "participant": _participant(37.7570, -122.4275),
    })
    assert client.post(f"/chats/{a['token']}/messages",
                       json={"owner": b["token"], "body": "hi"}).status_code == 200


def test_group_chat_room_is_members_only():
    """Every group has one shared room: members read/write it (with sender
    names, since many people talk), outsiders get 403, and new activity
    shows up in members' inboxes as a group entry."""
    owner = client.post("/signup", json={"username": f"gc-o-{os.getpid()}", "password": "secret"}).json()
    member = client.post("/signup", json={"username": f"gc-m-{os.getpid()}", "password": "secret"}).json()
    outsider = client.post("/signup", json={"username": f"gc-x-{os.getpid()}", "password": "secret"}).json()
    group = client.post("/groups", json={"owner": owner["token"], "name": "Chat room test"}).json()
    client.post("/groups/redeem", json={"owner": member["token"], "code": group["invite_code"]})

    client.post(f"/groups/{group['id']}/messages", json={"owner": member["token"], "body": "Anyone driving Friday?"})

    # The owner's inbox shows the group room with 1 unread.
    chats = client.get("/chats", params={"owner": owner["token"]}).json()
    room = next(c for c in chats["chats"] if c["kind"] == "group")
    assert room["group_id"] == group["id"]
    assert room["group_name"] == "Chat room test"
    assert room["unread"] == 1

    # Reading it shows the sender's name and clears the badge.
    msgs = client.get(f"/groups/{group['id']}/messages", params={"owner": owner["token"]}).json()["messages"]
    assert msgs[-1]["body"] == "Anyone driving Friday?"
    assert msgs[-1]["sender_username"] == member["username"]
    assert client.get("/chats", params={"owner": owner["token"]}).json()["total_unread"] == 0

    # Outsiders can't read or write.
    assert client.get(f"/groups/{group['id']}/messages",
                      params={"owner": outsider["token"]}).status_code == 403
    assert client.post(f"/groups/{group['id']}/messages",
                       json={"owner": outsider["token"], "body": "hi"}).status_code == 403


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


def test_route_between_arbitrary_points_needs_no_saved_event():
    """/route-between computes a route for two raw coordinates — used by the
    new-event form's Confirm/Review screen, before the event is even saved."""
    r = client.get("/route-between", params={
        "o_lat": 37.7749, "o_lng": -122.4194, "d_lat": 37.7849, "d_lng": -122.4094,
    })
    assert r.status_code == 200
    body = r.json()
    assert "geometry" in body and "duration_minutes" in body


def test_new_recurring_event_gets_no_phantom_past_generations():
    """Regression: _freeze_past_occurrences used to snapshot ~30 days of
    'past occurrences' for a recurring event the moment it was created —
    dates on which the event didn't even exist. A fresh create+join must
    leave NO date-specific generations behind (nothing real has happened on
    any specific date yet)."""
    import sqlite3 as _sq
    a = client.post("/signup", json={"username": f"ph-a-{os.getpid()}", "password": "secret"}).json()
    body = _group_event_body(a["token"], participant=_participant(37.7560, -122.4290, can_drive=True, seats=3))
    body["days"] = [0, 1, 2, 3, 4, 5, 6]
    ge = client.post("/group-events", json=body).json()
    b = client.post("/signup", json={"username": f"ph-b-{os.getpid()}", "password": "secret"}).json()
    client.post("/group-events/redeem", json={
        "owner": b["token"], "code": ge["invite_code"],
        "participant": _participant(37.7570, -122.4275),
    })

    # No generations may exist for any date BEFORE today — the event didn't
    # exist then. (TODAY may legitimately get frozen if the event's daily time
    # already passed when it was created; that's real history, not a phantom.)
    conn = _sq.connect(os.environ["CARPOOL_DB"])
    n = conn.execute(
        "SELECT COUNT(*) FROM assignments WHERE group_event_id = ? AND occ_date < ?",
        (ge["id"], datetime.now().strftime("%Y-%m-%d")),
    ).fetchone()[0]
    conn.close()
    assert n == 0


def test_unsure_only_driver_leaves_that_date_driverless_not_defaulted():
    """Regression: when the ONLY driver answers 'unsure' (or 'no') for a date,
    that date's solve finds no cars — which persists ZERO rows, so the view's
    series-default fallback used to kick in and show the unsure person still
    driving that day. A date with its own per-leg answers and no cars must
    come back EMPTY (that's what makes the 'can you drive?' prompt fire)."""
    d = (datetime.now() + timedelta(days=1)).strftime("%Y-%m-%d")
    a = client.post("/signup", json={"username": f"uns-a-{os.getpid()}", "password": "secret"}).json()
    body = _group_event_body(a["token"], participant=_participant(37.7560, -122.4290, can_drive=True, seats=3))
    body["days"] = [0, 1, 2, 3, 4, 5, 6]
    ge = client.post("/group-events", json=body).json()
    b = client.post("/signup", json={"username": f"uns-b-{os.getpid()}", "password": "secret"}).json()
    client.post("/group-events/redeem", json={
        "owner": b["token"], "code": ge["invite_code"],
        "participant": _participant(37.7570, -122.4275),  # can't drive
    })

    client.post(f"/group-events/{ge['id']}/availability", json={
        "owner": a["token"], "occ_date": d, "leg": "outbound", "state": "unsure",
    })
    dated = client.get(f"/group-events/{ge['id']}/assignments",
                       params={"owner": b["token"], "occ_date": d}).json()
    assert dated["outbound"]["cars"] == []  # nobody drives that day — say so
    assert set(dated["outbound"]["unmatched_owners"]) == {a["token"], b["token"]}
    # The series default (not tied to any date) still has its driver.
    default = client.get(f"/group-events/{ge['id']}/assignments", params={"owner": b["token"]}).json()
    assert {c["driver_owner"] for c in default["outbound"]["cars"]} == {a["token"]}


def test_only_driver_backing_out_empties_the_plan_no_ghost_route():
    """Regression: when the ONLY driver backs out and nobody else can drive,
    the re-solve finds no cars — which used to persist ZERO rows, leaving the
    previous generation as 'latest': a ghost route still showing the departed
    driver ('Driver: You' on a card tagged 'Not your ride'). The plan must
    come back EMPTY, with everyone still joined listed as waiting."""
    a = client.post("/signup", json={"username": f"gho-a-{os.getpid()}", "password": "secret"}).json()
    ge = client.post("/group-events", json=_group_event_body(
        a["token"], participant=_participant(37.7560, -122.4290, can_drive=True, seats=3),
    )).json()
    b = client.post("/signup", json={"username": f"gho-b-{os.getpid()}", "password": "secret"}).json()
    client.post("/group-events/redeem", json={
        "owner": b["token"], "code": ge["invite_code"],
        "participant": _participant(37.7570, -122.4275),  # can't drive
    })

    view = client.get(f"/group-events/{ge['id']}/assignments", params={"owner": a["token"]}).json()
    car = view["outbound"]["cars"][0]
    assert car["driver_owner"] == a["token"]

    # The only driver backs out.
    client.post(f"/assignments/{car['id']}/respond", json={"owner": a["token"], "decision": "decline"})

    view = client.get(f"/group-events/{ge['id']}/assignments", params={"owner": b["token"]}).json()
    assert view["outbound"]["cars"] == []                       # no ghost route
    assert view["outbound"]["unmatched_owners"] == [b["token"]]  # b is waiting for a driver


def test_driver_decline_with_still_ride_hands_over_the_wheel():
    """A driver who says "I can't drive, but I can still ride" stays on the
    leg as a rider; the wheel goes to whoever else can drive. If NOBODY else
    can, the leg empties into the looking-for-a-driver state with everyone
    (including the ex-driver) listed as waiting."""
    a = client.post("/signup", json={"username": f"sr-a-{os.getpid()}", "password": "secret"}).json()
    ge = client.post("/group-events", json=_group_event_body(
        a["token"], participant=_participant(37.7560, -122.4290, can_drive=True, prefers=True, seats=3),
    )).json()
    b = client.post("/signup", json={"username": f"sr-b-{os.getpid()}", "password": "secret"}).json()
    client.post("/group-events/redeem", json={
        "owner": b["token"], "code": ge["invite_code"],
        "participant": _participant(37.7570, -122.4275, can_drive=True, seats=3),
    })
    view = client.get(f"/group-events/{ge['id']}/assignments", params={"owner": a["token"]}).json()
    car = view["outbound"]["cars"][0]
    assert car["driver_owner"] == a["token"]

    # A can't drive anymore but still needs the ride -> B takes the wheel, A rides.
    client.post(f"/assignments/{car['id']}/respond",
                json={"owner": a["token"], "decision": "decline", "still_ride": True})
    view = client.get(f"/group-events/{ge['id']}/assignments", params={"owner": a["token"]}).json()
    car = view["outbound"]["cars"][0]
    assert car["driver_owner"] == b["token"]
    a_member = next(m for m in car["members"] if m["owner"] == a["token"])
    assert a_member["seat_role"] == "rider"

    # Now B (the only remaining driver) does the same -> nobody can drive:
    # empty plan, BOTH still joined and waiting.
    client.post(f"/assignments/{car['id']}/respond",
                json={"owner": b["token"], "decision": "decline", "still_ride": True})
    view = client.get(f"/group-events/{ge['id']}/assignments", params={"owner": a["token"]}).json()
    assert view["outbound"]["cars"] == []
    assert set(view["outbound"]["unmatched_owners"]) == {a["token"], b["token"]}


def test_requester_can_cancel_their_own_drive_request():
    """The rider who asked to take the wheel can withdraw the pending request;
    a non-requester cannot."""
    a = client.post("/signup", json={"username": f"cdr-a-{os.getpid()}", "password": "secret"}).json()
    ge = client.post("/group-events", json=_group_event_body(
        a["token"], participant=_participant(37.7560, -122.4290, can_drive=True, prefers=True, seats=3),
    )).json()
    b = client.post("/signup", json={"username": f"cdr-b-{os.getpid()}", "password": "secret"}).json()
    client.post("/group-events/redeem", json={
        "owner": b["token"], "code": ge["invite_code"],
        "participant": _participant(37.7570, -122.4275, can_drive=True, seats=3),
    })
    # b rides in a's car, asks to drive from now on.
    r = client.post(f"/group-events/{ge['id']}/drive-request", json={
        "owner": b["token"], "leg": "outbound", "from_now_on": True,
    })
    assert r.status_code == 200
    ev = client.get(f"/group-events/{ge['id']}", params={"owner": b["token"]}).json()
    req_id = ev["drive_requests"][0]["id"]

    # A stranger can't cancel it.
    stranger = client.post("/signup", json={"username": f"cdr-x-{os.getpid()}", "password": "secret"}).json()
    assert client.delete(f"/group-events/{ge['id']}/drive-request/{req_id}",
                         params={"owner": stranger["token"]}).status_code == 403
    # The requester can.
    after = client.delete(f"/group-events/{ge['id']}/drive-request/{req_id}",
                          params={"owner": b["token"]}).json()
    assert after["drive_requests"] == []


def test_decline_occurrence_scope_only_affects_that_date():
    """A 'today only' can't-drive (still_ride, scope=occurrence) drops the
    driver for THAT date via a per-date override, but the series default —
    and other dates — keep them driving."""
    a = client.post("/signup", json={"username": f"occ-a-{os.getpid()}", "password": "secret"}).json()
    body = _group_event_body(a["token"], participant=_participant(37.7560, -122.4290, can_drive=True, prefers=True, seats=3))
    body["days"] = [0, 1, 2, 3, 4, 5, 6]
    ge = client.post("/group-events", json=body).json()
    b = client.post("/signup", json={"username": f"occ-b-{os.getpid()}", "password": "secret"}).json()
    client.post("/group-events/redeem", json={
        "owner": b["token"], "code": ge["invite_code"],
        "participant": _participant(37.7570, -122.4275, can_drive=True, seats=3),
    })
    tomorrow = (datetime.now() + timedelta(days=1)).strftime("%Y-%m-%d")
    view = client.get(f"/group-events/{ge['id']}/assignments", params={"owner": a["token"]}).json()
    car = view["outbound"]["cars"][0]
    assert car["driver_owner"] == a["token"]

    # A can't drive TOMORROW only, but can still ride.
    client.post(f"/assignments/{car['id']}/respond", json={
        "owner": a["token"], "decision": "decline", "still_ride": True,
        "scope": "occurrence", "occ_date": tomorrow,
    })
    # Tomorrow: B drives, A rides (per-date override).
    dated = client.get(f"/group-events/{ge['id']}/assignments",
                       params={"owner": a["token"], "occ_date": tomorrow}).json()
    dcar = dated["outbound"]["cars"][0]
    assert dcar["driver_owner"] == b["token"]
    assert any(m["owner"] == a["token"] and m["seat_role"] == "rider" for m in dcar["members"])
    # Series default UNCHANGED — A still the default driver.
    default = client.get(f"/group-events/{ge['id']}/assignments", params={"owner": a["token"]}).json()
    assert default["outbound"]["cars"][0]["driver_owner"] == a["token"]


def test_join_as_driver_requests_the_bumped_drivers_approval():
    """When the best plan makes the JOINER the driver (bumping the current
    driver down to a rider), the join is offered (preview shows the route) and
    creates a pending request to the BUMPED driver — not a 409, and not a
    silent no-op. Approving commits with the joiner driving."""
    a = client.post("/signup", json={"username": f"jad-a-{os.getpid()}", "password": "secret"}).json()
    # A offers only 1 seat; B is a PARTY OF 3. B's party can't fit in A's
    # 1-seat car, so once B joins (able to drive, offering 3 seats), B MUST
    # drive and A (party of 1) rides along — a deterministic bump that doesn't
    # depend on the solver's owner-id tiebreak.
    ge = client.post("/group-events", json=_group_event_body(
        a["token"], participant=_participant(37.7560, -122.4290, can_drive=True, seats=1, party_size=1),
    )).json()
    b = client.post("/signup", json={"username": f"jad-b-{os.getpid()}", "password": "secret"}).json()
    client.post("/group-events/redeem", json={
        "owner": b["token"], "code": ge["invite_code"],
        "participant": _participant(37.7570, -122.4275, can_drive=True, seats=3, party_size=3),
    })
    # B backs out, leaving A driving alone.
    view = client.get(f"/group-events/{ge['id']}/assignments", params={"owner": b["token"]}).json()
    bcar = next(c for c in view["outbound"]["cars"] if any(m["owner"] == b["token"] for m in c["members"]))
    client.post(f"/assignments/{bcar['id']}/respond", json={"owner": b["token"], "decision": "decline"})

    d = (datetime.now() + timedelta(days=1)).strftime("%Y-%m-%d")
    # The preview is OFFERED (not None) even though B would drive & bump A.
    preview = client.post(f"/group-events/{ge['id']}/join-preview", json={
        "owner": b["token"], "leg": "outbound",
        "out_earliest_leave": f"{d}T07:00:00", "seats": 3, "party_size": 3, "can_drive": True,
    }).json()
    assert preview is not None and preview["driver"]["family"].startswith("jad-b")

    # The request is pending, waiting on the BUMPED driver A.
    req = client.post(f"/group-events/{ge['id']}/join-request", json={
        "owner": b["token"], "leg": "outbound",
        "out_earliest_leave": f"{d}T07:00:00", "seats": 3, "party_size": 3, "can_drive": True,
    }).json()
    assert req["status"] == "pending"
    ev = client.get(f"/group-events/{ge['id']}", params={"owner": a["token"]}).json()
    jr = ev["join_requests"][0]
    assert jr["approver_owner"] == a["token"]

    # A approves → B drives, A rides.
    after = client.post(f"/group-events/{ge['id']}/join-request/{jr['id']}/respond",
                        json={"owner": a["token"], "decision": "approve"}).json()
    assert after["join_requests"] == []
    assigns = client.get(f"/group-events/{ge['id']}/assignments", params={"owner": a["token"]}).json()
    car = assigns["outbound"]["cars"][0]
    assert car["driver_owner"] == b["token"]
    assert any(m["owner"] == a["token"] and m["seat_role"] == "rider" for m in car["members"])


def test_owner_can_delete_group_others_cannot_events_detach():
    """Only the group's owner can delete it. Membership + group chat go away;
    an event posted to the group survives (detached to code-only)."""
    a = client.post("/signup", json={"username": f"dg-a-{os.getpid()}", "password": "secret"}).json()
    b = client.post("/signup", json={"username": f"dg-b-{os.getpid()}", "password": "secret"}).json()
    grp = client.post("/groups", json={"owner": a["token"], "name": "Carpool crew"}).json()
    client.post("/groups/redeem", json={"owner": b["token"], "code": grp["invite_code"]})
    # An event posted to the group.
    body = _group_event_body(a["token"])
    body["group_id"] = grp["id"]
    ge = client.post("/group-events", json=body).json()

    # A non-owner can't delete the group.
    assert client.delete(f"/groups/{grp['id']}", params={"owner": b["token"]}).status_code == 403
    # The owner can.
    assert client.delete(f"/groups/{grp['id']}", params={"owner": a["token"]}).json()["deleted"] is True

    # The group is gone for everyone.
    assert grp["id"] not in {g["id"] for g in client.get("/groups", params={"owner": a["token"]}).json()["groups"]}
    assert grp["id"] not in {g["id"] for g in client.get("/groups", params={"owner": b["token"]}).json()["groups"]}
    # The event survives (detached — no longer tied to the group).
    still = client.get(f"/group-events/{ge['id']}", params={"owner": a["token"]}).json()
    assert still["id"] == ge["id"] and still["group_id"] is None
    # Deleting again -> 404.
    assert client.delete(f"/groups/{grp['id']}", params={"owner": a["token"]}).status_code == 404


def test_join_not_refused_when_only_a_defunct_drivers_car_remains():
    """Regression: a car whose DRIVER has left is defunct — its riders aren't
    really seated. Counting them as 'assigned' made a later join get wrongly
    refused ('would bump someone out') even though there was no live driver.
    The join must go through (there's no real plan to protect)."""
    import sqlite3 as _sq
    a = client.post("/signup", json={"username": f"def-a-{os.getpid()}", "password": "secret"}).json()
    ge = client.post("/group-events", json=_group_event_body(
        a["token"], participant=_participant(37.7560, -122.4290, can_drive=True, prefers=True, seats=3),
    )).json()
    mary = client.post("/signup", json={"username": f"def-m-{os.getpid()}", "password": "secret"}).json()
    client.post("/group-events/redeem", json={
        "owner": mary["token"], "code": ge["invite_code"],
        "participant": _participant(37.7570, -122.4275),  # can't drive
    })
    john = client.post("/signup", json={"username": f"def-j-{os.getpid()}", "password": "secret"}).json()
    client.post("/group-events/redeem", json={
        "owner": john["token"], "code": ge["invite_code"],
        "participant": _participant(37.7580, -122.4260),  # can't drive
    })
    # John backs out of the leg (he's a participant, just not riding it now).
    view = client.get(f"/group-events/{ge['id']}/assignments", params={"owner": a["token"]}).json()
    jcar = next(c for c in view["outbound"]["cars"] if any(m["owner"] == john["token"] for m in c["members"]))
    client.post(f"/assignments/{jcar['id']}/respond", json={"owner": john["token"], "decision": "decline"})

    # Force a stale/defunct state: mark the ONLY driver (A) left WITHOUT a
    # re-solve, so the persisted car still lists Mary under a departed driver.
    conn = _sq.connect(os.environ["CARPOOL_DB"])
    conn.execute("UPDATE event_participants SET status='left' WHERE owner=?", (a["token"],))
    conn.commit(); conn.close()

    # John asks to (re)join — must NOT 409; there's no live driver to bump.
    d = (datetime.now() + timedelta(days=1)).strftime("%Y-%m-%d")
    r = client.post(f"/group-events/{ge['id']}/join-request", json={
        "owner": john["token"], "leg": "outbound",
        "out_earliest_leave": f"{d}T07:30:00", "seats": 1, "can_drive": False,
    })
    assert r.status_code == 200, r.text


def test_event_emoji_round_trips_and_edits():
    """The event's chosen emoji is stored on create, returned, and editable."""
    a = client.post("/signup", json={"username": f"emo-{os.getpid()}", "password": "secret"}).json()
    body = _group_event_body(a["token"])
    body["emoji"] = "⚽"
    ge = client.post("/group-events", json=body).json()
    assert ge["emoji"] == "⚽"
    got = client.get(f"/group-events/{ge['id']}", params={"owner": a["token"]}).json()
    assert got["emoji"] == "⚽"

    d = (datetime.now() + timedelta(days=1)).strftime("%Y-%m-%d")
    edited = client.patch(f"/group-events/{ge['id']}", json={
        "owner": a["token"], "destination": PARK, "days": [], "two_way": False,
        "out_arrive_by": f"{d}T09:00:00", "emoji": "🏊",
    }).json()
    assert edited["emoji"] == "🏊"


def test_approving_a_join_always_admits_even_if_no_car_can_seat_them():
    """Regression: approve used to UNDO the join and keep the request pending
    whenever the re-solve couldn't seat the rider — so tapping Accept looked
    like it did nothing (request still there, plan unchanged). Approve must
    always admit them: the request clears, they're on the leg, and if nobody
    can drive them they simply show up as unmatched ("Looking for a driver")."""
    a = client.post("/signup", json={"username": f"alw-a-{os.getpid()}", "password": "secret"}).json()
    ge = client.post("/group-events", json=_group_event_body(
        a["token"], participant=_participant(37.7560, -122.4290, can_drive=True, prefers=True, seats=3),
    )).json()
    b = client.post("/signup", json={"username": f"alw-b-{os.getpid()}", "password": "secret"}).json()
    client.post("/group-events/redeem", json={
        "owner": b["token"], "code": ge["invite_code"],
        "participant": _participant(37.7570, -122.4275),  # can't drive
    })
    # B backs out, then asks to rejoin A's car.
    view = client.get(f"/group-events/{ge['id']}/assignments", params={"owner": a["token"]}).json()
    car = view["outbound"]["cars"][0]
    client.post(f"/assignments/{car['id']}/respond", json={"owner": b["token"], "decision": "decline"})
    d = (datetime.now() + timedelta(days=1)).strftime("%Y-%m-%d")
    req = client.post(f"/group-events/{ge['id']}/join-request", json={
        "owner": b["token"], "leg": "outbound",
        "out_earliest_leave": f"{d}T07:30:00", "seats": 1, "can_drive": False,
    }).json()
    assert req["status"] == "pending"
    ev = client.get(f"/group-events/{ge['id']}", params={"owner": a["token"]}).json()
    jr = ev["join_requests"][0]

    after = client.post(f"/group-events/{ge['id']}/join-request/{jr['id']}/respond",
                        json={"owner": a["token"], "decision": "approve"}).json()
    # The request ALWAYS clears, and B is on the leg (here: seated in A's car).
    assert after["join_requests"] == []
    b_part = next(p for p in after["participants"] if p["owner"] == b["token"])
    assert b_part["join_outbound"] is True
    assigns = client.get(f"/group-events/{ge['id']}/assignments", params={"owner": a["token"]}).json()
    owners = {m["owner"] for c in assigns["outbound"]["cars"] for m in c["members"]}
    assert b["token"] in owners


def test_join_with_an_out_of_range_time_is_a_422_not_a_500():
    """Regression: join-request/preview never ran the cross-field time checks
    the create/redeem path does, so an out-of-range time (leave AFTER the
    arrive-by) built a backwards TimeWindow and surfaced as a 500 ("internal
    service error"). It must be a readable 422 on both endpoints."""
    a = client.post("/signup", json={"username": f"val-a-{os.getpid()}", "password": "secret"}).json()
    ge = client.post("/group-events", json=_group_event_body(
        a["token"], two_way=True,
        participant=_participant(37.7560, -122.4290, ret=True, can_drive=True, seats=3),
    )).json()
    b = client.post("/signup", json={"username": f"val-b-{os.getpid()}", "password": "secret"}).json()
    client.post("/group-events/redeem", json={
        "owner": b["token"], "code": ge["invite_code"],
        "participant": _participant(37.7570, -122.4275, ret=True),
    })
    d = (datetime.now() + timedelta(days=1)).strftime("%Y-%m-%d")
    # Outbound: leaving AFTER the 8:20 arrive-by.
    bad_out = {"owner": b["token"], "leg": "outbound",
               "out_earliest_leave": f"{d}T09:30:00", "seats": 1, "can_drive": False}
    assert client.post(f"/group-events/{ge['id']}/join-request", json=bad_out).status_code == 422
    assert client.post(f"/group-events/{ge['id']}/join-preview", json=bad_out).status_code == 422
    # Return: home BEFORE the 15:00 departure.
    bad_ret = {"owner": b["token"], "leg": "return",
               "ret_home_by": f"{d}T14:00:00", "seats": 1, "can_drive": False}
    assert client.post(f"/group-events/{ge['id']}/join-request", json=bad_ret).status_code == 422
    # A sane time still works.
    ok = {"owner": b["token"], "leg": "outbound",
          "out_earliest_leave": f"{d}T07:30:00", "seats": 1, "can_drive": False}
    assert client.post(f"/group-events/{ge['id']}/join-request", json=ok).status_code == 200


def test_seats_offered_and_party_size_are_independent():
    """Regression: `seats` used to mean BOTH "capacity I offer" (if I drive)
    and "how many of us ride" (if I ride) — but the solver picks the role, so
    one number can't be both. A driver offering 2 seats can carry a family of
    2, and CANNOT carry a family of 3, regardless of what capacity that family
    would have offered had they driven."""
    a = client.post("/signup", json={"username": f"ps-a-{os.getpid()}", "password": "secret"}).json()
    # A drives, offering exactly 2 seats to others.
    ge = client.post("/group-events", json=_group_event_body(
        a["token"], participant=_participant(37.7560, -122.4290, can_drive=True, prefers=True,
                                             seats=2, party_size=1),
    )).json()
    # B is a family of 2 who CANNOT drive — they fit in A's 2 seats exactly.
    b = client.post("/signup", json={"username": f"ps-b-{os.getpid()}", "password": "secret"}).json()
    client.post("/group-events/redeem", json={
        "owner": b["token"], "code": ge["invite_code"],
        "participant": _participant(37.7570, -122.4275, seats=1, party_size=2),
    })
    view = client.get(f"/group-events/{ge['id']}/assignments", params={"owner": a["token"]}).json()
    car = view["outbound"]["cars"][0]
    assert car["driver_owner"] == a["token"]
    assert any(m["owner"] == b["token"] for m in car["members"])  # party of 2 fits in 2 seats

    # C is a family of 3 who can't drive — they do NOT fit in A's remaining 0.
    c = client.post("/signup", json={"username": f"ps-c-{os.getpid()}", "password": "secret"}).json()
    client.post("/group-events/redeem", json={
        "owner": c["token"], "code": ge["invite_code"],
        "participant": _participant(37.7580, -122.4260, seats=9, party_size=3),
    })
    view = client.get(f"/group-events/{ge['id']}/assignments", params={"owner": a["token"]}).json()
    seated = {m["owner"] for x in view["outbound"]["cars"] for m in x["members"]}
    # C can't be carried (A's 2 seats are spent on B) and can't drive → waiting.
    assert c["token"] not in seated
    assert c["token"] in view["outbound"]["unmatched_owners"]


def test_multicar_schema_round_trips():
    """Step-1 plumbing for the multi-car pivot: the event's cluster knob, a
    family's OWN return pickup time, the fairness counter, and manual car
    pins all round-trip through the API — no solver behavior change yet."""
    from app import db as _db

    a = client.post("/signup", json={"username": f"mc-a-{os.getpid()}", "password": "secret"}).json()
    d = (datetime.now() + timedelta(days=1)).strftime("%Y-%m-%d")
    p = _participant(37.7560, -122.4290, ret=True, can_drive=True, seats=3)
    p["ret_leave_at"] = f"{d}T17:45:00"  # their kid gets out later than the default
    p["ret_home_by"] = f"{d}T19:00:00"   # must leave room after their OWN pickup
    body = _group_event_body(a["token"], two_way=True, participant=p)
    body["cluster_wait_min"] = 25
    ge = client.post("/group-events", json=body).json()

    assert ge["cluster_wait_min"] == 25
    mine = ge["participants"][0]
    assert mine["ret_leave_at"] == f"{d}T17:45:00"
    assert mine["drives_this_month"] == 0

    # Editing WITHOUT sending cluster_wait_min keeps the tuned value.
    edited = client.patch(f"/group-events/{ge['id']}", json={
        "owner": a["token"], "destination": PARK, "days": [], "two_way": True,
        "out_arrive_by": f"{d}T08:20:00", "ret_leave_at": f"{d}T15:00:00",
    }).json()
    assert edited["cluster_wait_min"] == 25

    # The fairness ledger: recording a driven leg is idempotent and shows up
    # on the participant payload as drives_this_month.
    yesterday = (datetime.now() - timedelta(days=1)).strftime("%Y-%m-%d")
    _db.record_drive(ge["id"], "outbound", yesterday, a["token"], people_carried=2)
    _db.record_drive(ge["id"], "outbound", yesterday, a["token"], people_carried=2)  # no double-count
    month_ago = (datetime.now() - timedelta(days=30)).strftime("%Y-%m-%d")
    assert _db.drive_counts([a["token"]], month_ago) == {a["token"]: 1}
    got = client.get(f"/group-events/{ge['id']}", params={"owner": a["token"]}).json()
    assert got["participants"][0]["drives_this_month"] == 1
    # A drive OUTSIDE the window doesn't count.
    long_ago = (datetime.now() - timedelta(days=90)).strftime("%Y-%m-%d")
    _db.record_drive(ge["id"], "return", long_ago, a["token"])
    assert _db.drive_counts([a["token"]], month_ago) == {a["token"]: 1}

    # Car pins: set → shipped on the event; a dated pin overrides the series
    # pin for its date only; clear → gone.
    b = client.post("/signup", json={"username": f"mc-b-{os.getpid()}", "password": "secret"}).json()
    client.post("/group-events/redeem", json={
        "owner": b["token"], "code": ge["invite_code"],
        "participant": _participant(37.7570, -122.4275, ret=True),
    })
    _db.set_car_pin(ge["id"], b["token"], "return", None, a["token"])
    got = client.get(f"/group-events/{ge['id']}", params={"owner": b["token"]}).json()
    assert got["car_pins"] == [{
        "owner": b["token"], "leg": "return", "occ_date": None,
        "target_driver_owner": a["token"],
        "target_driver_username": f"mc-a-{os.getpid()}",
    }]
    _db.set_car_pin(ge["id"], b["token"], "return", d, b["token"])
    assert _db.pins_for_leg(ge["id"], "return", None) == {b["token"]: a["token"]}
    assert _db.pins_for_leg(ge["id"], "return", d) == {b["token"]: b["token"]}
    assert _db.clear_car_pin(ge["id"], b["token"], "return", None) is True
    assert _db.pins_for_leg(ge["id"], "return", None) == {}


def test_variable_return_times_split_into_clustered_cars():
    """End to end: a two-way event where A's kid gets out at the default 3:00
    and B's kid at 6:00. The return leg must come out as TWO cars — A can't
    possibly carry B — each with its own departure time (depart_at), while the
    outbound leg still shares one car."""
    a = client.post("/signup", json={"username": f"vrt-a-{os.getpid()}", "password": "secret"}).json()
    d = (datetime.now() + timedelta(days=1)).strftime("%Y-%m-%d")
    pa = _participant(37.7560, -122.4290, ret=True, can_drive=True, seats=3)
    pa["ret_home_by"] = f"{d}T22:00:00"
    ge = client.post("/group-events", json=_group_event_body(a["token"], two_way=True, participant=pa)).json()

    b = client.post("/signup", json={"username": f"vrt-b-{os.getpid()}", "password": "secret"}).json()
    pb = _participant(37.7570, -122.4275, ret=True, can_drive=True, seats=3)
    pb["ret_leave_at"] = f"{d}T18:00:00"  # B's kid gets out three hours later
    pb["ret_home_by"] = f"{d}T22:00:00"
    client.post("/group-events/redeem", json={
        "owner": b["token"], "code": ge["invite_code"], "participant": pb,
    })

    view = client.get(f"/group-events/{ge['id']}/assignments", params={"owner": a["token"]}).json()
    # Outbound: same times, close homes — one shared car.
    assert len(view["outbound"]["cars"]) == 1
    # Return: incompatible pickup times — two cars, each family drives itself.
    ret = view["return_leg"]
    assert len(ret["cars"]) == 2
    assert ret["unmatched_owners"] == []
    by_driver = {c["driver_owner"]: c for c in ret["cars"]}
    assert set(by_driver) == {a["token"], b["token"]}
    # Each car departs at ITS family's own pickup time.
    assert by_driver[a["token"]]["depart_at"].startswith(f"{d}T15:00")
    assert by_driver[b["token"]]["depart_at"].startswith(f"{d}T18:00")


def test_close_return_times_share_one_car():
    """The other half of clustering: 3:00 and 3:10 pickups (within the
    20-minute wait) DO share a car, departing when the later kid gets out."""
    a = client.post("/signup", json={"username": f"crt-a-{os.getpid()}", "password": "secret"}).json()
    d = (datetime.now() + timedelta(days=1)).strftime("%Y-%m-%d")
    pa = _participant(37.7560, -122.4290, ret=True, can_drive=True, seats=3)
    pa["ret_home_by"] = f"{d}T22:00:00"
    ge = client.post("/group-events", json=_group_event_body(a["token"], two_way=True, participant=pa)).json()

    b = client.post("/signup", json={"username": f"crt-b-{os.getpid()}", "password": "secret"}).json()
    pb = _participant(37.7570, -122.4275, ret=True)  # can't drive
    pb["ret_leave_at"] = f"{d}T15:10:00"
    pb["ret_home_by"] = f"{d}T22:00:00"
    client.post("/group-events/redeem", json={
        "owner": b["token"], "code": ge["invite_code"], "participant": pb,
    })

    view = client.get(f"/group-events/{ge['id']}/assignments", params={"owner": a["token"]}).json()
    ret = view["return_leg"]
    assert len(ret["cars"]) == 1
    car = ret["cars"][0]
    assert car["driver_owner"] == a["token"]
    assert any(m["owner"] == b["token"] and m["seat_role"] == "rider" for m in car["members"])
    # The shared car leaves when the LATER family's kid gets out.
    assert car["depart_at"].startswith(f"{d}T15:10")


def test_fairness_ledger_steers_the_next_solve():
    """Two equal co-located can-drivers; the ledger says one of them drove 5
    legs this month. The solver hands the wheel to the other one."""
    from app import db as _db

    a = client.post("/signup", json={"username": f"fair-a-{os.getpid()}", "password": "secret"}).json()
    ge = client.post("/group-events", json=_group_event_body(
        a["token"], participant=_participant(37.7560, -122.4290, can_drive=True, seats=3),
    )).json()
    # A has been pulling all the weight lately (in some other carpool).
    for i in range(5):
        day = (datetime.now() - timedelta(days=i + 1)).strftime("%Y-%m-%d")
        _db.record_drive("some-other-event", "outbound", day, a["token"])

    b = client.post("/signup", json={"username": f"fair-b-{os.getpid()}", "password": "secret"}).json()
    client.post("/group-events/redeem", json={
        "owner": b["token"], "code": ge["invite_code"],
        "participant": _participant(37.7570, -122.4275, can_drive=True, seats=3),
    })
    view = client.get(f"/group-events/{ge['id']}/assignments", params={"owner": a["token"]}).json()
    car = view["outbound"]["cars"][0]
    assert car["driver_owner"] == b["token"]  # the fresh driver takes the wheel
    assert any(m["owner"] == a["token"] and m["seat_role"] == "rider" for m in car["members"])


def test_car_pin_steers_the_solver():
    """Manual opt-in end to end: with two feasible drivers, pinning the
    farther one seats the rider in THAT car on the next solve."""
    from app import db as _db

    a = client.post("/signup", json={"username": f"pin-a-{os.getpid()}", "password": "secret"}).json()
    ge = client.post("/group-events", json=_group_event_body(
        a["token"], participant=_participant(37.7560, -122.4290, can_drive=True, seats=3),
    )).json()
    far = client.post("/signup", json={"username": f"pin-f-{os.getpid()}", "password": "secret"}).json()
    client.post("/group-events/redeem", json={
        "owner": far["token"], "code": ge["invite_code"],
        "participant": _participant(37.7700, -122.4100, can_drive=True, seats=3),
    })
    rider = client.post("/signup", json={"username": f"pin-r-{os.getpid()}", "password": "secret"}).json()
    client.post("/group-events/redeem", json={
        "owner": rider["token"], "code": ge["invite_code"],
        "participant": _participant(37.7561, -122.4291),  # right next to A
    })
    # Auto-assignment puts the rider with A (nearest). They pin FAR instead.
    _db.set_car_pin(ge["id"], rider["token"], "outbound", None, far["token"])
    # Any participant-shaped change re-solves; poke one to trigger it.
    client.post(f"/group-events/{ge['id']}/volunteer", json={
        "owner": a["token"], "leg": "outbound", "volunteering": False,
    })
    view = client.get(f"/group-events/{ge['id']}/assignments", params={"owner": rider["token"]}).json()
    my_car = next(
        c for c in view["outbound"]["cars"]
        if any(m["owner"] == rider["token"] and m["seat_role"] == "rider" for m in c["members"])
    )
    assert my_car["driver_owner"] == far["token"]


def test_freeze_writes_the_fairness_ledger():
    """Once a past occurrence freezes, its drivers appear in drive_history —
    and on the participants' drives_this_month."""
    from app import db as _db

    a = client.post("/signup", json={"username": f"led-a-{os.getpid()}", "password": "secret"}).json()
    body = _group_event_body(a["token"], participant=_participant(
        37.7560, -122.4290, can_drive=True, prefers=True, seats=3))
    body["days"] = [0, 1, 2, 3, 4, 5, 6]  # daily, so yesterday counts once created_at is backdated
    ge = client.post("/group-events", json=body).json()

    # Backdate creation so yesterday is a real past occurrence, then poke a
    # re-solve (which freezes + records history first).
    import sqlite3 as _sq
    conn = _sq.connect(os.environ["CARPOOL_DB"])
    conn.execute("UPDATE group_events SET created_at = ? WHERE id = ?",
                 ((datetime.now() - timedelta(days=3)).isoformat(), ge["id"]))
    conn.commit(); conn.close()
    client.post(f"/group-events/{ge['id']}/volunteer", json={
        "owner": a["token"], "leg": "outbound", "volunteering": True,
    })

    month_ago = (datetime.now() - timedelta(days=30)).strftime("%Y-%m-%d")
    counts = _db.drive_counts([a["token"]], month_ago)
    assert counts[a["token"]] >= 1
    got = client.get(f"/group-events/{ge['id']}", params={"owner": a["token"]}).json()
    assert got["participants"][0]["drives_this_month"] >= 1


def test_participant_ret_leave_at_is_validated():
    """A family's own return pickup time can't be before the event starts,
    and their be-home-by must come after their OWN pickup time (not just the
    event's default)."""
    a = client.post("/signup", json={"username": f"rlv-a-{os.getpid()}", "password": "secret"}).json()
    d = (datetime.now() + timedelta(days=1)).strftime("%Y-%m-%d")

    # Pickup before the 8:20 arrive-by → 422.
    p = _participant(37.7560, -122.4290, ret=True)
    p["ret_leave_at"] = f"{d}T07:00:00"
    body = _group_event_body(a["token"], two_way=True, participant=p)
    assert client.post("/group-events", json=body).status_code == 422

    # Home-by (16:00 from the helper) BEFORE their own 17:00 pickup → 422,
    # even though 16:00 is fine against the event's 15:00 default.
    p = _participant(37.7560, -122.4290, ret=True)
    p["ret_leave_at"] = f"{d}T17:00:00"
    body = _group_event_body(a["token"], two_way=True, participant=p)
    assert client.post("/group-events", json=body).status_code == 422


def test_pin_endpoint_hops_cars_and_unpin_restores():
    """The manual car-hop flow over HTTP: pin the farther driver → seated in
    their car on the returned plan; unpin → back to the nearest car."""
    a = client.post("/signup", json={"username": f"hop-a-{os.getpid()}", "password": "secret"}).json()
    # A VOLUNTEERS (prefers to drive) so auto-assignment deterministically
    # seats the rider with A — the solver's tiebreak between two equal
    # can-drivers is otherwise random by owner id (see batch-10 notes).
    ge = client.post("/group-events", json=_group_event_body(
        a["token"], participant=_participant(37.7560, -122.4290, can_drive=True, prefers=True, seats=3),
    )).json()
    far = client.post("/signup", json={"username": f"hop-f-{os.getpid()}", "password": "secret"}).json()
    client.post("/group-events/redeem", json={
        "owner": far["token"], "code": ge["invite_code"],
        "participant": _participant(37.7700, -122.4100, can_drive=True, seats=3),
    })
    rider = client.post("/signup", json={"username": f"hop-r-{os.getpid()}", "password": "secret"}).json()
    client.post("/group-events/redeem", json={
        "owner": rider["token"], "code": ge["invite_code"],
        "participant": _participant(37.7561, -122.4291),
    })

    def riders_car(view):
        return next(
            c for c in view["outbound"]["cars"]
            if any(m["owner"] == rider["token"] and m["seat_role"] == "rider" for m in c["members"])
        )

    pinned = client.post(f"/group-events/{ge['id']}/pin", json={
        "owner": rider["token"], "leg": "outbound", "target_driver_owner": far["token"],
    })
    assert pinned.status_code == 200, pinned.text
    assert riders_car(pinned.json())["driver_owner"] == far["token"]
    # The pin ships on the event payload for the UI.
    ev = client.get(f"/group-events/{ge['id']}", params={"owner": rider["token"]}).json()
    assert ev["car_pins"][0]["target_driver_owner"] == far["token"]

    unpinned = client.delete(f"/group-events/{ge['id']}/pin", params={
        "owner": rider["token"], "leg": "outbound",
    }).json()
    assert riders_car(unpinned)["driver_owner"] == a["token"]  # nearest again

    # Pinning yourself or a non-participant is rejected.
    assert client.post(f"/group-events/{ge['id']}/pin", json={
        "owner": rider["token"], "leg": "outbound", "target_driver_owner": rider["token"],
    }).status_code == 422
    assert client.post(f"/group-events/{ge['id']}/pin", json={
        "owner": rider["token"], "leg": "outbound", "target_driver_owner": "nobody",
    }).status_code == 404


def test_weekly_prompt_lists_this_weeks_events_and_submission_state():
    """GET /weekly-prompt: a joined recurring event shows its real dates for
    the week and flips to submitted once the batch is posted."""
    a = client.post("/signup", json={"username": f"wkp-a-{os.getpid()}", "password": "secret"}).json()
    body = _group_event_body(a["token"], two_way=True,
                             participant=_participant(37.7560, -122.4290, ret=True, can_drive=True, seats=3))
    body["days"] = [0, 1, 2, 3, 4, 5, 6]  # daily
    ge = client.post("/group-events", json=body).json()

    # Ask about NEXT week (fully in the future, so created_at can't trim it).
    next_monday = (datetime.now() + timedelta(days=7 - datetime.now().weekday())).strftime("%Y-%m-%d")
    prompt = client.get("/weekly-prompt", params={"owner": a["token"], "week_start": next_monday}).json()
    mine = next(e for e in prompt["events"] if e["group_event_id"] == ge["id"])
    assert len(mine["occ_dates"]) == 7
    assert mine["submitted"] is False
    assert mine["two_way"] is True

    r = client.post(f"/group-events/{ge['id']}/weekly-schedule", json={
        "owner": a["token"], "week_start": next_monday,
        "days": [{"occ_date": mine["occ_dates"][0], "riding": True, "can_drive_out": "yes"}],
    })
    assert r.status_code == 200, r.text
    prompt = client.get("/weekly-prompt", params={"owner": a["token"], "week_start": next_monday}).json()
    mine = next(e for e in prompt["events"] if e["group_event_id"] == ge["id"])
    assert mine["submitted"] is True


def test_weekly_schedule_batch_lands_as_per_date_answers_and_resolves():
    """POST /weekly-schedule end to end: a skipped day becomes an exception,
    a day with a 6PM pickup gets its own return car time, and the dated
    assignments reflect both."""
    a = client.post("/signup", json={"username": f"wks-a-{os.getpid()}", "password": "secret"}).json()
    d = (datetime.now() + timedelta(days=1)).strftime("%Y-%m-%d")
    pa = _participant(37.7560, -122.4290, ret=True, can_drive=True, prefers=True, seats=3)
    pa["ret_home_by"] = f"{d}T22:00:00"
    body = _group_event_body(a["token"], two_way=True, participant=pa)
    body["days"] = [0, 1, 2, 3, 4, 5, 6]
    ge = client.post("/group-events", json=body).json()
    b = client.post("/signup", json={"username": f"wks-b-{os.getpid()}", "password": "secret"}).json()
    pb = _participant(37.7570, -122.4275, ret=True, can_drive=True, seats=3)
    pb["ret_home_by"] = f"{d}T22:00:00"
    client.post("/group-events/redeem", json={"owner": b["token"], "code": ge["invite_code"], "participant": pb})

    day1 = (datetime.now() + timedelta(days=1)).strftime("%Y-%m-%d")
    day2 = (datetime.now() + timedelta(days=2)).strftime("%Y-%m-%d")
    r = client.post(f"/group-events/{ge['id']}/weekly-schedule", json={
        "owner": b["token"],
        "days": [
            {"occ_date": day1, "riding": False},
            {"occ_date": day2, "riding": True, "can_drive_ret": "no",
             "ret_leave_at": f"{day2}T18:00:00"},
        ],
    })
    assert r.status_code == 200, r.text
    ev = r.json()
    # Day 1: B skipped entirely (a 'both' exception).
    assert any(x["owner"] == b["token"] and x["occ_date"] == day1 and x["leg"] == "both"
               for x in ev["exceptions"])
    # Day 2: the per-date answers landed, pickup time included.
    av = next(x for x in ev["availability"] if x["owner"] == b["token"] and x["occ_date"] == day2)
    assert av["state_ret"] == "no" and av["ret_leave_at"].startswith(f"{day2}T18:00")

    # The dated plans agree: day1's outbound has no B; day2's return leaves
    # B without A's 3:00 car (B goes at 6, can_drive_ret 'no' → waiting).
    v1 = client.get(f"/group-events/{ge['id']}/assignments",
                    params={"owner": a["token"], "occ_date": day1}).json()
    assert all(
        all(m["owner"] != b["token"] for m in c["members"]) for c in v1["outbound"]["cars"]
    )
    v2 = client.get(f"/group-events/{ge['id']}/assignments",
                    params={"owner": a["token"], "occ_date": day2}).json()
    ret_cars = v2["return_leg"]["cars"]
    assert all(all(m["owner"] != b["token"] for m in c["members"]) for c in ret_cars)
    assert b["token"] in v2["return_leg"]["unmatched_owners"]

    # A bad pickup time (before the event starts) is a readable 422.
    bad = client.post(f"/group-events/{ge['id']}/weekly-schedule", json={
        "owner": b["token"],
        "days": [{"occ_date": day2, "ret_leave_at": f"{day2}T06:00:00"}],
    })
    assert bad.status_code == 422


def test_weekly_out_earliest_leave_override_binds_that_days_solve():
    """The weekly prompt's per-date 'earliest we can leave' is stored, surfaced,
    and actually constrains THAT date's outbound solve: a window too tight to
    make the pickup (arrive-by minus one minute — the modeled 2-min stop dwell
    alone breaks it) leaves the family unmatched on that date, while a date
    without the override still matches them normally."""
    a = client.post("/signup", json={"username": f"oel-a-{os.getpid()}", "password": "secret"}).json()
    pa = _participant(37.7560, -122.4290, can_drive=True, prefers=True, seats=3)
    body = _group_event_body(a["token"], participant=pa)
    body["days"] = [0, 1, 2, 3, 4, 5, 6]
    ge = client.post("/group-events", json=body).json()
    b = client.post("/signup", json={"username": f"oel-b-{os.getpid()}", "password": "secret"}).json()
    client.post("/group-events/redeem", json={
        "owner": b["token"], "code": ge["invite_code"],
        "participant": _participant(37.7570, -122.4275),
    })

    day1 = (datetime.now() + timedelta(days=1)).strftime("%Y-%m-%d")
    day2 = (datetime.now() + timedelta(days=2)).strftime("%Y-%m-%d")
    r = client.post(f"/group-events/{ge['id']}/weekly-schedule", json={
        "owner": b["token"],
        "days": [{"occ_date": day2, "riding": True, "out_earliest_leave": f"{day2}T08:19:00"}],
    })
    assert r.status_code == 200, r.text
    av = next(x for x in r.json()["availability"]
              if x["owner"] == b["token"] and x["occ_date"] == day2)
    assert av["out_earliest_leave"].startswith(f"{day2}T08:19")

    # The overridden date: B can't be picked up inside [8:19, 8:20] → waiting.
    v2 = client.get(f"/group-events/{ge['id']}/assignments",
                    params={"owner": a["token"], "occ_date": day2}).json()
    assert b["token"] in v2["outbound"]["unmatched_owners"]
    # An untouched date: B rides with A as usual.
    v1 = client.get(f"/group-events/{ge['id']}/assignments",
                    params={"owner": a["token"], "occ_date": day1}).json()
    assert any(any(m["owner"] == b["token"] for m in c["members"])
               for c in v1["outbound"]["cars"])

    # An earliest-leave AT/after arrive-by is nonsense — readable 422.
    bad = client.post(f"/group-events/{ge['id']}/weekly-schedule", json={
        "owner": b["token"],
        "days": [{"occ_date": day2, "out_earliest_leave": f"{day2}T08:20:00"}],
    })
    assert bad.status_code == 422


def test_weekly_submission_bookkeeping():
    """The weekly prompt's submission marker: unanswered → answered → listed;
    re-submitting refreshes rather than erroring."""
    from app import db as _db

    a = client.post("/signup", json={"username": f"wk-a-{os.getpid()}", "password": "secret"}).json()
    ge = client.post("/group-events", json=_group_event_body(a["token"])).json()
    week = (datetime.now() - timedelta(days=datetime.now().weekday())).strftime("%Y-%m-%d")

    assert _db.get_weekly_submission(a["token"], ge["id"], week) is None
    _db.mark_weekly_submission(a["token"], ge["id"], week)
    _db.mark_weekly_submission(a["token"], ge["id"], week)  # refresh, not error
    assert _db.get_weekly_submission(a["token"], ge["id"], week) is not None
    assert {r["group_event_id"] for r in _db.list_weekly_submissions(a["token"], week)} == {ge["id"]}
