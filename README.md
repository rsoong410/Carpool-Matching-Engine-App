# Carpool Matcher

**"Uber for families."** Families post the trips they need carpools for — a school
drop‑off, a soccer practice — and the engine pairs riders with drivers whose route
is "on the way," respecting seat capacity and everyone's time windows.

| Part | Stack | Folder |
|------|-------|--------|
| Matching engine + API | Python · FastAPI · SQLite | [`backend/`](backend) |
| Mobile app | TypeScript · React Native (Expo SDK 56) | [`mobile/`](mobile) |

The Python service owns **all** matching logic and persistence. The app is a thin
client: it authenticates, collects events, sends them to the API, and draws the
result on a map.

---

## How it works (the product)

1. **Log in / sign up** (username + password).
2. You keep a **list of events** you need carpools for — each as a **rider** or a
   **driver**, with a destination (any geocoded address), time windows, and a
   **repeat schedule** (a weekday picker, default one‑time).
3. Adding an event shows a **confirmation screen** (review everything), then it's
   saved. A **rider** event sends a **ride request** to the best‑fit driver; a
   **driver** event waits for riders to ask.
4. **Accept / decline** — the rider sees **"⏳ waiting for the driver to accept"**;
   the driver sees an **incoming‑requests** list with **Accept / Decline**. Both
   sides **poll** every 8 s, so status changes appear without a manual refresh.
5. Once accepted (or for a driver as soon as a rider matches) you see:
   - **your carpool** — the driver carrying you (or, if you're driving, your
     riders), drawn as a real **road route** with **per‑stop ETAs**; *you* are
     marked with a gold ring + "You" label; the matched section leads with your
     **pickup time** and **arrival ETA**; or
   - **"no match yet"** plus anyone else heading to your destination.

Everything persists (SQLite), tied to your account, so it survives reloads and
follows your login across devices.

---

## The matching engine

A pure function: *given a pool of trips, produce carpools.* It knows nothing about
HTTP, the database, or the UI. Lives in [`backend/app/matcher.py`](backend/app/matcher.py).

**Algorithm (greedy, v1):**

1. Split trips into drivers and riders.
2. **Cheap filters** (no routing): same destination (within a radius), arrival
   windows overlap, seats remain.
3. **Feasibility** (routing): is there *any* departure time that keeps the driver
   inside their pickup window, collects each rider inside *their* pickup window,
   and reaches the destination on time for everyone? Solved as an **interval
   intersection** on departure time — never a false negative.
4. **Greedy assignment**: process the most‑constrained riders first; assign each to
   the feasible driver with the smallest added detour (cheapest‑insertion for
   multi‑rider cars); decrement seats.
5. Leftover riders come back **unmatched** — a valid result.

**Modeling decisions (deliberate, in code):**

- **No waiting** at pickups — schedule is a rigid function of departure time.
- **Early arrival is fine** — only `arrival.latest` binds at the destination.
- **Same destination = within 150 m** (`DEST_MATCH_RADIUS_M`) — real geocoded
  addresses never line up to the decimal.
- **Pickup grace** (`GRACE_MINUTES_PER_PICKUP`, 3 min) — each pickup realistically
  takes a couple of minutes, so stop ETAs and the arrival ETA show as a *range*
  (e.g. "12:00 to 12:03"); the buffer accumulates per pickup. Display only — it
  doesn't tighten feasibility.

**Routing is pluggable** behind a `RoutingProvider` interface:
`HaversineRouter` (offline straight‑line; used for matching) and `OsrmRouter`
(real roads + geometry via OSRM, free, no key; used to draw the route).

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
Use `npx expo start -c` to clear the cache after adding a native module — required
once after adding `expo-location` (a native module; a plain JS reload won't pick
it up). To test live tracking on the emulator: Extended controls (`...`) →
**Location** → set a point or play a GPX route while a driver event has the
"Share my live location" toggle on.

**Env vars** (all optional): `ROUTING_PROVIDER` (`haversine`|`osrm`),
`ROUTE_GEOMETRY` (`osrm`|`none`), `OSRM_BASE_URL`, `CARPOOL_DB` (SQLite path).

**Tests:** `cd backend && python -m pytest` (67 passing, unchanged this batch
— this round's only backend change, `incoming_invites`, is covered by
extending an existing test rather than adding a new one) ·
`cd mobile && npx tsc --noEmit` (type‑check).

---

### Self-hosting OSRM (replaces the rate-limited public demo server)

`OsrmRouter` already points anywhere via `OSRM_BASE_URL` — no code change
needed, just stand up your own server and set the env var. A
`docker-compose.yml` for the standard OSRM toolchain (extract → partition →
customize → routed) lives at `backend/docker/osrm/`:

```bash
cd backend/docker/osrm
# Grab a .osm.pbf extract covering wherever your users actually are — the
# seed pool is San Francisco, so e.g. Geofabrik's "california-latest" works,
# but a smaller metro extract processes much faster if that's all you need:
#   https://download.geofabrik.de/north-america/us/california-latest.osm.pbf
curl -L -o map.osm.pbf <your .osm.pbf URL>

docker compose run --rm osrm-extract     # one-time preprocessing (a few GB RAM, several minutes)
docker compose run --rm osrm-partition
docker compose run --rm osrm-customize
docker compose up -d osrm-routed         # routing server on :5000
```

Then point the backend at it:

```bash
export OSRM_BASE_URL=http://localhost:5000
export ROUTING_PROVIDER=osrm   # optional: also use it for MATCHING, not just map geometry
```

`ROUTE_GEOMETRY` defaults to `osrm` already, so once `OSRM_BASE_URL` is set
the map's route lines come from your own server immediately — only flip
`ROUTING_PROVIDER` to `osrm` too if you also want the matcher's feasibility
math (not just the drawn route) to use real road times instead of Haversine.
Re-run extract/partition/customize whenever you swap in a different region's
extract. **Not provisioned or run in this session** — no internet access to
download an OSM extract or a place to host the server from here; this is the
ready-made path for whoever deploys it.

---

## API

| Method | Path | Purpose |
|--------|------|---------|
| `POST` | `/signup` · `/login` | accounts → `{token, username}` (token = user id) |
| `DELETE` | `/account?owner=<id>` | **permanently delete** an account and all its events |
| `GET`·`PUT` | `/profile` | read/update profile (phone, email, license, bio, neighborhood, saved home) |
| `GET` | `/events/{id}/rider-candidates?owner=<id>` | riders a driver could invite |
| `GET` | `/invite/preview?code=&owner=<id>` | look up a code's driver trip WITHOUT redeeming it (for prefill); 400 if it's your own code |
| `POST` | `/invite/redeem` | join a driver's event via their code (`{owner, code, my_event_id}`) — auto-accepts |
| `GET` | `/preview-route?owner=&rider_event_id=&driver_event_id=` | one pair's would-be carpool **with road geometry** (confirm-step map) |
| `GET` | `/events?owner=<id>` | a user's saved events, each with its match |
| `POST` | `/events` | save an event (`{owner, days, trip}`) → returns it matched |
| `PUT` | `/events/{id}` | edit one of your existing events in place (`{owner, days, trip, is_private}`) — same id/invite code |
| `DELETE` | `/events/{id}?owner=<id>` | delete one of your events |
| `GET` | `/events/{id}/candidates?owner=<id>` | drivers a rider event could ask (detour + preview) |
| `POST` | `/requests` | rider asks a chosen driver (`{owner, rider_event_id, driver_event_id, message?}`) |
| `GET` | `/requests/incoming?owner=<id>&status=pending` | ride requests sent to my driver events |
| `POST` | `/requests/{id}/respond` | driver accepts/declines (`{owner, decision}`) |
| `GET` | `/requests/{id}/messages?owner=<id>` | chat thread for a request (rider/driver only); marks it read |
| `POST` | `/requests/{id}/messages` | send a chat message (`{owner, body}`) |
| `GET` | `/chats?owner=<id>` | chat inbox: all my threads + `total_unread` (header badge) |
| `POST` | `/find-match` | match one trip against the pool (stateless) |
| `GET` | `/geocode?q=<address>` | address → coordinates (Nominatim) |
| `GET` | `/health` | liveness probe |
| `POST` | `/match` | raw engine over an arbitrary pool (tests/scripts) |

---

## Project layout

```
backend/
  app/
    models.py     # Pydantic: Trip, TimeWindow, Location, Carpool, StopTime
    matcher.py    # greedy engine: filters, feasibility, assignment, timeline, radius
    pool.py       # seed pool — real geocodable destinations (Everett MS, Dolores Park)
    db.py         # SQLite: events table + users (PBKDF2 salted passwords)
    geocoding.py  # Nominatim address lookup
    routing/      # RoutingProvider + Haversine + OSRM
    main.py       # FastAPI: auth, events, find-match, geocode, match
  scripts/        # offline demos
  tests/          # pytest (engine, API, routing, geocoding, persistence, auth)
mobile/
  App.tsx                 # auth gate, event list, map, confirm-before-submit
  src/
    api.ts                # typed client (auth, events, geocode)
    types.ts              # TS mirrors of API shapes
    LoginScreen.tsx       # login / sign-up
    CarpoolMap.tsx        # Leaflet + OpenStreetMap map in a WebView
    AddTripForm.tsx       # bottom-sheet form + confirmation screen
    theme.ts              # colors, icons, time/recurrence formatting
    presets.ts            # (legacy preset destinations; form now uses address search)
```

