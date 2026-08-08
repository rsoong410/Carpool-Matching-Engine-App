# SchlApp

**"Uber for families."** Families post the trips they need carpools for — a school
drop-off, a soccer practice — and the app **automatically assigns who drives**,
routing everyone "on the way," respecting seat capacity and each family's own
time constraints. Events scale to **many families and multiple cars per leg**:
return pickup times vary per family (kids out at 3:00, 6:00, 9:00), compatible
times cluster into shared cars, driver duty is **balanced by who's driven
least lately**, and a family can always manually hop into a specific car.

| Part | Stack | Folder |
|------|-------|--------|
| Assignment engine + API | Python · FastAPI · SQLite (stdlib `sqlite3`, no ORM) | [`backend/`](backend) |
| Mobile app | TypeScript · React Native (Expo SDK 56) | [`mobile/`](mobile) |

The Python service owns **all** assignment logic and persistence. The app is a
thin client: it authenticates, collects each family's participation, and draws
the resulting plan on a map.

> **The mental model (important):** there is **no "rider" or "driver" role** you
> pick. Every event is a **group event** — a shared plan that families *join*
> with their own constraints — and a solver decides who drives each leg. See
> `HANDOFF.md` for the fuller narrative and the running change log.

---

## How it works (the product)

1. **Log in / sign up** (username + password; PBKDF2-salted, stdlib only).
2. You keep a **list of group events** you're part of. An event has a place, the
   days it runs, one **"everyone there by"** time, and (optionally) a two-way
   **"lets out at"** time for the ride home.
3. You **join** an event with *your own* constraints: home address, your
   earliest-leave / be-home-by times, per-leg "I could drive there / back"
   flags, seats, and (optionally) a different return drop-off.
4. **The app assigns drivers automatically.** A solver re-runs after every change
   (join, edit, availability answer) and proposes who drives each leg — you never
   press "match." Each family's seat is auto-accepted; you can **back out** of a
   ride you can't do (which re-plans without you).
5. You see, per leg (**Drop-off** / **Pick-up** in the UI):
   - **who's driving**, the pickup/drop-off order, per-stop ETAs, and the real
     road route drawn on a map; the stop that concerns *you* is highlighted.
   - A rider's **Heading home** view is trimmed to their own drop-off
     ("event → my house"), with real (sliced) road geometry.

**Coordination flows built on top:**

- **Request to join** a leg you're not on — with a live "route if accepted"
  preview; if it would put you in an existing driver's car, that driver approves.
- **Request to drive** a leg — the current driver approves the switch (with a
  preview of the new route); "from now on" makes you the default driver.
