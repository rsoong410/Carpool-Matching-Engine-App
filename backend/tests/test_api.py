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
                 can_drive_out=None, can_drive_ret=None, ret_destination=None):
    """A ParticipantIn body for the group-event tests. `out`/`ret` control
    join_outbound/join_return; only include the single time a joined leg
    needs. The convenience `can_drive`/`prefers` kwargs apply to BOTH legs
    (most tests don't care about the split); pass `can_drive_out`/
    `can_drive_ret` explicitly to differ per leg."""
    d = (datetime.now() + timedelta(days=1)).strftime("%Y-%m-%d")
    body = {
        "origin": {"lat": lat, "lng": lng, "label": "Home"},
        "can_drive_out": can_drive if can_drive_out is None else can_drive_out,
        "prefers_drive_out": prefers,
        "can_drive_ret": can_drive if can_drive_ret is None else can_drive_ret,
        "prefers_drive_ret": prefers,
        "seats": seats,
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

    # Joining a leg without giving its single time is rejected.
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