The map uses **Leaflet + OpenStreetMap in a WebView**, not `react-native-maps`,
because Google Maps fails to authorize under Expo Go. OSM needs no key.

---

## Status — what's built (all done & verified)

- [x] Data model + greedy matcher (feasibility, detour, per‑stop ETAs, 150 m
      destination radius)
- [x] FastAPI API; provider‑agnostic routing (Haversine + OSRM real roads/geometry)
- [x] Address geocoding (Nominatim) with type‑ahead suggestions
- [x] Mobile app on the Android emulator: OSM map, road routes, recenter button
- [x] **Single‑user, multiple events**, auto‑matched against a server‑side pool;
      see only your carpool + others heading your way (never unrelated people)
- [x] Trip‑entry form: address type‑ahead (home + destination), map‑tap home,
      **saved home**, day‑of‑week recurrence, **no‑double‑booking** conflict check,
      **confirmation screen** before submit
- [x] Map clarity: "You" gold‑ringed + labeled, per‑stop time labels (spread to
      avoid overlap), only your carpool shown, zoomed to your route
- [x] Persistence: SQLite (events + pool); survives reload
- [x] **Accounts**: real signup/login, PBKDF2 salted passwords (stdlib, no auth
      deps); events owned by the logged‑in user; persistent session; log out
- [x] **Accept / decline ride requests**: posting a rider event sends a *pending*
      request to the best‑fit driver (`requests` table, lifecycle
      `pending`/`accepted`/`declined`); driver has an incoming‑requests list with
      Accept/Decline; rider sees "waiting / accepted / declined"; both poll every
      8 s. The driver's carpool only contains **accepted** riders (the matcher no
      longer auto‑groups). Trips carry the owner's **username** so each party sees
      who's driving / being picked up. Endpoints `GET /requests/incoming`,
      `POST /requests/{id}/respond`.
- [x] **Detail views**: tap a ride request to see full rider details, the **added
      detour** and a **"route if you accept" preview timeline** (with Accept/Decline);
      tap an event to see its itinerary, status and **who's in the car**. Tapping a
      co‑rider centers the map on their pin and opens their info popup.
- [x] **AM/PM time entry** and 12‑hour display throughout; per‑pickup grace shows
      ETAs as ranges.
- [x] **Rider picks the driver**: posting a rider event lists **candidate drivers**
      (`GET /events/{id}/candidates`, cheapest detour first, each with ETA/preview);
      the rider sends a request to the one they choose (`POST /requests`) with an
      **optional note**. (Replaces auto best‑fit.)
- [x] **Share‑with‑others toggle**: riders can opt out of sharing (`share_ok`,
      default on); the matcher then only seats them alone and they aren't offered
      occupied cars.
- [x] **Map pending overlay**: a driver sees pending requests as **dashed amber
      routes + "Pending" pins** alongside their confirmed carpool.
- [x] **Co‑rider change badge**: when a new rider is added to your accepted car, the
      event shows "● N new in your car"; you can open it or cancel the ride.
- [x] **Cancel a request**: rider cancels a pending/accepted ride (confirm dialog +
      optional note); they drop out of the car (seat freed) and return to choosing.
      The driver gets a dismissable **cancellation notice** with the note.
      Endpoints `POST /requests/{id}/cancel`, `DELETE /requests/{id}`.
- [x] **Privacy on the map**: only YOU, your confirmed carpool, and (as a driver)
      people who explicitly requested you are plotted — strangers' homes are never
      shown (others are a count only).
- [x] **Per‑end AM/PM** on every time field (a window can cross noon, 11:55 AM–12:05 PM).
- [x] **Profiles + contact info**: account settings (gear icon) for phone, email,
      license, and a **saved home** that prefills the form and follows your login
      (`GET/PUT /profile`); save shows **Saving… → Saved ✓**; profile opens on signup.
      A car‑mate's contact shows once a ride is confirmed; a driver's contact when a
      rider is choosing them; a rider's on their request.
- [x] **Driver invites riders (symmetric)**: a driver's event detail has **"Find
      riders to invite"** (`GET /events/{id}/rider-candidates`); inviting sends a
      `initiated_by="driver"` request; the **rider** then accepts/declines it from
      their inbox. The request model now tracks who initiated and routes the decision
      to the **other** party. Rider event shows a "📨 N ride offers" badge; driver
      event shows "Invited (waiting): …". The button also surfaces on the **main
      screen** itself under "Waiting for riders" (not just inside the event detail
      sheet), so a driver with no carpool yet doesn't have to open the detail
      sheet to find it.
- [x] **Route map preview**: the request/invite confirm step shows a **mini‑map** of
      the proposed route (plus the text itinerary), for rider and driver alike. The
      map draws the **actual road route** (OSRM geometry, fetched on‑demand for the
      chosen pair via `/preview-route`), not a straight line. The **dashed amber
      pending‑request overlay** on the main map likewise follows real roads now
      (`_accept_preview` carries geometry; the map prefers `route_geometry`).
- [x] **Tappable "Choose driver"** chip on the event row, and the action also lives in
      the event detail modal.
- [x] **Riders can ask multiple drivers at once** — a rider event holds several
      pending asks; the event row shows **"⏳ Waiting on N"**, the detail sheet lists
      each driver with a per‑ask **Cancel**, and **"Ask another driver"** adds more.
      When one driver **accepts**, the rider's other pending asks are **auto‑cancelled**
      (`respond` returns `siblings_cancelled`) so two drivers never hold a seat for the
      same rider. Asking again after a ride is confirmed is refused (409); already‑asked
      drivers drop off the candidate list.
- [x] **Chat** — per‑request message threads (`messages` table; `GET/POST
      /requests/{id}/messages`, rider+driver only). Works while **pending** ("can you
      leave 5 min earlier?") and after accept. `ChatModal.tsx` polls every 4 s (no push
      in Expo Go).