- **Recurring events** support per-date answers (skip a day, "can you drive that
  day?"), a per-event **calendar** showing the whole group's availability, and a
  day-before "can you drive tomorrow?" prompt.
- **Friends & Groups** (invite-code based), **chat** (group rooms + direct),
  event **invite codes**, and creator-only **event editing / deletion**.

Everything persists (SQLite), tied to your account, and survives reloads.

---

## The assignment engine

Two cooperating pure-Python layers, knowing nothing about HTTP/DB/UI:

- **`app/matcher.py`** — feasibility & itineraries. Given a driver and an ordered
  set of riders, is there *any* departure time that keeps everyone inside their
  own windows and reaches the destination by each person's deadline? Solved as an
  **interval intersection** over departure time (never a false negative), with a
  fixed **2-minute dwell** modeled at each stop so the drawn arrival actually
  honors the arrive-by deadline. Mirror logic handles **multi-dropoff return
  legs** (everyone boards together, each dropped at their own home).
- **`app/group_matcher.py`** — `assign_roles(router, participants, mode)` decides
  **who drives**: a greedy, most-constrained-first heuristic with
  cheapest-insertion routing; a stated preference to drive is honored outright,
  then **manual car pins** ("put me in Sarah's car"), then everyone else —
  with a **fairness penalty** (drive_history ledger: legs driven in the last
  30 days) biasing the wheel toward whoever's driven least. Leftover families
  come back unmatched — a valid result. Outbound legs leave as *late* as
  feasible; each return **cluster** leaves when ITS families' kids get out
  (per-family `ret_leave_at`, shared within the event's `cluster_wait_min`).

**Routing is pluggable** behind a `RoutingProvider`: `HaversineRouter` (offline
straight-line, used for the feasibility math) and `OsrmRouter` (real roads +
geometry via OSRM, free, no key, used to draw routes), with an in-memory
route-geometry cache.

---

## Running it

Two terminals. The Android emulator reaches your PC at `http://10.0.2.2:8000`
(baked into the client).

```bash
# Terminal 1 — backend
cd backend
pip install -r requirements.txt
uvicorn app.main:app --reload          # http://127.0.0.1:8000 (docs at /docs)

# Terminal 2 — mobile app
cd mobile
npm install
npx expo start                         # press 'a' for the Android emulator
```

Needs Android Studio + a running emulator (Pixel · API 34 · **Google Play** image).

**Env vars** (all optional): `ROUTING_PROVIDER` (`haversine`|`osrm`),
`ROUTE_GEOMETRY` (`osrm`|`none`), `OSRM_BASE_URL`, `CARPOOL_DB` (SQLite path).
Self-hosting OSRM is documented in [`backend/docker/osrm/`](backend/docker/osrm).

**Gates:** `cd backend && python -m pytest -q` (**110 passing**) ·
`cd mobile && npx tsc --noEmit` (silent). The app is run by hand on an emulator —
verification is via these two gates, not an automated UI harness.

The map uses **Leaflet + OpenStreetMap in a WebView** (not `react-native-maps` —
Google Maps fails to authorize under Expo Go). OSM needs no key; Leaflet is
vendored locally so no CDN round-trip per map.

---

## API (current surface)

Auth / profile:

| Method | Path | Purpose |
|--------|------|---------|
| `POST` | `/signup` · `/login` | accounts → `{token, username}` (token = user id) |
| `GET`·`PUT` | `/profile` | read/update profile (name, phone, photo, avatar, saved home, car, …) |
| `DELETE` | `/account?owner=` | soft-delete an account (keeps username for chat attribution) |
| `GET` | `/geocode?q=` · `/route-between` | Nominatim lookup · a plain A→B road route |

Group events (the core):

| Method | Path | Purpose |
|--------|------|---------|
| `GET`·`POST` | `/group-events` | list mine · create one (creator joins as first participant) |
| `GET`·`PATCH`·`DELETE` | `/group-events/{id}` | view · creator-edit place/days/times · creator-delete |
| `POST` | `/group-events/redeem` · `/{id}/join` | join by invite code · join a group-posted event |
| `PATCH` | `/group-events/{id}/participation` | change my own join (times, seats, legs, can-drive) |
| `POST` | `/group-events/{id}/leave` | drop out of the event |
| `GET` | `/group-events/{id}/assignments?occ_date=` | the current per-leg driver assignment |
| `GET` | `/group-events/{id}/my-route?leg=&occ_date=` | my own route for a leg (return trimmed to my drop, real geometry) |
| `POST` | `/assignments/{id}/respond` | accept / back out of my seat (rider back-out re-solves) |
| `POST` | `/group-events/{id}/volunteer` | raise my hand to drive a leg |
| `POST`·`DELETE` | `/group-events/{id}/pin` | hop into a specific driver's car / back to auto |
| `GET` | `/weekly-prompt` | which joined events still need this week's schedule |
| `POST` | `/group-events/{id}/weekly-schedule` | batch-submit my week (skips, drive answers, pickup times) |

Coordination:

| Method | Path | Purpose |
|--------|------|---------|
| `POST` | `/group-events/{id}/join-preview` | route if I joined a leg with given inputs (never persisted) |
| `POST` | `/group-events/{id}/join-request` (+`/{rid}/respond`) | request to join; affected driver approves |
| `POST` | `/group-events/{id}/drive-request` (+`/{rid}/respond`) | request to drive; current driver approves |
| `GET` | `/group-events/{id}/drive-preview?request_id=` | route if the requester drove |
| `POST`·`DELETE` | `/group-events/{id}/skip` | skip / un-skip one occurrence for me |
| `POST`·`DELETE` | `/group-events/{id}/availability` | per-date drive answer for one leg |
| `POST` | `/group-events/{id}/invite` (+`/invite/respond`) · `GET /group-events/invites` | friend-direct event invites |

Friends / Groups / Chat: `/friends*`, `/groups*`, `/chats*`,
`/groups/{id}/messages`, `/chats/{counterpart}/messages`. Full list at `/docs`.

`POST /group-events/{id}/propose` exists for tests only — the app never calls it
(assignment is automatic).

---

## Project layout

```
backend/app/
  models.py         # Pydantic: Trip, TimeWindow, Location, Carpool, StopTime
  matcher.py        # feasibility (interval-intersection), dwell, itineraries, dropoff mirror
  group_matcher.py  # assign_roles — who drives (greedy, cheapest-insertion)
  db.py             # SQLite schema + queries (users, group_events, event_participants,
                    #   assignments, occurrence_*, join_requests, drive_requests, car_pins,
                    #   drive_history, weekly_submissions, chat_*, …)
  planning.py       # solve/persist/freeze orchestration + plan view paths (fairness, pins,
                    #   per-family return windows) — knows nothing about FastAPI
  main.py           # the whole HTTP surface (validation, endpoints)
  geocoding.py      # Nominatim address lookup
  routing/          # RoutingProvider + Haversine + OSRM (+ geometry cache)
mobile/
  App.tsx                     # home tab (full map + draggable sheet), incoming join/drive requests
  src/DraggableSheet.tsx      # the Life360-style bottom sheet on the home tab (drag anywhere)
  src/GroupEventForm.tsx      # create / join-by-code / invite / broadcast flows
  src/GroupEventDetail.tsx    # the event screen: per-leg assignment, calendar, join/drive controls
  src/ProposedAssignmentView.tsx  # per-leg cards (who drives, route, itinerary) + "View other rides"
  src/OtherRidesSheet.tsx     # swipeable half-screen flashcard carousel of the leg's other carpools
  src/CarpoolMap.tsx + mapHtml.ts  # Leaflet map (vendored) in a WebView (+/- zoom, optional map panning)
  src/WeeklyPromptSheet.tsx   # full-screen weekly planner: "Week of __", day bubbles, per-day answers
  src/RequestCards.tsx        # event-detail approval/request cards
  src/HomeRequestCards.tsx    # main-screen incoming join/drive-switch cards
  src/Gradient.tsx            # dependency-free linear gradient (banded)
  src/EventEditModal.tsx, MonthGrid.tsx, TimeField.tsx, ParticipantFields.tsx, theme.ts, api.ts, types.ts
```

### Design language

Life360-inspired in **layout and interaction**, not palette: the home tab is a
full-bleed map with floating circular controls (settings · event pill · chat)
and a **draggable bottom sheet** ([`DraggableSheet.tsx`](mobile/src/DraggableSheet.tsx)
— drag anywhere, snaps between a low peek and expanded; the expanded height is
**capped to its content** so a short list ends at the last event, not a void)
over a fixed bottom tab bar. Typography is the **platform system font** (SF Pro
on iOS, Roboto on Android — Life360's own choice; no custom font loads). Single
accent hue: a **cornflower azure** (`#4A90E2`, in
[`theme.ts`](mobile/src/theme.ts)'s `UI` tokens); the app is intentionally
blues-and-slate only — buttons are soft light-blue pills (`BTN` tokens), section
**subheadings** are bold near-black sentence case (`SUBHEAD`, never ALL-CAPS),
the "this is your ride" highlight is a soft blue→white fade (`GRAD.mineFade`),
itinerary times are gray except your own stops, and every map route is one
soft-azure line (`PREVIEW_ROUTE`) with +/- zoom buttons floating on its
middle-left (map icons sit on white circles — never colored fills; your own pin
wears a thin azure ring). Gradients (`Gradient.tsx`, zero-dependency banded
fill) wash the event-detail and planner headers. An event's emoji is its logo
everywhere (map pill, Groups list, detail header, weekly rows). The **weekly
planner** is a full-screen sheet: "Week of __" + tappable day bubbles, and each
day answers **Both ways / There / Back / Skip** separately (kids get picked up
early some days) with drive-each-way, open seats, **earliest you can leave**
(per-date, solver-enforced), pickup time, and riders. Section headings are big,
black, and boxless (the Life360 pattern: heading → icon-in-a-soft-circle rows —
used by the weekly-plan section AND the Your-events list); informational cards
are white with hairline borders — tinted fills are reserved for genuine
highlights (your stops, selection). Each leg renders as a **Life360-style trip
card**: the map full-bleed across the top of a white rounded card, bold
who's-driving line + quiet time range + timeline beneath. The event detail
reuses the same day-bubble picker and collapses the roster to an avatar stack +
"N families" row;
**other carpools on a leg** open in a swipeable half-screen flashcard carousel
([`OtherRidesSheet.tsx`](mobile/src/OtherRidesSheet.tsx)).

---

## Status

The **family model** (auto-assignment, group events, join/leave, per-occurrence
availability) is built end-to-end and exercised by the backend test suite (78
pytest green; the mobile client type-checks clean). The old rider/driver +
ride-request system it replaced is fully removed.

**Deliberately not built yet / in progress:**

- Real **GPS / live-location** tracking (a "Completed" state currently uses a
  time-based heuristic: 30 min past the event's last time).
- **Push notifications** (Expo Go has no push here; coordination requests surface
  via the 8-second poll instead).
- A provisioned, **self-hosted OSRM** deployment (tooling is ready in
  `backend/docker/osrm/`; not stood up from this environment).

`HANDOFF.md` is the authoritative, dated change log — read it first when picking
this up.