- [x] **Chat inbox + unread badges** — `message_reads` table tracks last‑read per
      thread; `GET /chats` returns every conversation + `total_unread`. A 💬 header icon
      opens the inbox (`ChatListModal.tsx`) and shows the unread count; opening a thread
      clears it. Each event carries `chat_targets` (everyone you can message about it,
      with per‑thread unread): the event detail has a **Chat** section listing them, and
      the event **row** shows "💬 N new messages". The optional request **note now seeds
      the chat thread** (so it's part of the conversation, not just the request card).
      Driver↔accepted‑rider chat works via `chat_targets` now too. Each target carries
      its request `status`, so the Chat section labels anyone still undecided
      **"(pending)"** — you can tell at a glance who you're waiting on vs. confirmed.
- [x] **Cancel confirmation** — removing an event / cancelling a ride or a pending ask
      prompts a native **"Are you sure?"** dialog first.
- [x] **Multi‑rider combined preview + reorder** — a driver event with 2+ people
      across its **accepted riders + pending requests combined** (not pending alone
      — the common case is one already in the car, one more asking) sees a
      **"Pickup order"** section in the event detail sheet: reorder with ▲/▼
      (pending ones tagged "(pending)"); every move **automatically** fetches the
      combined route+timeline for that exact pickup sequence — no separate
      "Preview" button to click (`GET /events/{id}/multi-preview?rider_event_ids=...`,
      comma-separated, in order). Backend checks seats and `share_ok` up front,
      then proves feasibility for that specific order (not the greedy matcher's
      own choice) via `feasible_schedule`/`build_timeline`, reporting
      `feasible: false` with a reason when no departure time fits.
- [x] **Mandatory profile before first event** — a phone number is now required
      (the one field carpool partners actually need to reach you). The profile
      sheet opens on signup and **can't be dismissed** until a phone is saved
      (`ProfileScreen`'s `required` prop hides Close and disables backdrop-dismiss);
      tapping "Add an event" with an incomplete profile (any account, not just new
      signups) opens the profile sheet instead of the form. Email, license, and
      saved home stay optional.
- [x] **Profile: name + age** — first name, last name, and age, alongside the
      existing contact fields (all optional). First/last name now surface
      everywhere a contact card does (car members, request details, driver-picker
      confirm step) so co-riders see a real name next to phone/email, not just a
      username.
- [x] **Commit a new pickup order for a CONFIRMED carpool** — `/multi-preview` only
      ever previewed; now a driver whose order is made up entirely of
      **already-accepted** riders gets a **"Save this order"** button after
      previewing one, which pops a native confirm ("this updates your scheduled
      route for everyone in the car," with the new ETA) and, on confirm, calls
      `POST /events/{id}/reorder` (`rider_event_ids` must be exactly the current
      accepted set). The backend re-validates feasibility before persisting (a
      `pickup_orders` table keyed by driver event id) and refuses unchanged if it
      doesn't fit; the saved order is honored on every future `GET /events`
      (`_carpool_for_saved_order`, with automatic fallback to the matcher's own
      ordering if a saved order's riders changed enough to make it infeasible).
- [x] **Live car tracking** — a driver with at least one accepted rider gets a
      **"Share my live location"** toggle (`expo-location`, foreground permission
      only); while on, it polls the device GPS every 15 s and posts to
      `POST /events/{id}/location`. Confirmed riders see it as a black 🚗 pin on
      the map (`EventOut.driver_location`, read on the existing 8 s `/events`
      poll — no push, no background location) plus a "Driver location updated
      Ns ago" line in the event detail. The pin is updated **in place** in the
      Leaflet WebView (`window.setLiveDriver`) rather than reloading the whole
      map, so polling doesn't reset the rider's zoom/pan. A `driver_locations`
      SQLite table (one row per driver event, overwritten each update) backs it;
      cleaned up on event delete.
- [x] **Richer profiles: car details + photo + driver rating** — completes the
      roadmap item (name/age were already done). Car make/model/color/plate
      (optional, "only if you drive") and a profile photo (`expo-image-picker`,
      stored as base64 JPEG — no separate file server needed for this size of
      app) now round-trip through `/profile` and surface on every contact card
      (car members list, driver-picker candidates/confirm step, request detail) —
      car + rating only shown when the contact is a **driver**. A rider rates
      their driver 1-5 stars (★ tap UI) on a **confirmed** ride only, via
      `POST /requests/{id}/rate` (one rating per ride; re-rating replaces it,
      doesn't add a second); a `ratings` table backs the average shown
      everywhere as "⭐ 4.5 (12)".
- [x] **Full-screen Profile, Chats, and chat thread** — `ProfileScreen`,
      `ChatListModal`, and `ChatModal` no longer render as bottom sheets over a
      dimmed backdrop; each is its own full screen (slide-in, no backdrop,
      `paddingTop: 56` to clear the status bar). `ProfileScreen` also gained a
      **tab switcher** — "👤 Profile" (name/age/photo/contact/home, what every
      rider needs) and "🚗 Driver" (license + car make/model/color/plate, only
      relevant if you drive) — instead of one long mixed form; one **Save
      profile** button at the bottom saves both tabs at once.
- [x] **Chat history survives a cancelled ride or a deleted event** — previously,
      deleting an event (or a driver dismissing a "cancelled" notice) hard-deleted
      the linked `requests` row, which silently orphaned any chat thread on it (the
      messages stayed in the DB but nothing could reach them). Now: `delete_event`
      only deletes request rows with **no** messages outright; one with messages
      is marked `status='cancelled'` instead, so it drops out of active
      pending/accepted lists for the other party but keeps showing up in `/chats`
      for both. `delete_request` (the notice-dismiss endpoint) similarly keeps a
      messaged row, marking it `notice_dismissed_by=<owner>` (a new column) so it
      clears from *that one party's* cancelled-notices list without touching the
      conversation. `ChatListModal` rows also now label `cancelled`/`declined`
      threads, not just pending/accepted.
- [x] **"✓ Done" + auto-close after saving a pickup reorder** — `MultiRiderPreview`'s
      "Save this order" button now shows "✓ Done" for ~700 ms after a successful
      save, then automatically closes the event detail sheet (`onDone`, threaded
      from the same `onClose` `DetailModal` already had) — no extra tap needed to
      get back to the main screen.
- [x] **Address bar shows the chosen address, highlighted green, tap to edit** —
      Home and Destination in the add-event form used to show a separate
      "Home set: …" / green caption line below the search box once you picked
      something. Now picking a result (or tapping the map for Home) replaces the
      whole search bar with a single green-bordered, green-text confirmed bar
      reading "📍 {address}" — tapping it re-opens the search box to change it.
- [x] **Loading overlay + "✓ Done" for laggy delete/cancel actions** — removing an
      event, cancelling a confirmed ride, and cancelling one pending ask now show
      a full-screen dim-and-spinner overlay for the round trip, ending on a brief
      "✓ Done" before clearing — instead of a static screen with no feedback while
      the network call + refresh are in flight.
- [x] **Private/public events + invite code (driver events only)** — an event
      can be marked **private** at creation (`AddTripForm`'s Public/Private
      visibility selector); a private event is **hidden** from everyone else's
      candidate matching and "others heading your way" (`events_excluding_owner` /
      `trips_excluding_owner` filter `is_private = 0`) — the only way in is the
      owner's **6-character invite code**. Every event gets a code generated at
      creation (`db.add_event`) regardless of visibility, but **only DRIVER
      events show/share theirs** (`InviteCodeShare` is gated on `isDriver`) —
      sharing one as a rider wouldn't make sense, since there's nothing for the
      other party to "join." Whoever has a driver's code redeems it
      (`POST /invite/redeem`, "🔑" header button) using one of their own
      **rider** events — if they don't have one yet, "Create event" opens the
      normal add-event form (defaults to rider) and finishes the redemption
      automatically once it's saved (`pendingRedeemCode` in App.tsx). Redeeming
      creates a normal rider-initiated `requests` row, so accept/decline and
      chat work completely unchanged from there. The driver sees **"✓ Redeemed
      by {name}"** once someone uses their code (`requests.via_invite_code`
      tracks which redemption created the link; `EventOut.invite_redeemed_by`).
      Redeeming your own code, a non-driver's code, or redeeming with a
      non-rider event, are all rejected (400).
- [x] **Agenda-style event list (Today / Tomorrow / weekday)** — events are
      recurring weekly slots (`days`), not date-stamped occurrences, so there's
      no real "today vs. tomorrow" in the data — but the list now groups your
      events under **"Today," "Tomorrow,"** then each remaining weekday name
      (`groupEventsByUpcomingDay` in App.tsx), soonest first within a day. An
      event recurring on several days (e.g. Mon/Wed/Fri) intentionally appears
      under **each** of its days — this answers "what do I have Wednesday?"
      directly instead of making you open every event to check. One-time
      events (`days: []`) get their own trailing "One-time" section. Purely a
      render-time grouping — no schema or matching change.
- [x] **A real calendar date on every event** — `AddTripForm` previously baked
      every trip's pickup/arrival timestamps to a hardcoded dummy date; there
      was no way to say *which* day a one-time event is, only its recurring
      weekdays. A new **Date** field (typed as `M/D/YYYY`, defaulting to today)
      supplies the actual date portion of the trip's ISO timestamps — no backend
      schema change needed, since `Trip.pickup`/`arrival` were always full
      ISO datetimes. Shown on the review/confirm screen too.
- [x] **Pending asks render as full event cards, not a one-line status** — a
      rider's outstanding asks (in the event detail's "Pending" section, and on
      the main screen's "⏳ Waiting" panel) now show the same itinerary/ETA detail
      a confirmed carpool would (`PendingAskCard`, amber-colored to read as
      "not confirmed yet"), instead of just a driver name. Backend computes a
      `preview_carpool` for each pending `OutgoingRequest` (reusing the existing
      `_accept_preview` helper, the same one driver-side incoming requests use).
- [x] **Visibility picker instead of a checkbox** — `AddTripForm`'s Public/Private
      choice is now two tappable boxes (mirrors the role picker), each showing
      its own description, instead of a checkbox + confusing checkmark.
- [x] **Fixed: keyboard stayed up after picking an address suggestion** —
      `pickHome`/`pickDest` in `AddTripForm` now call `Keyboard.dismiss()`
      themselves; previously only form-unmount and "Review" dismissed it, so
      picking a destination from the type-ahead list left the keyboard open.
- [x] **Fixed: events crossing midnight were wrongly rejected** — `AddTripForm`
      validated arrival-vs-departure as same-day minute math, so a perfectly
      normal late trip (leave 11:50 PM, arrive 12:05 AM) failed with "Arrival
      must be after departure." Now: if the arrival window's clock time is
      *earlier* than the pickup window's, it's treated as the next calendar
      day (`overnight` check in `validate()`, the arrival ISO timestamps get
      `date + 1`) instead of being rejected. The review screen flags it
      ("…(next day)") so it's not a silent surprise.
- [x] **Tap-to-pick calendar for the Date field** — `AddTripForm`'s Date field
      can still be typed directly, but tapping it (`onFocus`) now also opens an
      inline month-grid calendar (`CalendarPicker`, prev/next month arrows, today
      highlighted) — no new native dependency, built from plain `View`/`Pressable`.
- [x] **Removed dead UI**: the "Have an invite code?" modal no longer shows a
      scrollable list of your events to pick from (it just silently uses your
      default event, displayed as a one-line "Will be linked to…" instead of a
      whole list/box); a pending ask's card no longer shows a "Loading route
      preview…" placeholder line while its preview is still in flight — it now
      simply shows nothing extra until the preview arrives.
- [x] **Recurrence-aware matching** — the engine used to ignore `days`
      entirely; a Monday-only rider could be offered, request, or even accept
      a weekend-only driver. New `days_overlap(days_a, trip_a, days_b, trip_b)`
      in `matcher.py`: a recurring event's compatible days are its own `days`
      set; a one-time event (`days: []`) is pinned to the single weekday of its
      own trip date (`trip.pickup.earliest.weekday()`, converted to the app's
      `0=Sun..6=Sat` convention). Two events are compatible if those day-sets
      share at least one day. Enforced in `/candidates`, `/rider-candidates`
      (driver/rider lists filter out day-incompatible events), "others heading
      your way" (`_others_to_dest`), and the shared request-creation gate
      (`_create_request_checked`, used by both `POST /requests` and
      `POST /invite/redeem` — a 409 either way) so an invite code can't be used
      to bypass it either. Seed-pool trips keep `days=[0..6]` (every day, set
      by `reseed_pool`), so they remain compatible with anyone, preserving the
      existing demo behavior.
- [x] **Notify on a new potential match** — `App.tsx` diffs each event's
      `others_to_destination` ids between polls (`seenOthers` ref, same
      pattern as the existing co-rider "N new in your car" detector) — no
      extra network call, since that list already comes back on every
      `GET /events` poll. A NEW id appearing badges the row: "🆕 N new heading
      your way — tap for details" (between the "📨 N ride offers" and default
      "Tap for details ›" rungs of the row's badge priority). Shown for any
      driver event (more riders are useful even with some already accepted)
      and any rider event that doesn't yet have an accepted ride. Opening the
      event's details acknowledges it (clears to 0), same as the co-rider
      badge. This is a coarser signal than the full candidate list (no
      detour/seat math — that still only runs when you actually open "Choose
      a driver"/"Find riders to invite") but needs zero extra polling.
- [x] **Notify on cancellation, symmetric for both parties** — the real gap
      was that only the request's INITIATOR could ever cancel
      (`db.cancel_request` checked `initiated_by` against the actor), so a
      driver who'd accepted a rider's ask had no way to back out at all, and
      cancellation notices (`requests_to_decide`-based) only ever reached the
      DECIDER — meaning a rider-initiated ride backed out of by the driver
      would tell nobody. Fixed: once a request is **accepted**, EITHER party
      can cancel it (`cancel_request` now allows `rider_owner` OR
      `driver_owner`, not just whoever initiated; PENDING asks still cancel
      initiator-only, since the decider should accept/decline those instead).
      A new `cancelled_by` column + `db.cancellation_notices_for(owner)`
      notify the COUNTERPART regardless of who initiated — `_request_out` was
      also fixed to compute the counterpart from `owner`'s actual row
      membership (rider vs. driver) instead of `initiated_by`, since that was
      silently wrong for this exact case. Drivers can now drop ONE specific
      accepted rider from their car (`EventOut.accepted_request_ids` maps
      rider event id → request id; a "Cancel" link sits next to that rider in
      "Who's in this car") without touching the rest of the carpool. The
      existing "Cancellations" banner (already prominent, top of the main
      screen) now reads correctly either direction: "{name} (your driver)
      cancelled" or "{name} (a rider) cancelled," using the actual canceller's
      name (`cancelled_by_username`) instead of always assuming the rider.
- [x] **Pending asks: map moved into the detail view, simplified main panel** —
      the main screen's "⏳ Waiting" panel no longer shows the full
      itinerary/cancel/message card per pending ask (that duplicated what
      "tap for details" already shows and read as visual clutter) — it's back
      to just the status box + "Request another driver." The detail modal's
      "Pending" section (`PendingAskCard`) now shows MORE instead: a real map
      of the proposed route (`CarpoolMap`, reusing the geometry already on
      `preview_carpool`) alongside the timeline/ETA, message, and cancel.
- [x] **Address autocomplete from previously-used addresses, Home/Destination
      kept separate** — `AddTripForm` remembers every address picked in two
      independent AsyncStorage-backed lists (`recentHomes`, `recentDestinations`,
      each capped at 8, most-recent-first, deduped by label) — a past home is
      rarely a sensible destination and vice versa, so mixing them was just
      noise. When the Home or Destination search box is empty, its own
      "Recent" section shows above the live geocode results.
- [x] **Map pin pointers (leader lines instead of bare overlapping circles)** —
      `CarpoolMap.tsx`'s `spread()` already fanned out markers sitting at
      (nearly) the same coordinate so they don't hide each other, but a fanned
      pin no longer sat on its true location with no visual indication. Now
      every fanned-out marker gets a thin dashed leader line (in its carpool's
      color) back to the real coordinate, plus a small dot marking the actual
      spot — so an offset pin still clearly "points at" where the house really
      is instead of just floating nearby.
- [x] **Delete account** — `DELETE /account?owner=<id>` deletes every one of
      the account's events (reusing `delete_event`'s existing chat-preserving
      cleanup) then the `users` row itself. `ProfileScreen` has a "Danger
      zone" with a **two-step** confirm (`Alert.alert` twice — "delete
      account?" then "are you absolutely sure?") before calling it; the app
      logs out automatically afterward since there's nothing left to show.
- [x] **Settings close button, top right** — `ProfileScreen`'s "Close" text
      link is now a round ✕ icon button, more visibly a "close this screen"
      affordance.
- [x] **Invite-code redemption rebuilt: always creates a matching new event,
      autofills everything, and auto-confirms (no accept needed)** — the
      previous design let a redeemer attach a code to any of their EXISTING
      rider events, even one for a completely different destination/time,
      which would create a nonsensical pairing (nothing actually validated
      that they matched). Replaced with: `GET /invite/preview?code=` looks up
      a code's driver trip (destination, time windows, recurrence, privacy)
      WITHOUT redeeming it; the "Have an invite code?" modal shows that
      preview (including 🌐/🔒 visibility) and a "Continue" button opens the
      normal add-event form **prefilled and locked** to those exact
      destination/date/recurrence/time values (`EventPrefill`,
      `prefillFromDriverTrip` in `AddTripForm.tsx`) — only Home, party size,
      share preference, and visibility stay editable, since those are the
      rider's own choices and the rest MUST match the driver's trip to form a
      coherent carpool. Saving that new event automatically finishes the
      redemption (`pendingRedeemCode` plumbing, unchanged from before).
      `POST /invite/redeem` now also **auto-accepts** the resulting request
      (`db.set_request_status` called server-side right after creating it) —
      the driver already agreed to this specific person by sharing the code,
      so there's no separate decision left to make, unlike browsing
      candidates where the driver hasn't agreed to anything yet.
- [x] **Fixed: "Pinned on map" instead of a real address, forever** — `addEvent`
      only ever persisted the saved home's `{lat, lng}`, never its label, so
      `savedHomeLabel` was always stale/null and the confirmed Home bar showed
      the generic "Pinned on map" even after repeatedly picking a real
      address by search. Now the actual picked label flows through
      `onPickLocation(lat, lng, label?)` → `pendingHome.label` →
      `saveHome({..., label})`, so the next form open prefills the real text.
- [x] **Date field is click-only, no typing** — the Date row is now a plain
      `Pressable` showing the current value; tapping it only opens the
      calendar grid (typing it directly was removed, since the calendar
      picker added earlier in the session was meant to replace that, not sit
      alongside it).
- [x] **Visibility moved above the "share with other riders" checkbox** in
      `AddTripForm`, per request — no functional change, just reordered.
- [x] **Public/private now shown wherever a ride's status is** — the event
      row's subtitle (🌐/🔒 prefix), the event detail's status header, and the
      invite-code preview card all show visibility, not just the add-event
      review screen (which already had it).
- [x] **Account deletion no longer breaks chat history** — `delete_user` used
      to hard-`DELETE` the `users` row, which silently orphaned
      `get_username` lookups for any chat thread the chat-persistence cleanup
      had deliberately kept around — the other party's name in `/chats` and
      cancellation notices would read "Someone" forever. Now it soft-deletes:
      every profile field is blanked and a `deleted_at` column blocks login,
      but the row (and username) stays, so historical attribution keeps
      working. `bio`/`neighborhood` were added to the profile at the same
      time (see below) and are blanked here too.
- [x] **Own invite code rejected at the input step, not after a whole
      prefilled-form detour** — `GET /invite/preview` now takes `owner` and
      403s immediately if the code is the caller's own, instead of only
      `POST /invite/redeem` catching it after the user had already gone
      through preview → prefilled form → save.
- [x] **Copy button next to the invite-code Share button** — `InviteCodeShare`
      (event detail) and the "Event added" alert (right after creating a
      driver event) both gained a "Copy" action (`expo-clipboard`) alongside
      the existing "Share".
- [x] **Driver can see and cancel pending invitations** — `pending_invites`
      was display strings only (no request id), so there was no way to
      withdraw an invite sent to a rider who hadn't replied yet — even though
      `POST /requests/{id}/cancel` already allowed the initiator to do exactly
      that. New `EventOut.pending_invite_requests` (request id + username)
      backs a real list with a Cancel link per invitee in the event detail,
      replacing the old one-line "Invited (waiting): …" text.
- [x] **Per-event "invite riders" action, not just on the bottom panel**
      (superseded the next day by the full `EventRow` redesign below, which
      replaced the chip this originally added with an inline text line —
      kept here for history).
- [x] **Tap a candidate's name to view their profile** — in "Choose a
      driver"/"Find riders to invite," tapping a row's name (not the
      Request/Invite button) opens a read-only `ProfileViewModal` (photo,
      name, rating + car if a driver, neighborhood, bio) built from the
      `ContactOut` the candidate list already carries — no extra fetch.
- [x] **Profile: bio + neighborhood** — two new optional free-text fields,
      editable in `ProfileScreen`'s Profile tab, surfaced on `ContactOut`
      (car-mates, candidates, request details) and the new profile-view
      modal. "Connections" between users was raised as a related idea but
      deliberately not built — out of scope for this pass.
- [x] **Fixed: recurring events created on different real-world dates could
      never match** — a significant, pre-existing matching bug, found while
      answering a user question about the Date field. A recurring event
      (`days` non-empty) stores the literal calendar date that happened to be
      showing when it was created — meaningless for a "every Tuesday" event,
      EXCEPT the matcher's feasibility check (`feasible_schedule`) compares
      ABSOLUTE datetimes, not time-of-day. Two perfectly compatible "every
      Tuesday, 7:30 AM" events created on two different real dates would
      silently fail to ever match — `days_overlap` said yes, feasibility said
      no, with no error, just "no match." Fixed in `db.py`:
      `_normalize_recurring_trip` re-dates every RECURRING trip (one-time
      events untouched) to the same fixed anchor the seed pool already uses
      (`2026-06-23`) at every read site (`get_event`, `list_events`,
      `events_excluding_owner_with_days`) — creation date becomes irrelevant
      for matching, which is what "recurring" should mean. New regression
      test creates a driver/rider pair two weeks apart on the calendar and
      confirms they still match and accept.
- [x] **Redesigned the Date/Repeats relationship in `AddTripForm`** — directly
      answers "if my date is Monday but I check Tuesday, is that invalid?"
      Now: the Date picker only appears for a ONE-TIME event (no days
      checked) — the instant any day is checked, the Date field disappears
      entirely (a hint explains why), since recurring events have no single
      date the way the fix above formalizes. Review screen and the
      invite-redeem locked summary both hide the Date row the same way.
- [x] **Role picker has no default** — `AddTripForm`'s rider/driver segment
      control used to default to "Rider"; now neither is selected until
      tapped, and Review is blocked with an explicit error until one is
      chosen.
- [x] **A driver removing a rider (or any other action from an open detail
      sheet) now updates live** — previously `detail` (the open event-detail
      sheet's data) was a one-off snapshot, so actions taken from inside it
      only visibly applied after closing and reopening. `refresh()` now
      re-syncs any open detail sheet from the freshly-fetched event list on
      every poll/action, not just a hand-patched special case for one action.
- [x] **Tap a car member's name to view their profile** — `CarMembers`
      ("Who's in this car") now opens the same `ProfileViewModal` on tap;
      "Map ›" (recenter the map on them) became its own separate tap target
      instead of sharing the whole row.
- [x] **Date shown in a one-time event's detail sheet** — the detail rows
      (Destination/Repeats/Pickup/Arrive by/Party size) never actually showed
      the calendar date, only "Repeats: One-time." New `theme.ts` `dateLabel`
      helper adds a Date row (e.g. "Mon, Jun 29") for one-time events.
- [x] **Removed a redundant "Choose driver" status box** — a rider event with
      no request yet showed both a small "Choose driver" status box AND the
      big "Choose a driver" button right below it. The box (just for that one
      transient state) is gone; the button alone is enough.
- [x] **Reworked the "new heading your way" badge into a persistent match
      count** — it was a diff-based "seen before?" detector that cleared the
      moment you opened the event's details, regardless of whether you'd
      actually acted on it — so cancelling on someone you'd already matched
      with (after having opened the event once) made it look like the badge
      vanished BECAUSE of the cancellation, when really it was cleared much
      earlier just by viewing. Replaced with a plain, always-accurate count
      straight off `others_to_destination.length` — "👥 N rider/driver
      match(es)" — no seen-tracking, no acknowledge-on-open, nothing to
      silently go stale.
- [x] **`EventRow` redesigned: confirmed riders get a real line, the side
      chip is gone, and each row's action is unambiguous** — the old design
      had ONE tiny chip on the right that doubled as a status display AND
      (for drivers) the only per-row way to invite riders; with several
      driver events, a shared "Find riders to invite" button at the bottom
      of the screen (tied to whichever event was `selected`) was the only
      OTHER way in, and which event it targeted wasn't obvious. Now: a
      confirmed driver event shows "✓ Confirmed: name, name" directly in the
      row; an unmatched one shows a plain "Find riders to invite ›" text
      line that acts on THAT exact event; a rider with no request shows
      "Choose a driver ›" the same way. The bottom panel's matching action
      buttons (Request another driver / Choose a driver / Find riders to
      invite) were removed outright now that they're fully redundant with —
      and were the actual source of the ambiguity that — the per-row actions
      replace; its purely informational displays (matched summary,
      `CarpoolCard`, waiting/no-match text) are untouched.
- [x] **Date field is permanent again, now paired with "Repeats every X"** —
      reverted the previous day's "hide Date once recurring" change per
      explicit feedback ("I don't want the date section deleted"). The Date
      box now reads e.g. "6/29/2026 · Repeats every Tue" once any day is
      checked, instead of disappearing; the Review screen and the
      invite-redeem locked summary both always show Date again too. The
      underlying backend fix ([[idea-recurring-date-normalization-fix]] in
      memory) that makes a recurring event's literal date irrelevant to
      MATCHING is untouched — this is purely a display reversal.
- [x] **Fixed: a rider event with an incoming driver invite showed no driver
      on tap** — the "📨 N ride offer(s)" badge was accurate, but the event's
      own `outgoing_requests`/`request_status`/`driver_username` are all
      blind to driver-INITIATED invites by design (those live in
      `pending_invites_for_rider`, a separate query) — so opening the event
      itself showed nothing. New `EventOut.incoming_invites` (same shape as
      `outgoing_requests`) carries the driver-initiated pending invite(s)
      with a full route preview; a new `IncomingInviteCard` (mirrors
      `PendingAskCard` but with Accept/Decline instead of Cancel) renders
      them directly in the event's detail sheet. The badge text changed from
      "— see requests above" to "— tap for details" to match.
- [x] **Hover highlight on web** — the main screen's event row and each
      row's inline action text now highlight on mouse hover (`onHoverIn`/
      `onHoverOut`, a no-op on iOS/Android — `Pressable`'s style-callback
      `hovered` flag isn't in the core RN type defs, so this avoids that
      entirely rather than fighting the types).
- [x] **Candidate-row button renamed "Invite"/"Request" → "View more"** — in
      "Choose a driver"/"Find riders to invite," tapping a candidate's row
      button never actually sent anything — it opens the confirm step (route
      preview, contact card, optional note); the real send action is the
      confirm screen's "Send invitation"/"Send request" button. The row
      button's old label implied it already acted; renamed for accuracy.
- [x] **Main screen restructured: Confirmed / Unconfirmed, not by day** —
      replaced the day-of-week agenda grouping (Today/Tomorrow/weekday)
      with a top-level **✓ Confirmed** / **Unconfirmed** split (each
      soonest-pickup first) — on a carpool-safety app, "is everyone sorted?"
      is a more actionable question than "what's on Wednesday," and with
      several events the day grouping didn't make it any clearer which ones
      still needed attention. New `isConfirmedEvent`/
      `groupEventsByConfirmation` helpers (driver: has ≥ 1 accepted rider;
      rider: request accepted); the old `groupEventsByUpcomingDay` was
      removed outright, not kept alongside.
- [x] **Pickup/ETA summary inline under each confirmed event** — the
      "You're picked up / Arrive (ETA)" boxes used to live in a single
      bottom panel tied to whichever event happened to be `selected` —
      confusing with more than one confirmed event at a time (which one is
      it about?). New `ConfirmedSummary` component renders them directly
      under EVERY confirmed event's own row; the bottom panel now only
      covers the unconfirmed states (waiting/choosing/declined/no-match),
      guarded by `!isConfirmedEvent(selected)`. The fuller itinerary card
      (`CarpoolCard`, with the per-stop timeline) was deliberately NOT
      inlined — still one tap away via the row's own detail sheet — and was
      dead code after this change, so it was deleted along with its
      now-unused styles.
- [x] **Light visual pass, Life360-inspired** — friendlier, not a
      restructure: the app's one primary blue (`#2563eb`, ~28 call sites
      across 7 files) became a slightly warmer `#3B6FF0`; the main
      container background went from pure white to a soft `#f7f8fc`; event
      rows, the confirmed-summary box, pending-invite cards, and
      cancellation notices all got bigger corner radii (10–12px → 14–16px)
      and a subtle drop shadow instead of a flat 1px border; the header's
      icon buttons became true circles on a light-gray fill (no border);
      the "+ Add event" button became a pill with a soft colored shadow;
      the Confirmed/Unconfirmed section labels are now colored green/amber
      to match their status. Scope was deliberately kept to color/shape/
      depth only — no layout restructuring (e.g. no bottom nav bar), per
      explicit direction to keep this a "light pass."
- [x] **Itinerary toggle under the inline confirmed-summary** — after seeing
      the Confirmed/Unconfirmed redesign rendered, the user asked for the
      itinerary back under the summary boxes (a partial revision of the
      "just the two boxes" scope from the previous batch). `ConfirmedSummary`
      gained a "▼ Itinerary" toggle that expands the same `Timeline`
      component used in the full detail sheet — collapsed by default so it
      doesn't bloat the row by default, one tap to see stops.
- [x] **Route map added to the event detail sheet** — the confirmed section
      of `EventDetailBody` showed an itinerary list but no map, even though
      `PendingAskCard`/`IncomingInviteCard` both already embed one — added a
      `CarpoolMap` (height 180) right above "Itinerary," labeled "Route."
- [x] **Reduced header top padding** — `header`'s `paddingTop` was a
      hardcoded `56` (a guess at status-bar/notch clearance) with no real
      safe-area awareness (`react-native-safe-area-context` isn't a
      dependency); dropped to `24` per "there's extra whitespace on top."
      This is still a guess, not a true safe-area inset — if a real notched
      device clips the heading, the correct fix is adding
      `react-native-safe-area-context` and `useSafeAreaInsets()`, not a
      bigger magic number.
- [x] **Rider/Driver setup wizard** — before a profile's first save, a
      full-screen picker (`ProfileScreen`) shows two big tappable circles,
      "🧍 Rider" / "🚗 Driver" (multi-select, turns green when picked); a
      "Continue" persists the choice (`wants_rider`/`wants_driver` columns,
      nullable — both null means "never chosen yet," which is what makes the
      picker reappear) and reveals only the relevant profile tab(s) — the
      Driver tab is hidden if that role wasn't picked. A "Change" link on the
      main profile screen reopens the picker to revisit the choice later.
- [x] **Edit an existing event** — both rider and driver events can now be
      edited (previously only create/cancel/delete existed). A new "✎ Edit
      this event" button in the detail sheet opens `AddTripForm` in an edit
      mode (`EditInit`/`editInitFromEvent`) — every field stays editable
      except role (changing rider↔driver on an event that may already have
      live requests linked to it is a different operation, not an edit).
      Backend: `PUT /events/{id}` (`db.update_event`) overwrites the
      days/trip/visibility in place, keeping the same id and invite code.
- [x] **Chat: system messages for requests/invites/accepts + a "View event"
      link** — sending a ride request or invite, and accepting one, now post
      an automatic system message into the thread ("📨 requested a ride to
      X" / "✅ Ride accepted!"), so the chat always has a record of how the
      ride came together, not just whatever optional note was attached.
      `ChatSummary`/`ChatTarget` calls now carry the viewer's own event id;
      `ChatModal` shows a "📋 View event details ›" link that jumps straight
      to that event's detail sheet.
- [x] **Profile-completeness gate on picking a role** — `AddTripForm`'s
      Rider/Driver picker now checks the account's profile before letting the
      tap through: riding requires the full Profile tab (name/age/contact/
      home/bio); driving additionally requires license + car details. Picking
      an unready role shows an inline message instead of letting through an
      event nobody could be reached about, or a "driver" with no license/car
      on file.
- [x] **AddTripForm UX batch**: smart time defaults (leave-home defaults to
      now rounded up to the next 15 min; the other three fields follow a
      fixed +30/+30/+30 chain off whatever's typed into leave-home, so a
      sane window never has to be manually retyped); flexible time parsing
      ("1", "130" parse as 1:00/1:30, reformatted on blur); per-field red
      outline + auto-scroll-to-error replacing the old generic "Times must
      look like 7:30" message at the bottom; bigger Rider/Driver buttons;
      Date and Repeats always both shown in the detail sheet (was a bug —
      Date was hidden entirely for any recurring event); pending invites
      surfaced directly under the event title in the main list.
- [x] **Fixed: per-account recent addresses leaked across logins** — recent
      Home/Destination suggestions were stored under one global AsyncStorage
      key, so a fresh login on the same device inherited the PREVIOUS
      account's recent addresses. Keys are now namespaced by owner.
- [x] **Fixed: match-count badge counted the wrong role, and didn't account
      for privacy** — `_others_to_dest` counted ANY role heading the same
      way (so a rider's badge could include other riders, who can never
      actually become a match), which is why a "1 driver match" badge could
      show zero actual candidates in `/candidates`. Restricted to the
      opposite role; a private event's own badge is now suppressed
      entirely, since there's nothing those matches could turn into without
      sharing the invite code.
- [x] **Profile screen polish**: the "Danger zone" header/divider above
      Delete is gone (just the button remains); every Profile-tab field is
      now required except Neighborhood (marked "(optional)"); picking a home
      address now turns the field into the same green "confirmed" bar
      AddTripForm uses, instead of a plain text line; the ✕ close button is
      never hidden (it used to disappear entirely while a phone number was
      still required — it now always shows, popping an explanatory alert
      instead of silently doing nothing if you tap it before saving one).
- [x] **Switched the app's typeface to Nunito (Life360-inspired)** —
      `@expo-google-fonts/nunito` + `expo-font`, four weights loaded
      (`Nunito_400Regular/600SemiBold/700Bold/800ExtraBold`) via `useFonts`
      at the app root, gated behind the existing loading screen. Applied to
      every style across all 7 mobile source files that already declared a
      `fontWeight` (~90 occurrences, mechanically paired via the matching
      Nunito weight) — covers effectively all headings, buttons, titles, and
      labels. Plain unweighted body text (placeholders, hints) still renders
      in the system font, since React Native has no cascading "page default
      font" the way CSS does and a literal global override isn't a "light"
      change — flagged in memory as a known partial-coverage gap, not an
      oversight, in case a future pass wants full coverage via a shared
      `<Text>` wrapper component.

- [x] **Fixed: pending (not-yet-accepted) rides rendered with the CONFIRMED
      green route color on the map** — `your_carpool` is populated for both
      an accepted ride AND a tentative pending ask (so the rider can preview
      it), but the map only checked truthiness, not actual confirmed status.
      Added an `unconfirmedCarpools` prop/rendering path to `CarpoolMap.tsx`
      (same route/marker/label rendering as a confirmed carpool, but solid
      amber) and wired `App.tsx` to pick `mapCarpools` vs `unconfirmedCarpools`
      based on the existing `isConfirmedEvent()` helper.
- [x] **Fixed: a rider's pending-preview carpool ignored the driver's other
      already-accepted riders** — the preview only ever showed "you + the
      driver," dropping anyone else already in that car, unlike the (correct)
      accept-preview endpoint. `_event_out`'s rider branch now includes the
      driver's current accepted riders in the tentative preview too.
- [x] **Fixed: overlapping map tooltip labels** when two stops sit close
      together — permanent time-label tooltips now rotate to a different side
      (left/right/bottom/top) using the same collision index that already
      fans out close-together marker badges, instead of every label defaulting
      to the same fixed direction.

- [x] **Fixed: Leaflet was re-fetched from the unpkg CDN inside every map
      WebView on every (re)load** — with several maps mounted at once (event
      list, pending-ask cards, invite cards), this meant repeatedly
      re-downloading and re-parsing ~150KB of JS over the network before a
      map could even start rendering, the single biggest contributor to the
      app feeling laggy around maps. Leaflet 1.9.4's JS/CSS are now vendored
      locally (`mobile/src/vendor/leafletAssets.ts`, generated once from the
      CDN) and inlined directly into the WebView's HTML — no network
      round-trip for the library itself; only the OSM map tiles still need
      the network, same as before.
- [x] **Fixed: a redundant, degenerate-looking "Route" map shown above a
      pending ask** — the event detail sheet showed a separate top-level
      solo-route section (straight line, no real road geometry) any time an
      event wasn't fully confirmed, even when a real tentative carpool
      preview (with an actual road route) already existed and was about to
      be shown again right below it in the "Pending" card. Now only shown
      when there's truly no carpool preview at all (a genuinely unmatched
      trip).
- [x] **Fixed: a rider's own pin lost its "You" gold-ring styling once
      recolored amber for "Pending"** — the marker recolor call dropped the
      `isMe` flag, so your own pin became visually indistinguishable from
      anyone else's pending pin.
- [x] **Map label overlap, redone with real screen-space collision
      avoidance** — permanent time-labels are now placed (not bound
      immediately) after the map's actual on-screen layout is known, so two
      stops that are geographically distinct but happen to render close
      together on screen still get pushed to non-overlapping sides (left/
      right/top/bottom), the way the previous fix (same-coordinate-only)
      couldn't catch. Labels are also a proper pointer-style callout now
      (offset further from the badge, with a colored triangle pointing back
      at it) instead of a plain box crowding the icon. `fitBounds` padding
      increased so labels near the edge of a small preview map don't get
      clipped.
- [x] **The "Pending"/"ride offer" preview maps now use the amber
      "unconfirmed" route styling** (matching their own "Pending" label and
      the rest of the app's confirmed=green/unconfirmed=amber convention)
      instead of the carpool-color palette, which reads as "matched" and
      contradicted the pending status shown right next to it.

- [x] **Map pins redesigned Life360-style** — smaller circular avatar pins
      with a colored ring + a short pointer tail to the exact coordinate
      (the circle floats just above its point instead of sitting dead-center
      on top of it), replacing the old larger solid-color-fill + emoji
      badges. Shows the real photo when one's already in hand client-side
      (your own profile photo, or a confirmed car-mate's contact photo — both
      already fetched elsewhere, so this adds no extra network calls),
      falling back to a clean initials avatar otherwise. "You" still always
      gets the distinguishing gold ring regardless of what color the pin
      itself is (matched/pending/unmatched).

- [x] **Map labels now also avoid crossing over marker pins, not just other
      labels** — the screen-space collision check added earlier this session
      only treated other labels as obstacles; pins themselves are now seeded
      into the same collision set, so a label can no longer land on top of
      someone's avatar either.
- [x] **Fixed: event/request detail maps started noticeably more zoomed-out
      than the main map** — both used the same FIXED 48px `fitBounds`
      padding, but the detail maps are much shorter (~180px) than the main
      map, so the same padding ate a far bigger fraction of the visible
      area. Padding is now computed as a percentage of the map's own
      on-screen size, so the starting zoom reads consistently tight
      everywhere (slightly tighter than before, per request).
- [x] **Calendar tab** — a new bottom tab (Events / Calendar) alongside the
      existing list view, `mobile/src/CalendarTab.tsx`. Apple-Calendar-style
      month grid: a dot per event on its day (green=confirmed,
      amber=unconfirmed), tap a day to see that day's events listed below,
      tap an event to open the same detail sheet the main list uses.
      Recurring events light up every matching weekday in the visible month
      (no stored start/end date for a recurring series); one-time events
      show only on their actual date.

- [x] **Stale pending requests now auto-expire** — a pending ask/invite
      nobody ever decided on is automatically cleaned up once the underlying
      one-time event's window has passed (`db.expire_stale_pending_requests`,
      swept opportunistically on every `GET /events`). Keeps the existing
      keep-chat-history rule: a thread with messages is marked `cancelled`
      (still visible in /chats) instead of hard-deleted; a message-free one
      is removed outright. Recurring events are exempt (no end date to
      compare against).
- [x] **Fixed: the main map kept showing a past event's route** — `selected`
      (the event the main map is built from) now excludes a past event, so
      once its window passes the map resets instead of leaving a stale
      route/pin behind — applies whether you're the driver or a rider who
      requested it.
- [x] **Calendar tab now includes past events**, split into Upcoming/Past
      under each date (today's already-happened events sink to a dimmed
      "Past" section; a fully past date shows everything as Past). Calendar
      list rows also now show "⏳ Pending" instead of a flat "Unconfirmed"
      when there's an outstanding request, and show actual leave/arrive
      windows instead of a single point time.
- [x] **Renamed "Choose a driver" → "Find a driver"** everywhere it appears.
- [x] **Fixed: the event list always showed the EARLIEST possible pickup
      time as if it were THE time** — misleading once matched, since the
      engine already picks one specific feasible schedule that's frequently
      later than the window's earliest end. The list now shows two lines,
      Leave/Arrive: the real picked time (with its small per-stop grace
      range) once confirmed, or the full window when not yet matched —
      consistent with the same fix applied to the Calendar tab's rows.

- [x] **"I'm heading out" nudge** — a driver's one-tap action (replacing the
      removed live-location share button, for now) that posts a real
      timestamped chat message ("🚗 I'm heading out now!") to every confirmed
      rider at the moment they actually leave, instead of riders only ever
      seeing the engine's pre-computed PLANNED time. Re-tappable (state
      resets a few seconds after sending) for a "false start, leaving now
      for real" follow-up.
- [x] **Computed schedules now explicitly labeled "Planned"** — once
      matched, the app shows the matching engine's chosen feasible schedule,
      not a live-confirmed commitment from the driver; "Leave"/"Arrive" and
      "ETA" became "Planned leave"/"Planned arrival"/"Planned ETA" wherever
      shown (event list, Calendar tab, event detail) so it doesn't read as a
      guarantee.
- [x] **Calendar dots**: one dot per STATUS present on a day (not one per
      event), capped at 2, gray for anything already past instead of
      green/amber.
- [x] **"Find riders to invite"** is now a low-key text link instead of a
      full button.
- [x] **"N past events — view history" moved to the bottom** of the events
      list, below Confirmed/Unconfirmed, instead of above them.
- [x] **Live-location share button removed** (driver-side toggle + its
      status text) — superseded for now by the heading-out nudge above; the
      underlying component is still in the file, unused, in case it's worth
      reviving in a redesigned form later.

- [x] **Fixed: LoginScreen didn't dismiss the keyboard on an outside tap** —
      wrapped in `TouchableWithoutFeedback` + `Keyboard.dismiss()`.
- [x] **Fixed: signing up as a driver, Save on the Profile tab closed the
      whole screen** instead of routing to the (previously entirely
      unvalidated) Driver tab — license/car fields are now actually required
      once `wants_driver` is set, and a first save with them still empty
      switches to that tab and highlights what's missing, instead of exiting.
- [x] **New-event Confirm/Review screen now shows a real green route map**
      (`GET /route-between`, a new stateless endpoint — no saved event
      needed, computes road geometry for two raw coordinates) — previously
      showed no map at all before submission.
- [x] **Fixed the driver color-scheme confusion**: a driver's OWN event now
      reads "Confirmed" the moment they create it, regardless of riders —
      only an actual pending ask awaiting THEIR decision (new
      `EventOut.pending_request_count`, counting rider-initiated asks only,
      not the driver's own outstanding invites) makes it "Unconfirmed."
      Applies consistently to the list heading, per-row status, Calendar
      dots/labels, and the main map's route color (a driver's still-rider-
      less solo route now draws green, not amber).
- [x] **Fixed a real cross-account data-bleed bug**: switching accounts on
      the same device without restarting the app could leak the PREVIOUS
      account's home onto the new account's map, labeled "New home" — two
      compounding causes: `pendingHome` (the place-picker pin) was never
      reset when the add-event form closed, and the AsyncStorage `home`
      cache was a single global key instead of namespaced per account (like
      `recentHomes`/`recentDestinations` already were). Both fixed;
      `logout()` also now clears all per-account in-memory state instead of
      just the token.
- [x] **Invite-code preview now shows the driver's real, current car** —
      confirmed riders + actual road-route itinerary, in green
      (`InvitePreview.preview_carpool`, a new field), not just destination/
      time text. Found and fixed a latent bug along the way: the preview
      endpoint was matching against the RAW (un-normalized) driver trip
      while riders were resolved against the ANCHOR-normalized one, which
      would silently fail to find a combined route for a recurring trip.
- [x] **Calendar rows show who's driving** — "You're driving" for a
      driver's own event, "🚗 `<name>` is driving" for a rider's, "No driver
      chosen yet" before one's picked.
- [x] **Auto-accept invite-code redemptions is now a real, per-driver
      preference** (`Profile.auto_accept_invites`, defaults to the original
      always-on behavior) — a new **Preferences tab** in Settings lets a
      driver turn it off so a redeemed code becomes a normal pending request
      they decide on, instead of an automatic accept.
- [x] **Security sweep found and fixed a real stored-injection issue**:
      `CarpoolMap`'s WebView built Leaflet popup/tooltip HTML by directly
      string-concatenating user-controlled text (display names, destination
      labels) with no escaping — Leaflet renders that content as raw HTML,
      so a crafted name/label could inject markup or script into the map's
      WebView. Added an `esc()` HTML-escape helper used everywhere a
      user-controlled string reaches a popup/tooltip, plus escaped `</script>`
      inside the embedded JSON data itself (which could otherwise prematurely
      close the injected `<script>` block). Also added a size cap on
      `photo_base64` uploads (backstop against a buggy/malicious client
      bloating the database; normal photos are far under it).

- [x] **Fixed a real correctness bug: accepting two overlapping ride requests
      could silently orphan a rider.** `POST /requests/{id}/respond` never
      re-validated feasibility at accept time — a driver could accept two
      pending requests that were each individually fine (checked against an
      empty/partial car) but didn't actually fit TOGETHER (e.g. not enough
      seats, or a detour that broke someone else's window). The second
      accept used to succeed anyway; the next time the driver's car was
      recomputed, the matcher would just silently drop one of the two
      "accepted" riders from `your_carpool`, while THAT rider's own event
      still showed a green "confirmed" status with no one actually coming.
      Now re-validated against the driver's currently-accepted riders before
      the accept commits, returning 409 instead of corrupting the state.
      Along the way, replaced the free-form re-match used for this check
      (and reused it for the existing accept-preview) with a new
      `_fits_with_current` helper that tries inserting the new rider at
      every position in the ALREADY-accepted riders' existing order, rather
      than handing everyone to the greedy matcher — which could just as
      easily reshuffle who gets seated instead of rejecting the new one.
- [x] **Fixed inconsistent "You" map avatar** (some pins showed a plain "Y",
      others your real name's initial) — the new-event Confirm/Review
      screen's preview map (added this session) builds a client-only Trip
      object before the event is ever submitted, so it never got the
      server's real-username stamping every other map's trip data goes
      through; it was quietly using the literal placeholder "You" as its
      `family`, hence "Y". Now passes the account's real name down for that
      one preview.
- [x] **Fixed: the Confirm/Review map showed a straight line, then visibly
      snapped to the real route** a moment later — the road-geometry fetch
      is async and the map used to render immediately with `geometry: null`
      (straight-line fallback) while it was still in flight. Now shows a
      spinner until the fetch settles, matching how the existing
      driver-picker confirm map already handled this.
- [x] **"Mark ride as done"** — a new bottom action row on a confirmed,
      one-time ride: Cancel on the left, green "Mark ride as done" on the
      right (recurring events don't get it — there's no single ride to be
      "done" with). Backed by a real persisted `completed_early` column
      (`POST /events/{id}/complete`), not just a client-side check, so it
      survives a reload. Purely a per-owner local action, same as the
      product-question answer from an earlier session: no shared carpool
      object exists, so marking your own event done only moves YOUR OWN
      event into YOUR OWN History early — it doesn't cancel anything or
      touch the other party's event.
- [x] **Itinerary-change detection extended to drivers, and to removals** —
      previously only caught a RIDER gaining a new co-rider; now also
      catches a DRIVER's own car gaining OR LOSING a rider (covers a
      cancellation shrinking the car, not just a new addition), with a
      generalized "⚠ Itinerary changed — tap to view" row badge instead of
      the addition-specific "N new in your car" wording. The existing
      "Cancellations" notice banner above the events list already covered
      both plain cancellations and account-deletion-triggered ones (deleting
      an account already cancels its linked requests the same way) — this
      adds the missing PER-ROW signal for what changed on a still-confirmed
      ride, not just a full cancellation.

- [x] **Fixed: a driver with one confirmed rider AND a separate pending ask
      read as "Unconfirmed"** — this session's earlier driver-confirmed fix
      only checked `pending_request_count === 0`, so ANY outstanding ask
      demoted the whole event even with a real, already-locked-in rider in
      the car. Now Confirmed whenever there's at least one real accepted
      rider (a separate pending ask is a distinct concern, already surfaced
      via `pending_request_count` elsewhere) OR nothing outstanding at all;
      Unconfirmed only when zero riders are accepted AND something's still
      awaiting a decision. This bug had a visible side effect too: the main
      map derives confirmed-vs-pending route color from this same check, so
      an already-confirmed rider's route was drawing in amber
      ("unconfirmed") instead of green whenever a second, unrelated pending
      ask existed on the same driver event.
- [x] **Pending-preview route line given a white halo** for contrast — plain
      amber was hard to spot against OSM's own yellow/orange road-highlight
      styling (highway shields, major roads); the dashed amber line now sits
      on top of a white casing, plus slightly heavier weight and full
      opacity.

- [x] **Fixed: accepting a request that no longer fits your car showed an
      error that then vanished, with a still-clickable Accept button** —
      the server already computed per-request feasibility
      (`preview_carpool`, via the `_fits_with_current` fix from earlier this
      session); the client just wasn't using that signal. A pending request
      that no longer fits now shows "⚠ No longer fits your current car" (or
      "their car") in place of the Accept button, everywhere a request can
      be accepted (the main list card, its detail sheet, and a rider's
      incoming driver-invite card) — instead of letting the tap happen and
      failing silently.
- [x] **"Mark ride as done" now confirms first** ("Are you sure?"), matching
      every other destructive-ish action in the app.
- [x] **Built the cross-party "ride done?" confirmation** — when one side
      marks their own ride done, the OTHER side (driver or rider, on the
      SAME accepted request) gets a green banner above their events: "X
      marked this ride as done — is it done for you too?" with Yes/Not yet.
      Yes marks THEIR OWN event done (same local-only action as before) —
      **never a cascade**: a driver with 5 riders gets this prompt once per
      rider who marks done, entirely independently, so one rider confirming
      can never affect the driver's event or any other rider's. New
      `requests` columns (`driver_marked_done`, `rider_marked_done`,
      `done_notice_dismissed_by`) plus `GET /requests/done-confirmations`
      and `POST /requests/{id}/dismiss-done-notice`, covered by a test that
      specifically exercises the multi-rider isolation guarantee.
- [x] **Fixed two real bugs where a "done" ride kept acting alive**: (1)
      marking a ride done didn't exclude it from the "do my times overlap
      an existing event" check, so a new event at the same time falsely
      conflicted with the just-completed one; (2) a driver's own
      marked-done ride kept showing up as a live candidate to riders
      browsing for a driver. Both fixed by excluding `completed_early`
      events from the relevant checks (client-side overlap check, and the
      candidate-matching queries in `db.py`).
- [x] **Fixed History's delete confirmation** — it reused the active-events
      list's "Cancel this ride?" dialog (talking about cancelling an active
      request), which read wrong for an already-past/done event. Now a
      dedicated "Delete this event?" dialog for History specifically.
- [x] **Added a driver-side "Cancel this ride"** — symmetric to the rider's
      existing whole-ride cancel, previously missing entirely for drivers
      (only a per-rider removal existed). Cancels every currently accepted
      rider at once, with a confirmation naming how many riders it affects.
- [x] **Calendar tab now shows "✓ Done"** (not "Confirmed") once an event's
      been marked done — both for a same-day "Upcoming" row (before its
      scheduled time) and a "Past" row (after it), which previously
      collapsed everything into a generic gray "Past" regardless of whether
      it was manually marked done or just aged out naturally.
- [x] **Restyled the "Ride done?" cross-party notice** — the card was
      solid green with the amber-cancellation-notice's brownish text color
      pasted onto it (a mismatched carryover), which read oddly. Now a
      neutral white/gray card with dark slate text; the green is reserved
      for the affirmative button only, since the card itself is a plain
      question, not good news to announce.

## Roadmap — next steps (in order)

1. **Friends system** — friend requests, a friends list, and sharing a
   specific event to chosen friends instead of (or alongside) open
   candidate matching. A real feature with its own data model (friend
   requests/edges) and UI (list + request inbox + a "share to friend"
   picker on events) — deliberately not bolted onto an existing screen;
   needs its own scoping pass before implementation.

Done as tooling, not as a deployed service: **a dedicated OSRM instance**
(replacing the rate-limited public demo server) — the app already supports
pointing at any OSRM server via `OSRM_BASE_URL` (no code change needed), and
a ready-made `docker-compose.yml` for the standard extract/partition/
customize/routed toolchain lives at `backend/docker/osrm/` (see "Self-hosting
OSRM" above). Actually provisioning and running that server is an
infra/ops step, not something this session could do (no internet access to
fetch an OSM extract, nowhere persistent to host it from here).

Backlog (UX):

- **Neighborhood tab** — raised and discussed, deliberately deprioritized: a
  dedicated bottom tab felt like too much nav real estate for an attribute
  that's purely informational on a profile today. If revisited, a lighter
  version (e.g. a filter/badge on candidates) is probably the better shape
  than a whole tab.
- **Real device/emulator verification of live GPS tracking** — the
  driver-shares-location feature was built and unit-tested but never
  verified on real GPS hardware (no GPS hardware in this dev environment).

---

## Known limitations / notes

- **Matching ignores repeat days** — a Monday event can match an every‑day pool
  family (fine for the demo; the seed pool is every‑day).
- The public **OSRM demo server** is best‑effort; on failure the app falls back to
  straight‑line route segments automatically.
- **Passwords** are salted‑PBKDF2 but there is **no token expiry / real session
  security** — the "token" is just the user id. Fine for a class project; harden
  before any real deployment.
- The repo is **not under git yet** (by choice). `backend/carpool.db` is the live
  database (gitignore it when you do init).
- Run the **backend in your own terminal** (`uvicorn ... --reload`) so it persists.

---

## Working notes for the next session

- **Accept/decline needs TWO real accounts** (the seed pool families can't log in
  to accept). Demo it on **two emulators / two logins**: account **A** posts a
  *driver* event to **Mission Dolores Park**; account **B** posts a *rider* event to
  the same park → B sees **"⏳ waiting"**, A sees an **incoming request** → A taps
  **Accept** → within ~8 s B flips to **matched 🎉**. (A rider matched to a *seed*
  driver — e.g. to Everett MS — stays "waiting" forever, since no one logs in as the
  seed family to accept. That's expected.)
- Single‑account quick check (no requests): add a rider event to **"Everett Middle
  School"** → matches **The Garcias** (seed) and shows "⏳ waiting" (seed never
  accepts). A **rider to "Mission Dolores Park"** with no real driver → "no match
  yet" + the Smiths shown as "others."
- After backend changes, the pool **re‑seeds on startup** (`db.reseed_pool`), so
  `pool.py` is authoritative; user events are preserved.
- Pattern that works: change code → `python -m pytest` (backend) and
  `npx tsc --noEmit` (mobile) → reload the app (`r` in Metro; `-c` if native deps
  changed).
