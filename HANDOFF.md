# Handoff — read this first (updated 2026-07-13)

This is a session artifact so a new session doesn't re-derive context. Only
the user should delete it. **`README.md` was rewritten 2026-07-09** to match the
current family model + full feature set — it's trustworthy again. This file is
still the authoritative dated change log; skim the newest batch at the bottom
first.

## What the app IS now (the mental model)

The professor's "family model," fully unified — there is **no rider/driver
anywhere**:

- Every event is a **group event**: a shared plan (place, days, one
  "everyone there by" time, optionally two-way with one "lets out at" time)
  that families JOIN with their own constraints: home address, ONE
  "earliest I can leave" time, ONE "be home by" time, per-leg "I can drive
  there / back" flags, seats, optional different return drop-off address.
- **The app assigns drivers automatically** (`_auto_solve` re-runs the
  solver after every participant-shaped change). Nobody runs the algorithm;
  people can per-leg **"Volunteer to drive"** (raises `prefers_drive_*`,
  honored outright by the solver). Each family accepts/declines their seat;
  declining a driver seat re-solves without them. A churn guard keeps the
  same assignment generation when a re-solve lands identical, so
  acceptances survive unrelated edits.
- **Return legs are multi-dropoff**: everyone boards at the event, each
  family is dropped at their own home (or their chosen drop-off), each
  family's own be-home-by deadline checked at THEIR stop (dropoff-mode
  feasibility in `matcher.py`, mirror of the classic pickup model).
- **Recurring events** support per-date answers: skip a day, or say
  can-drive / can't / not-sure for a specific date (not-sure triggers a
  "can you drive tomorrow?" banner the day before, computed client-side).
  Per-date solves override the series default only for dates with answers.
- **Sharing**: every event has an invite code (open to anyone — no group
  needed); creating an event has a Share step (multi-select friends →
  direct invites; or post to one group → ALL group members see it as an
  invitation card; or code-only). Friends & Groups are code-invited.
- **Chat**: per-group rooms + direct person-to-person (gated on
  friends / shared group / shared event), thread-keyed storage, no
  dependence on any ride link.

## Orientation

Backend (`carpool/backend`, FastAPI + stdlib sqlite3, no ORM):
- `app/main.py` — the whole HTTP surface. Key internals: `_leg_participants`
  (derives solver TimeWindows from the single times), `_solve_and_persist_leg`
  (+ churn guard), `_auto_solve`, `_leg_out_from_latest_generation` (stale-view
  rebuild — mode-dispatched like the solve path), `_validate_participant`,
  `RET_PICKUP_TOLERANCE_MIN`.
- `app/matcher.py` — interval-intersection feasibility; classic pickup trio +
  the dropoff trio (`passes_cheap_filters_dropoff`, `feasible_dropoff_schedule`,
  `build_dropoff_timeline`).
- `app/group_matcher.py` — `assign_roles(router, participants, mode)` decides
  who drives (greedy, most-constrained-first, volunteers honored outright).
- `app/db.py` — tables: users, friendships/friend_invites, groups/group_members,
  group_events, event_participants, assignments/assignment_members,
  occurrence_exceptions, occurrence_availability, event_invites,
  chat_messages/chat_reads. `init_db` SELF-HEALS old-schema dev DBs by
  dropping the event-family tables (or just delete `backend/carpool.db`).

Mobile (`carpool/mobile`, Expo SDK 56, Nunito, blue accent):
- `App.tsx` (~1650 lines, still monolithic — see batch-2 sweep notes below)
  — events tab (invitation/broadcast cards, "Up next" itinerary card, event
  rows, map + bottom-left event/date switcher), drafts, day-before banner,
  chat inbox.
- `src/GroupEventForm.tsx` — create (describe → participation → Share →
  review) / join-by-code / 'invite' (friend invite accept) / 'broadcast'
  (group-posted join) modes; exports `GroupEventDraft`. Per-family fields
  (`ToggleRow`, `AddressField`, `ParticipantFields`) now live in
  `src/ParticipantFields.tsx` (also used by `EditParticipationModal.tsx`).
- `src/GroupEventDetail.tsx` — date toggle (today, ‹›) drives a per-date
  assignments fetch; collapsible "Your days" calendar (📅 icon) and
  collapsible description; participants list; "Getting there"/"Heading
  home" car cards (`ProposedAssignmentView.tsx` — the "Who's driving"
  heading/volunteer buttons are deliberately not rendered right now, see
  batch-2 notes); collapsible invite code at the bottom; creator delete.
- `src/CarpoolMap.tsx` (React wrapper only) + `src/mapHtml.ts` (the actual
  Leaflet HTML/CSS/JS template, split out since it was ~85% of the file).
  Single green route color, no confirmed/unconfirmed distinction; dropoff
  legs get a house icon + "Drop off {name}"/"Home" labels.
- `src/GroupEventPreview.tsx` — read-only preview (description + a map of
  everyone's homes + people list + Join button) shown instead of
  `GroupEventDetail` when opening an event you haven't joined yet
  (`GroupsTab.tsx`'s `openEvent` picks between them on `ge.joined`).
- `src/TimeField.tsx` — THE time input (parse-as-you-type + AM/PM toggle;
  `timeInputToIso`). `src/MonthGrid.tsx` — shared calendar grid.
  `src/Fab.tsx` — bottom-right ⊕ menu (Groups/Friends create+join).
  `src/theme.ts` — `UI` tokens, `avatarColor`.
- Tabs: Events, Groups, Friends, Calendar.

## Gates (run these before and after any change)

- `cd carpool/backend && python -m pytest -q` → **79 passed** (as of 2026-07-09).
- `cd carpool/mobile && npx tsc --noEmit` → silent.
- The user runs the app THEMSELVES — do not start Expo/preview or drive the
  UI from a session; verify with the two gates above only.
- Local git, no remote. One commit per phase of work is the established
  pattern. `git log --oneline` is the real changelog.

## What the last two sessions did (headline)

1. Killed the legacy rider/driver + request system entirely (~27 endpoints,
   7 tables, AddTripForm and friends). KNOWN LOSSES, deliberate: star
   ratings + live GPS tracking died with it (re-pointable at assignments
   later if wanted).
2. Built the family model end-to-end (see mental model above), then a UX
   round from the user's first hands-on test: single-time schema (B1),
   group-member visibility + creator DELETE (B2), auto-assignment +
   volunteer (B3), mobile schema sync + TimeField + real clipboard Copy
   (M1), form redesign + red-border/auto-scroll validation + local drafts +
   destination recents (M2), FAB tabs + avatar card rows + share-picker
   cards (M3), detail redesign + one occurrence calendar + broadcast
   invitation cards (M4), theme tokens (M5).

## 2026-07-07 batch (8-section update request)

- **Bug fix, root cause**: `_add_geometry` (main.py) was defined but never
  invoked anywhere — every carpool's `route_geometry` was always `None`,
  which is why the map drew straight lines. Now called on both the
  fresh-solve path (`_solve_and_persist_leg`) and the stale-view path
  (`_leg_out_from_latest_generation`).
- **Map**: single green route color everywhere (confirmed/unconfirmed/
  preview/pending states removed from `CarpoolMap.tsx` — they were dead
  code from the deleted rider/driver system, only two live call sites ever
  existed and neither passed those props). `App.tsx`'s `geMapCarpools` now
  shows only the single most-upcoming leg (outbound vs return, by comparing
  now to `out_arrive_by`) instead of concatenating both. Added a bottom-left
  switcher (`CarpoolMap`'s `switcherLabel`/`onSwitcher` props) to cycle
  joined events.
- **No-preference times**: `ParticipantIn.out_earliest_leave`/`ret_home_by`
  can now be `None` even when joining that leg — `_leg_participants` builds
  a 6-hour-wide unconstrained `TimeWindow` instead of rejecting. Mobile:
  `ParticipantFields` grew a "No preference" toggle per time field
  (`GroupEventForm.tsx`, `EditParticipationModal.tsx`).
- **Seats field** now renders directly under its own drive toggle (There/
  Back), not detached at the bottom of the form.
- **Groups tab**: `GroupDetail` reordered to events → members → chat →
  collapsible invite code; group events get the same avatar-circle icon
  groups use (`eventPlaceName` + `avatarColor`), replacing the bare 🏁.
- **Reload/flicker bug**: the 8s poll's `loadGroupEvents` no longer flips
  `groupEventsLoading` on background ticks (only the initial/explicit
  load does) — that flag toggling every 8s was what made an open event
  detail sheet visibly re-render/flicker.
- **Main list**: event rows use `eventPlaceName()` (was falling back to the
  full geocoded address) and show the event time.
- **Per-date day sheet** (`GroupEventDetail.tsx`): "I am riding" leg toggle +
  rider count, "can you drive" + open-passenger count — persisted via new
  `occurrence_availability` columns (`ride_leg`, `ride_count`,
  `seats_offered`). **Not yet consumed by the solver** — display/planning
  only, flagged in both the DB comment and `SetAvailabilityBody`. "Clear
  drive answer" widened to "Clear all answers" (also un-skips).
- **Event screen redesign**: date toggle at top (today, ‹ ›) drives a
  per-date `getGroupEventAssignments(..., occDate)` fetch; collapsible
  "Your days" calendar (📅 icon, top-right); collapsible description;
  invite code moved to a collapsible section at the bottom; the current
  user's own driving box is highlighted green in `ProposedAssignmentView`.
  The existing volunteer-to-drive + auto-solve + refreshAssignments flow
  already produced "map shows real route with pickups when you commit,
  collapses when you un-commit" once the geometry bug was fixed — no
  separate popup was built since the per-driver map already lives inside
  each `CarCard`.
- **Not done / deferred**: per-date rider/passenger counts don't yet feed
  the solver (see above); the map switcher cycles events only, not
  individual dates within an event (the date toggle inside the event
  screen covers per-date, but the main-screen map doesn't yet); none of
  this was visually verified by running the app (per house rule — user
  tests by hand). Both gates below were run and pass.

## 2026-07-07 batch 2 (feedback on the first batch + codebase sweep)

- **Real bug found and fixed**: `ProposedCarOut.members` (the text roster
  a `CarCard` shows) included participants who'd since left the leg (left
  the event, or toggled off `join_outbound`/`join_return`), while
  `carpool.riders` (the map/itinerary) correctly excluded them — so a
  stale name could still show as "riding" while the route/timeline silently
  didn't stop for them. `_leg_out_from_latest_generation` (main.py) now
  filters `members` to the same live-participant set the carpool itself
  uses. This is the most likely root cause of "itinerary/map not updating
  for pickups/dropoffs" — re-verify after this fix.
- **"Icons not showing"**: no code-level regression found on inspection
  (person pins were never role-emoji icons to begin with — see
  `CarpoolMap`'s Life360-style photo/avatar/initials pins; role emoji only
  ever appeared in popups/text). Likely the same stale-roster symptom
  above (a rider whose pin silently stopped rendering read as "their icon
  disappeared"). Flag if it persists after re-testing.
- **Event screen**: "Who's driving" heading/blurb/series-wide volunteer
  buttons removed from `ProposedAssignmentSection` (props kept, unused,
  for an easy revert) — "Getting there"/"Heading home" car cards render
  directly. Participants list moved to below that section (was above).
  Description card is now a single collapsed line by default (place name
  only); expanding shows times + repeats/family count.
- **Main screen**: the map's bottom-left label now always shows "{event} ·
  {date}" once any event exists (previously hidden unless there were 2+
  events to cycle between) — only the tap-to-cycle chevron is conditional.
  The map also auto-selects the first joined event on load instead of
  staying blank until a row is tapped. Added an "📍 Up next" itinerary
  card (your own car's `Timeline`, driving or riding) right below the map.
- **Codebase sweep**:
  - Deleted genuinely dead code: `app/matcher.py`'s `match()`/`MatchResult`/
    `split_by_role`/`days_overlap`/`_seats_used` (the old whole-pool
    driver/rider auto-matcher — verified unreachable from any endpoint;
    `app.group_matcher` only reuses the feasibility/timeline helpers, which
    stay). Deleted `app/pool.py` and `backend/scripts/` (four demo scripts)
    — both only ever imported by the dead matcher, confirmed via grep.
  - Trimmed `tests/test_matcher.py` from 12 tests to 5 (removed the ones
    that only exercised the deleted `match()`/`days_overlap`; kept the
    still-relevant feasibility/dropoff/timeline tests). 79 → 71 backend
    tests; all still passing.
  - Split oversized mobile files for future context efficiency:
    `CarpoolMap.tsx` (797 lines) → the Leaflet HTML/JS template moved to
    `src/mapHtml.ts` (593 lines), leaving `CarpoolMap.tsx` at 215 lines of
    actual React logic. `GroupEventForm.tsx` (1046 lines) → `ToggleRow`,
    `AddressField`, `ParticipantFields` (also used by
    `EditParticipationModal.tsx`) moved to `src/ParticipantFields.tsx`
    (285 lines); `GroupEventForm.tsx` down to 805 lines.
  - **Deferred** (flagged, not done — higher risk relative to remaining
    budget): splitting `backend/app/main.py` (1639 lines, would mean an
    APIRouter-per-domain refactor) and `backend/app/db.py` (1279 lines,
    would mean splitting by table) were both identified as oversized but
    left alone this round to avoid destabilizing the whole HTTP surface.
    `App.tsx` (1614 lines) and `ProfileScreen.tsx` (713 lines) are also
    still monolithic. Worth a dedicated pass if context budget keeps
    being a problem.

## 2026-07-07 batch 3 (screenshot-driven bug fixes)

- **Real bug fixed: calendar sheet actions never actually refreshed the
  event.** `skipOccurrence`/`unskipOccurrence`/`setAvailability`/
  `clearAvailability` only ever returned re-solved ASSIGNMENTS, never the
  updated `GroupEvent` — so `event.exceptions`/`event.availability` (what
  the calendar dots and the sheet's own yes/no state are computed from)
  never refreshed after an action; the UI only caught up whenever the next
  8s poll happened to land. `runDayAction` (`GroupEventDetail.tsx`) now
  re-fetches the real event via `getGroupEvent` and pushes it to the parent
  after every action, before closing the sheet.
- **Real bug (probable) fixed: tapping a number field inside the calendar
  sheet dismissed the whole sheet.** The sheet was a centered floating
  card over a full-screen backdrop-dismiss `Pressable`; opening the
  keyboard forces Android/iOS to reflow that centered layout, which is a
  known way for a tap-to-focus on a text field to land on the backdrop
  instead mid-touch. Converted to a bottom sheet (only the top edge moves
  when the keyboard opens) wrapped in `KeyboardAvoidingView`, with the
  content in a `ScrollView` (`keyboardShouldPersistTaps="always"`). The
  leg (There/Back/Both) toggle also moved to always render at the top of
  the sheet (was nested under "I am riding," so it could look like it
  "disappeared") and both questions now say the leg out loud ("Riding
  there on ___?" / "Can you drive there on ___?").
- **Real bug fixed: `_leg_out_from_latest_generation`'s OSRM geometry calls
  weren't cached.** Turning geometry ON in that view path (previous batch)
  fixed the straight-line bug but meant every 8s poll of the map/event
  screen paid live OSRM latency again for an unchanged route — very
  likely the reported "~10s to populate." Added an in-memory cache in
  `main.py` keyed on the rounded stop-coordinate sequence.
- **Real bug fixed: `join`/`invite` modes never got the saved home
  prefilled** (only `create`/`broadcast` did) — `App.tsx` and
  `GroupsTab.tsx`'s new join flow now pass `prefillHome` everywhere.
- **Real gap fixed: tapping an unjoined group event had no way to join at
  all.** `GroupsTab`'s event rows (top-level and inside a group's own
  detail) opened the participant-only `GroupEventDetail`, which silently
  showed nothing useful for a non-participant. New `GroupEventPreview.tsx`
  — description, a map of everyone's homes relative to the event and each
  other (no route, you're not assigned to anything yet), the people list,
  and a "Join event" button — opens instead whenever `!ge.joined`; joining
  from there opens the real participation form (`broadcast` mode).
- **Address labels shortened**: `build_timeline`/`build_dropoff_timeline`
  (`matcher.py`) now use a new `_short_place()` helper for the "Arrive"/
  "departs" stop labels — a named place ("McLean High School, 1633,
  Davidson Road, ...") shows just its name; a bare house-number address
  ("6904, Strata Street, ...") keeps house-number + street instead of
  losing the street to a naive first-comma split.
- **Dropoff/return leg map fixed**: the driver's own final stop (their
  home) now gets a house icon + "Home" label instead of the generic
  destination flag — previously nothing distinguished "you're home" from
  "this is where a rider got out," which read as "the route assumes the
  finish is dropping off the rider." Each rider's stop is now labeled
  "Drop off {name}" on a dropoff leg (was just a bare time). The route
  itself already correctly continued past the last rider to the driver's
  own home (`build_dropoff_timeline`'s stop order); this was a labeling/
  icon gap, not a routing gap.
- **CarCard cleanup**: dropped the "· alone"/"· N riders" suffix (now just
  "🚗 {name} driving"); ETA now goes through `hhmm()` (was raw 24-hour
  military time).
- **"Your participation" condensed** to one compact row (status line +
  a single "7:00 AM → 4:30 PM" range) instead of three separate labeled
  lines.
- **Calendar-panel/description reordering**: opening the "Your days"
  calendar now renders BELOW the event's own summary card, not above it —
  the summary no longer gets pushed down the screen when the calendar
  opens.
- **Main-screen map**: default-selects and cycles through joined events
  sorted by SOONEST occurrence (was array/creation order) — the map should
  now actually show your next event, not just whichever happened to load
  first. The bottom-left label is tappable and opens a picker listing all
  your joined events by date, instead of blindly cycling one at a time.
- **Icons**: no code-level bug found beyond the dropoff labeling above —
  person pins are deliberately photo/avatar/initials circles, not role
  emoji (documented Life360-style choice in `CarpoolMap.tsx`); role emoji
  only ever show in popups/text/CarCard lines. If specific icons are still
  missing after this batch, it's likely the same stale-roster class of bug
  fixed last batch, or something screenshot-specific — flag with a fresh
  screenshot if it recurs.
- **Not fixed — needs more info, not guessed at**: reported "two
  participants both offered to drive both ways but never match with each
  other." Read through `assign_roles`' policy (`group_matcher.py`): a
  static `prefers_drive_out/ret` forces someone into solo-driver mode in
  Step 1 before anyone even gets a chance to ride with them — but the
  current join/participation form only ever sets `can_drive_out/ret`, not
  `prefers_*` (only the old, now-hidden "Volunteer" buttons set that), so
  this shouldn't apply to a normal join. Otherwise this is most likely a
  genuine feasibility mismatch (their time windows/home locations don't
  actually leave room for a shared schedule) rather than a bug — but
  that's a guess. If it persists, the concrete data needed to actually
  diagnose it: both families' home coordinates, `out_earliest_leave`/
  `ret_home_by`, and the event's `out_arrive_by`/`ret_leave_at`.

## 2026-07-08 batch 4 (more screenshot-driven fixes + drive-answer split)

- **"Your participation" formatting fixed**: no more "7:00 AM → —" for a
  one-direction rider — shows "Leaving 7:00 AM" / "Home by 4:30 PM" / the
  full range, whichever actually applies.
- **Map fitBounds bug fixed**: `fitDefault()` (`mapHtml.ts`) fit to the
  route geometry's dense polyline alone when present, which can have a
  TIGHTER bounding box than a home pin set back from the road — a rider's
  pin could be genuinely off-screen. Now fits to route points AND every
  marker together.
- **Map panning fixed** (probable): `CarpoolMap.tsx`'s wrapping `View` now
  claims the touch responder on drag-start (`onStartShouldSetResponder`/
  `onMoveShouldSetResponderCapture`) so the ancestor `ScrollView` (every map
  is embedded in one) doesn't win single-finger pan gestures before the
  WebView/Leaflet sees them.
- **Home icon recolored** (was near-black `#111827`, now the app's blue
  `#3B6FF0`, matching the existing home-marker color used elsewhere).
- **Dropoff leg's shared start point** (the event, when it's where a return
  leg boards rather than a finish line) now gets a neutral pin (📍) instead
  of the checkered flag — the flag is reserved for an actual arrival.
- **Scheduling changed to "leave as late as feasible"**: `FeasibleSchedule`
  gained `arrival_if_latest`; `_build_carpool` (`group_matcher.py`) and the
  stale-view path (`main.py`) now build the timeline/ETA from
  `latest_departure`/`arrival_if_latest` instead of the earliest ones —
  the planned arrival is as close to the deadline as the schedule allows,
  not artificially early. Driver/route assignment already optimized for
  detour (cheapest-insertion in `assign_roles`); no change needed there.
- **Two separate drive questions**: "Can you drive there?" and "Can you
  drive back?" are now independent, per the explicit ask — DB schema
  change: `occurrence_availability.state` (outbound) and new `state_ret`
  (return) columns, written independently via `POST .../availability`'s
  new required `leg` field. `_availability_map` is now leg-aware.
  Existing dev DBs get their `occurrence_availability` table recreated
  (per-date answers are demo data; same "loss accepted" stance as the
  `group_events` self-heal).
- **Day sheet reordered and no longer auto-closes**: "Riding on ___?"
  renders FIRST; the There/Back/Both leg toggle only appears once you've
  said yes (was always visible, which read as relevant even when skipping
  the day). Tapping a riding/drive-answer chip no longer closes the sheet
  — only "Clear all answers" and tapping outside do. This was the real fix
  for "the screen auto-closes when I answer a question"; the previous
  batch's bottom-sheet/KeyboardAvoidingView change fixed the keyboard-
  specific dismiss but every answer button still explicitly closed the
  sheet afterward.
- **All day-sheet defaults now come from what you picked when you
  joined**: leg toggle, rider count, both drive answers, and seats-offered
  all seed from `mine.join_outbound/join_return`, `mine.can_drive_out/ret`,
  and `mine.seats` when there's no existing per-date override, instead of
  hardcoded "both" / "1" / unanswered.

## 2026-07-09 batch (large screenshot-driven feedback run)

Many rounds; all landed with 78 pytest + tsc clean. Highlights (newest UX at
the end). Full detail is in memory `idea-screenshot-fixes-2026-07-08.md`.

- **Engine/timing**: 2-min per-stop **dwell** now baked into feasibility
  (`_offsets_with_dwell`) so a 7:45 arrive-by shows 7:45, not 7:47; detour stays
  drive-time-only. Return legs depart at the event's **lets-out time**
  (earliest), outbound as-late-as-feasible.
- **Rider back-out** (`/assignments/{id}/respond` decline) now toggles the leg
  off + `_auto_solve` (all generations), so the route/map/roster drop them
  everywhere and the main screen agrees with the detail. Confirm dialog added.
- **No more corruption**: `db.create_assignment_generation` wrapped in
  `BEGIN IMMEDIATE` (fixes a read-MAX-then-insert race that put one person in
  two cars); plus a display-side dedup in `_leg_out_from_latest_generation`.
- **Icons on map**: `ParticipantOut` now carries `photo_base64`/`avatar_emoji`;
  `App.tsx` `peopleLooks` pools every event's participants (was only self).
- **Per-viewer route**: `GET /group-events/{id}/my-route` returns the viewer's
  own route for a leg — a return rider's is trimmed to their drop-off
  (`riders:[]`, real OSRM geometry, 2-row timeline). Used on the MAIN screen +
  Up-next; the **event detail shows the FULL car route** (not trimmed).
- **Creator event edit**: `PATCH /group-events/{id}` + `EventEditModal.tsx`
  (confirm before save).
- **Request-to-JOIN** flow: `join_requests` table; `/join-request`(+respond),
  `/join-preview` ("route if accepted"); a join that would **boot** a current
  driver/rider is refused (`disrupts` check). Per-leg "Request to join" with a
  prefilled time/seats/can-drive form.
- **Request-to-DRIVE** flow: `drive_requests` table; `/drive-request`(+respond),
  `/drive-preview`. In the detail, **tap a leg's car box** to select it (blue
  tint, whole card is the tap target) → a "Want to drive this leg?" checkbox →
  reveals "From now on" + "Ask {driver} to switch". Approver sees it on the
  MAIN screen (event name + date/time header, "See the new route" preview,
  Accept/No). Approve → from_now_on sets `prefers_drive_*`; one-time sets a
  per-date availability override.
- **Incoming requests** (join + drive) surface at the top of the main Events
  screen (`incomingJoins`/`incomingDrives`), not just in the detail.
- **Per-leg past gray-out**: each leg dims + "Past" tag at ITS OWN time
  (`readOnlyOutbound`/`readOnlyReturn`); "✓ Completed" banner 30 min after the
  occurrence's last time (GPS stand-in). **Non-occurrence days** now show
  "There are no routes for this day. Contact the owner" instead of the stale
  series-default plan (`occursOn(selectedDate)` gate).
- **Calendar** ("Calendar for {event}"): single-tap a day → the whole group's
  availability list for that day (you at top, green; `🚗 Available to drive` /
  `🧍 Riding`; non-participants omitted); double-tap → the change sheet.
- **Map polish**: pan/zoom fixed (removed a responder-claim that ate touches);
  tighter default fit; heading-home map one level wider (`CarpoolMap.zoomAdjust`);
  bigger emojis; white home icon; "Drop off {name}" label (no stacked "Home");
  event-waypoint 📍 suppressed under the driver pin.
- Main-screen event rows: the **whole row** opens the detail.

## 2026-07-09 batch 2 (more feedback)

- **No-route days**: on a day the event doesn't run, the detail shows ONLY the
  "There are no routes for this day" box (participation/roster/invite/plan/
  creator controls all hidden). Removed the green "✓ Completed" banner (the
  "✓ This ride is done — view only" bar on past occurrences is enough).
- **Drive controls in the leg's box**: the "Want to drive this leg?" checkbox →
  "From now on" + ask button now render INSIDE the selected car's `CarCard`
  (`extra` prop threaded to the card the viewer rides in), not floating below
  the leg.
- **History freeze**: `_freeze_past_occurrences` snapshots the current
  series-default into a dated generation for each past occurrence (last 30 days)
  at the start of `_auto_solve`, and `_auto_solve` no longer re-solves past
  dates. So a "from now on" driver switch (or any edit) can't retroactively
  rewrite past events. New regression test.
- **Main screen = imminent only**: `imminentEvents` (next live occurrence within
  24h, not passed) is all that's listed; past/far-out events are hidden. Empty
  state shows the house map + "No events for the next N days!"
  (`daysUntilNextEvent`). Single-tap a row **selects** it (populates the map +
  Up-next); tapping an already-selected row, or "Details ›", opens the detail.
  Auto-selects the soonest imminent event.

## 2026-07-09 batch 3 (more feedback)

- **Main screen lists ALL future events again** (`futureEvents`, past hidden) so
  every one is tappable — but only an **imminent** one (≤24h, `selectedImminent`)
  populates a route/itinerary. A further-out selection shows the house map + "No
  events for the next N days!" where the Up-next card would be. Single-tap
  selects (map/Up-next); an already-selected row or "Details ›" opens the detail.
- **Approver's drive card** (main screen) now highlights the approver's own stop
  green in the full itinerary (`Timeline highlightStop`), same as everywhere.
- **"Want to see what that looks like?"** link under the drive-switch checkboxes
  → bottom-sheet preview of the route+itinerary if you drove, before sending the
  request. New `GET /group-events/{id}/would-drive?owner=&leg=` (reuses
  `_carpool_if_requester_drives`); client `wouldDrivePreview`.
- **Map labels avoid the route line** now: `placeTooltips` (mapHtml) scores each
  of a label's 4 candidate sides by overlap area against pins, other labels, AND
  a sampled route polyline, taking the least-bad side (was: first non-overlapping
  vs pins only, else arbitrary).

## 2026-07-13 batch (join-accept bug root cause + drive-prompt rework)

- **ROOT-CAUSE FIX: `assign_roles` could put the same people in TWO cars.**
  With two (or more) mutual can-drivers and no `prefers_*`, the greedy loop
  seated each of them as a rider in the OTHER one's car: activating a driver
  by seating a rider never wrote `driver_of[d_owner]`, and a candidate who'd
  already taken a seat elsewhere was still allowed to "open" their own car.
  Every persisted generation from such a solve was corrupt (verified in the
  dev DB: gen 2 of events `9307662a…`, `ebed6a9f…`), and the display-side
  dedup/no-dedup differences across views are what made an accepted join
  "show on one screen but not the other." Fixed in `group_matcher.py` (two
  regression tests in `test_group_matcher.py`). Old corrupt generations
  self-heal on the next participant-shaped change (structure differs → new
  clean generation).
- **`_freeze_past_occurrences` no longer manufactures phantom history**: it
  used to snapshot ~30 days of "past occurrences" the moment a recurring
  event was created — dates the event never existed for (60+ junk dated
  generations per two-way event). Now bounded by the event's `created_at`
  (regression test added; the existing freeze test backdates `created_at`).
- **No-driver dates no longer masquerade as the series default.** An empty
  dated solve persists ZERO assignment rows, so `latest_generation` couldn't
  see it and both view paths (`_leg_out_from_latest_generation`,
  `_viewer_leg_carpool`) silently fell back to the series default — the only
  driver could answer "unsure/no" for a date and STILL show as that date's
  driver. Now a date that has its own per-leg answers (availability or
  skips) but no cars returns an EMPTY leg (`cars=[]`, everyone in
  `unmatched_owners`). Regression test added.
- **"Can you drive?" prompt reworked (App.tsx)** per feedback:
  - fires only for a date+leg the user explicitly marked **'unsure'** (an
    unanswered day never nags, static can_drive no longer matters);
  - checks **today AND tomorrow** (skipping a today-leg whose time passed);
  - one card per LEG, wording: "Can you drive to {place} at {time}
    today/tomorrow?" / "Can you drive back from {place} at {time} …";
  - suppressed when that occurrence's leg **already has a driver** — checked
    against the real per-date assignment (`promptAssignments` fetch; only
    possible at all because of the no-driver-date fix above);
  - rendered ABOVE the "Up next" itinerary card (was below);
  - answering writes the availability for the right LEG (was always
    outbound).
- Note: the dev DB (`backend/carpool.db`) is full of scripted/manual test
  users; one pre-fix pending join_request (event `9307662a…`) is still in
  there and now approves cleanly if touched. Delete `carpool.db` for a clean
  slate whenever convenient.
- Known inefficiency, deliberately deferred: the poll path
  (`GET /group-events`) opens several sqlite connections per participant
  (`get_username` + `get_profile` per person per event). Fine at demo scale;
  batch it if the poll ever feels slow.

## 2026-07-13 batch 2 (back-out / rejoin cluster, from a screenshot)

- **Ghost route after the only driver backed out** ("Driver: You" on a card
  tagged "Not your ride"): an empty re-solve persisted ZERO rows, so
  `latest_generation` kept answering with the previous plan. Now
  `_solve_and_persist_leg` calls new `db.clear_assignments` when a solve
  yields no cars (or no participants) — "no plan" is now honestly no rows.
  Regression test.
- **Driver decline = full back-out** (`respond_assignment`): toggles the leg
  join off + `_auto_solve`, exactly like a rider's decline — the old
  one-shot exclude-as-driver was forgotten by the very next auto-solve
  (reinstating the driver who said no) and was why a backed-out driver
  "couldn't get back in." Rejoin is the leg's join-request flow (test
  updated: `test_declining_driver_role_backs_out_of_the_leg_and_rejoin_works`).
- **Waiting-for-a-driver state**: `_leg_out_from_latest_generation` now
  returns `cars=[], unmatched_owners=[everyone joined]` (via
  `_waiting_leg_out`) instead of None whenever a leg has joined families but
  no persisted cars. Client (`ProposedAssignmentView`): renders an amber
  "⏳ Waiting for a driver" box with a homes+destination map
  (`makeWaitingTrips` prop, built in GroupEventDetail the same way
  GroupEventPreview builds its homes map); on a PAST leg it's a quiet gray
  "No carpool ran this way — nobody could drive." instead.
- **Rejoin affordance**: `meInLeg` no longer counts members whose response is
  'declined' (a backed-out member kept the "+ Request to join" link hidden);
  the link is also hidden for someone already WAITING on the leg
  (`meWaiting`) — they're in, there's just no driver.
- **Intra-day history**: `_auto_solve` no longer re-solves a leg on TODAY
  whose own time has passed (`_leg_passed`), and `_freeze_past_occurrences`
  now also snapshots today's already-passed legs (delta 0, skipped when the
  date has its own answers — those are handled by the dated view). An
  afternoon back-out can no longer rewrite what this morning's ride was.
- Context on the screenshot's "1 joined but nobody could be carried this
  way" on a past leg: that was TRUE data (the other family had skipped that
  date days earlier, so the viewer had no ride that morning) — the pre-batch
  display had been silently falling back to the series default. It now
  renders as the quiet past-tense message above.

## 2026-07-13 batch 3 (feature round: drive-request sheet, driver can't-drive, labels)

- **"Start this leg"**: an entirely empty leg's link now reads "+ Start this
  leg ›" instead of "+ Request to join ›" (same flow underneath — a join
  with no driver affected auto-commits).
- **Main screen next-occurrence labels fixed**: `nextOccurrence`/
  `nextOccurrenceLabel` (theme.ts) take the occurrence's last time and skip
  TODAY once it's passed — at 5 PM a daily 7:30 AM event now labels as
  tomorrow, not this morning. The "Up next" card title also appends
  " · today/tomorrow" (`occDayLabel`).
- **Request-to-drive rework**: the tap-a-leg → checkbox → ask flow is gone
  (selectedLeg/renderLegExtra plumbing removed). A green "+ Request to
  drive ›" now sits next to "Can't do this ride" inside the car I ride in
  (`onRequestDrive`/`drivePendingLegs` props). It opens a bottom sheet with
  the would-be route+itinerary (`wouldDrivePreview`), a "Just today / From
  now on" choice, and "Send request ›" at the bottom. A pending request
  shows "⏳ Asked to take over driving" in the car card.
- **Driver can't-drive**: the driver tapping "Can't do this ride" now gets
  "Can you still ride along?" — "I can still ride" sends
  `still_ride: true` to `/assignments/{id}/respond`, which durably turns
  off that leg's can-drive/prefers (keeps them joined) and re-solves: the
  wheel goes to whoever else can drive (they see "You are driving" on their
  next poll); if NOBODY can, the leg shows the amber "⏳ Looking for a
  driver" box (renamed from "Waiting for a driver") with the waiting
  families' homes + destination on a map. "I'm out entirely" = the normal
  full back-out. Test: `test_driver_decline_with_still_ride_hands_over_the_wheel`.

## 2026-07-13 batch 4 (UI polish round)

- **New `src/ConfirmSheet.tsx`**: a clean in-app confirmation dialog (rounded
  card, bold title + secondary message, buttons left→right — 2 side by side
  with cancel-left/confirm-right, 3+ stacked full-width). Replaced the OS
  `Alert.alert` for every *decision*: driver/rider back-out (GroupEventDetail),
  leave event, delete event, leave/remove group member (GroupsTab), remove
  friend (FriendsTab), delete-account two-step + phone-required
  (ProfileScreen). Error toasts ("Couldn't save", etc.) stay as native Alert.
  Wired via a `const [confirm, setConfirm] = useState<ConfirmConfig|null>` +
  `<ConfirmSheet config={confirm} onClose={…} />` per screen. Fixed a latent
  bug along the way: GroupsTab's remove-member dialog showed the raw owner id
  ("Remove <hex>?") — now passes the username.
- **Action row**: "Can't do this ride" (red) and "+ Request to drive" (green)
  now sit next to each other (gap 18, left-aligned) instead of pushed to
  opposite edges (`actionRow` in ProposedAssignmentView).
- **Pending drive note** ("⏳ Asked to take over driving…") recolored orange →
  blue (`drivePendingNote` #3B6FF0).
- **Drive-switch card buttons** (main screen incomingDrives) swapped to No-left
  / Accept-right (matches the join-request card convention), both `flex:1`.
- **"home" → "Departure at" on return-time displays**: every place that showed
  the event's lets-out time (`ret_leave_at`, which is when the return leg
  DEPARTS) mislabeled as "home {time}" / "Home by {time}" / "Leaves {time}"
  now reads "Departure at {time}" — App.tsx (drive-switch card, friend-invite
  card, group-broadcast card, event row), CalendarTab, GroupEventPreview,
  GroupEventDetail (description line + join-sheet summary). NOTE: deliberately
  left the participant's personal "Be home by" field/label (`ret_home_by`) —
  that's an arrival-home DEADLINE, a genuinely different concept from the
  return departure time, so "departure at" would be semantically wrong there.
- **Dead code removed**: the old tap-a-leg drive-control UI
  (selectedLeg/renderLegExtra path) was replaced last batch by the bottom
  sheet; this batch deleted its 10 orphaned styles (driveBox, checkbox*,
  driveFromNowRow, drivePeek*, etc.) from GroupEventDetail. `card`/`legBar`
  selection styles also gone from ProposedAssignmentView.
- Gates: 85 pytest, tsc clean. No backend changes this batch.

## 2026-07-13 batch 5 (UI polish + detail self-refresh)

- **ConfirmSheet softer palette**: primary soft-blue (#dbeafe/#1d4ed8),
  destructive soft-red (#fee2e2/#b91c1c), cancel light-red (#fef2f2/#ef4444,
  was gray) — the "Never mind" no-button is now light red per request.
- **Softer colored boxes app-wide** (target shade = the approval green
  #dcfce7/#15803d): drivePromptYes solid-green→soft-green; drivePromptNo &
  joinReqReject & rejectBtn gray→light-red; driveAskBtn solid-blue→soft-blue;
  joinBtn solid-green→soft-green. (Big-CTA solids that remain can be softened
  further if the user asks.)
- **Drive-request approval now in the event detail**: new `DriveApprovalCard`
  (collapsible "See the new route" preview via `drivePreview` + No/Accept via
  `respondDriveRequest`) rendered for `drivesToApprove`, mirroring the main
  screen. Join-request approval (`ApprovalCard`) and my-pending-join
  (`MyRequestCard`) were already there.
- **Map label clipping fixed** (`mapHtml.ts`): `placeTooltips` now scores each
  candidate label side by area falling OUTSIDE the map viewport (weight ×10,
  the heaviest penalty) so it picks a side that stays on-screen; `fitPad`
  bumped (14–36px, 8% of size) for label margin; the forced `UNIVERSAL_ZOOM`
  is now a CAP (`min(UNIVERSAL_ZOOM, fitZoom)`) not a force — a long route no
  longer zooms in past the fit and pushes end-stop labels off the map.
- **Detail self-refresh** (the "reload on its own" ask + the still-ride stale
  bug): unified `loadAssignments(autoAccept)` used by the mount effect,
  `refreshAssignments`, and a NEW 8s poll inside the sheet. The mount effect's
  participant signature now also includes `can_drive_out`/`can_drive_ret`, so a
  driver handoff (still_ride flips can-drive) triggers an immediate refetch; the
  poll catches everything else (another family's cancellation, an approved join,
  a switch) that lives in the assignments, not the roster. Backend was verified
  correct for both the series-default and dated views — this was purely the open
  sheet not re-fetching.

## 2026-07-13 batch 6 (still-ride staleness — real fix — + cancel gray)

- **"Never mind"/"Cancel" back to GRAY** (ConfirmSheet `cancel` kind). The
  actual "No"/"Reject" DECISION buttons (joinReqReject, drivePromptNo,
  rejectBtn) stay light red — only the quiet dismiss is gray.
- **Still-ride handoff showed a stale plan (driver who already handed off) and
  "wouldn't reload".** Backend was verified correct in BOTH the series-default
  and the dated (occ_date) views — the open sheet just kept showing the old
  generation. Three fixes, together robust:
  1. `getGroupEventAssignments` now sends `cache: 'no-store'` + a `&_=<ts>`
     cache-buster — a polled GET with an identical URL every tick could be
     served a cached (frozen) response.
  2. `loadAssignments` got a monotonic `loadSeq` guard so a slower, older
     fetch (e.g. a poll tick that started BEFORE the handoff and returns the
     pre-handoff driver) can't clobber a newer fetch's fresh result.
  3. `doRespond` now calls `refreshAssignments()` FIRST and unconditionally;
     the whole-event re-fetch (`getGroupEvent`) is in its own try/catch after,
     so it throwing no longer leaves the plan showing the old driver.
  The 8s in-sheet poll from batch 5 remains as the self-heal backstop.

## 2026-07-13 batch 7 (still-ride: THE fix via response value + join-as-driver)

- **Still-ride / back-out staleness — definitive fix.** All prior attempts
  (cache-bust, latest-wins, poll) treated the symptom; the real fix: the
  decline response from `POST /assignments/{id}/respond` ALREADY returns the
  freshly re-solved leg (verified: it returns the new driver + you as rider).
  `doRespond` now applies that returned `ProposedLeg` straight to
  `outboundLeg`/`returnLeg` state (the caller passes which leg via
  `legOfAssignment`), so the view flips to the new driver from the SAME
  response — no dependence on a follow-up GET that a cache/poll could serve
  stale. `refreshAssignments` still runs after to reconcile both legs +
  auto-accept the new seat. Backend was correct all along (confirmed for
  series-default AND dated views).
- **Join-as-driver prompt + approver signal.** In the join form, if the
  previewed plan puts YOU behind the wheel (`joinPreviewCp.driver.id ===
  mine.id`), a blue "🚗 the best plan has YOU driving" note shows, the button
  reads "Join & drive this leg", and submitting first opens a ConfirmSheet
  ("You'd be the driver … Okay to drive?"). The approver's `ApprovalCard` now
  shows "🚗 They'd become the driver for this leg" when the previewed car has
  the requester driving (matched by family name == requester_username).
- **Cancel/Never-mind reverted to GRAY** (only real No/Reject decision buttons
  stay light red) — from the same message.
- **DEFERRED / needs clarification**: "event preview doesn't take into account
  the driver switch" — the user's message was cut off mid-sentence and it's
  ambiguous which preview (GroupEventPreview non-participant view? the join
  route preview? the drive-switch preview?) and which switch (from-now-on
  already respected via prefers_drive_*; one-time is date-specific). Not
  implemented this batch — ask before building.

## 2026-07-13 batch 8 (false-gray fix + request-card UX)

- **"Grays out a leg I'm actually on" fixed.** `CarCard`'s `iAmInThisCar` was
  `!!mine && mine.response !== 'declined'` — a lingering `'declined'` response
  (churn guard preserving it, or a transient pre-refresh state) grayed the card
  as "Not your ride" even when the current plan has me in it (the reported
  "still-ride grays BOTH legs" / "thinks I'm not in the event"). Now it's just
  `!!mine`: a genuine back-out removes me from the car entirely (not a member →
  still grays correctly), but a stale `declined` no longer false-grays.
  Backend re-verified correct for every still-ride scenario (sole-driver leg →
  "looking for a driver"; shared → clean handoff; both legs stay consistent).
- **Cancel a pending drive-switch.** New `DELETE /group-events/{id}/drive-
  request/{req_id}?owner=` (requester-only; test added). Client
  `cancelDriveRequest`; a "Cancel request" button now renders under the
  "⏳ Asked to take over driving" note in the car card (`onCancelDrive` threaded
  through the Section/LegView/CarCard).
- **"Request sent" is now a ConfirmSheet** (single "Got it"), matching the
  other in-app dialogs, instead of the OS alert.
- **Incoming join request card (main screen)**: "View more ›" (which navigated
  to the event page) is now "See their route ▾" — expands the would-be
  route/itinerary INLINE (lazy `joinPreview` fetch, mirrors the drive-switch
  card). Accepting a join now STAYS on the main screen (removed the
  `openGeDetail` jump); the card just clears and the map/up-next refresh on the
  next poll.
- Still-ride note for the user: if it still misbehaves, hard-reload the Expo
  bundle — batch 7's direct-set-from-response + this false-gray fix must both
  be running.

## 2026-07-13 batch 9 (big feedback batch)

- **Next-ride-I'm-in fix (main screen)**: `myCarOn` (App.tsx) dropped its
  `response !== 'declined'` filter — a stale 'declined' was hiding the driver's
  real ride so their screen fell back to the WRONG occurrence/leg (showing
  tomorrow-morning when today's later ride was theirs). Same class of fix as
  batch 8's CarCard.
- **Cancel-request UI (#1)**: the pending drive-request note is now one line —
  "⏳ Asked to take over driving · **cancel this request**" (blue-bold inline
  link), not a separate button.
- **Looking-for-a-driver box**: (#6a) waiting-map pins used `family:'You'` for
  self, which broke the username→photo lookup (gray "Y"); now uses the real
  username (the `meId` label still says "You"). (#6b) added a green
  "🚗 I can drive this leg" button in the waiting box → volunteers to drive
  (`onOfferDrive` → `onVolunteer(leg,true)`), shown only if I'm one of the
  waiting families.
- **Decision scope (#7)**: "I can still ride" / "I'm out entirely" / "Back out"
  now ask a 2nd step on RECURRING events — "Just <day>" vs "Every time going
  forward". `POST /assignments/{id}/respond` gained `scope` + `occ_date`:
  `occurrence` writes a per-date override (availability 'no' for still-ride, an
  occurrence exception for out-entirely) and re-solves only that date; `series`
  = the old static-flag behavior. One-time events skip the prompt. Test added.
- **Couldn't reproduce (#4/#5)**: "no route under 'route if you join' yet it
  lets me join" + "rejoin without a request after cancel". Backend verified
  correct for rider AND can-drive rejoin (preview shows the route; rejoin is
  `pending`). Likely stale-view artifacts now fixed by batches 7-8; need exact
  steps/state if it recurs.
- **Deferred**: (#2) map label overlap ("Drop off John" should sit left of the
  middle pin) — placeTooltips got the offscreen penalty in batch 6; further
  de-collision is a blind layout tweak, left for a screenshot-driven pass.
  (#8) "edit participation → ask today-only after save" — the driving-decision
  scope (#7) is in, but per-occurrence editing of TIMES/SEATS via
  EditParticipationModal is a larger change (occurrence_availability only
  models drive answers + ride counts today); left as a follow-up.

## 2026-07-13 batch 10 (join-as-driver + occurrence lifetime + join-form UI)

- **Join-as-driver now works (was the "nothing happens" bug + the "no route
  under 'route if you join'" bug).** `_solve_leg_with_requester` (main.py) no
  longer treats "the joiner would drive, bumping the current driver to a
  RIDER" as a hard refusal. It now returns `(carpool, approver_owner, booted)`:
  `booted` (someone dropped ENTIRELY) is the only 409; a demotion is offered —
  `join-preview` returns the route, and `join-request` creates a PENDING
  request whose approver is the bumped driver. On approval `_commit_join`
  re-solves and the joiner drives (deterministic — same inputs as the
  preview). New test `test_join_as_driver_requests_the_bumped_drivers_approval`
  (made deterministic via seat capacity, NOT the owner-id tiebreak).
- **Occurrence stays on the main screen until it's actually over + 5 min.**
  `occurrenceMs` (App.tsx) `end` was the return DEPARTURE time, so a 3:20
  departure vanished at 3:21. Now `end` = when everyone's home: for two-way,
  my own `ret_home_by` (be-home-by) if set, else return-departure + 45 min;
  then +5 min grace. One-way = arrive-by + 5 min.
- **Join-form summary box + button restyled** (`GroupEventForm`): the
  monochrome indigo-on-indigo `reviewCard` is now a clean white card (dark
  bold title, gray meta); the "Join event" button is a bit larger/bolder.
- Note: `assign_roles`' driver tiebreak is `p.owner` (a random token) when
  constraint/cost tie — so which of two equal candidates drives is
  effectively random per session. Tests that need a specific driver must force
  it via seats/geometry, not assume an ordering.

## 2026-07-13 batch 11 (delete a group; owner-only)

- **Delete a whole group (owner only)** — NEW `DELETE /groups/{group_id}?owner=`
  (403 for non-owners, 404 if gone). `db.delete_group` removes membership +
  group chat (messages + read markers) + the group row, and DETACHES events
  posted to it (`group_id -> NULL`) so nobody loses a ride they'd joined. Test
  `test_owner_can_delete_group_others_cannot_events_detach`. Client:
  `deleteGroup`; a red "Delete this group" button (owner only) at the bottom of
  `GroupDetail` (GroupsTab), confirmed via ConfirmSheet; threaded through
  `onDeleteGroup` → App.tsx `doDeleteGroup` (reloads groups + events).
- **Delete an event (owner only)** already existed — `DELETE /group-events/{id}`
  + the "Delete this event" button in `GroupEventDetail` (creator-only via
  `onDelete`). No change needed; verified intact.

## 2026-07-13 batch 12 (join-refusal fixes, address, event emoji)

- **Join no longer wrongly 409s.** Two fixes in `main.py`: (1)
  `_committed_leg_roles` now skips a car whose DRIVER isn't live — its riders
  aren't really seated, and counting them made a join get refused as "would
  bump someone" when there was no live driver (bug 3b). (2)
  `_solve_leg_with_requester` returns `requester_drives`; the join-preview /
  join-request refusal now only fires for a plain RIDER join that drops a
  seated family — a join where the requester DRIVES (taking over the wheel) is
  always allowed even if it reshuffles (bug 3a). Test:
  `test_join_not_refused_when_only_a_defunct_drivers_car_remains`.
- **Review-screen address cutoff**: `shortLabel` (GroupEventForm) kept only the
  first comma-part, so a house-number home ("6904, Strata St, …") collapsed to
  "6904". Now a bare house number keeps its street.
- **Event emoji** (NEW): a creator picks an icon (⚽🏫🏊💼… `EVENT_EMOJIS`) in
  the create form + EventEditModal; it replaces 🏁 on the map destination
  marker, the itinerary "arrive" stop, and every place-name header.
  - Backend: `emoji` column on `group_events` (migration), on create/update/out
    + Create/Update bodies + `GroupEventOut`. Test
    `test_event_emoji_round_trips_and_edits`.
  - Client: `GroupEvent.emoji`, `GroupEventDraft.emoji`, create/update inputs;
    `eventEmoji(e)` helper (GroupEventDetail, exported); threaded `destEmoji`
    through `CarpoolMap`→`buildHtml` (`icons.dest`), `Timeline`, and
    `ProposedAssignmentSection`→LegView→CarCard; passed from the detail
    (Section, join/drive preview), the main screen (map + Up-next), preview,
    and form review. Small transient approval-card previews still show 🏁
    (left as-is; low value).

## 2026-07-13 batch 13 (the two "nothing happens" bugs — both root-caused)

Backend was verified CORRECT for both flows first (accept seats the rider;
no-driver join returns `approved`). Both were front-of-house problems:

- **Join a driverless leg / join-as-driver did nothing — SIBLING MODAL BUG.**
  `<ConfirmSheet>` (itself a `<Modal>`) was rendered as a SIBLING of the
  join-form `<Modal>` inside GroupEventDetail. A Modal opened while another
  Modal is already showing does not reliably surface above it (Android
  especially) — so the "You'd be the driver / Okay to drive?" confirm never
  appeared and tapping Join looked dead. This is also the earlier "join-as-
  driver: nothing happens, no request sent" report. FIX: the join-form Modal
  now renders its OWN `<ConfirmSheet>` (a descendant, so it stacks), and the
  outer one is gated on `{!joinLeg && …}` so exactly one is ever live.
  NOTE for future work: never open the ConfirmSheet from inside another modal
  without rendering it within that modal's tree.
- **"Accept" on a rider request did nothing.** `respond_join_request` used to
  `_commit_join` and then, if the re-solve couldn't seat them, UNDO the join
  and KEEP the request pending — i.e. Accept legitimately changed nothing and
  left the card sitting there. Now approve ALWAYS admits: the request row
  clears and they're on the leg; if no car can take them they're simply
  unmatched and the leg renders "⏳ Looking for a driver" (a visible,
  actionable outcome). Test:
  `test_approving_a_join_always_admits_even_if_no_car_can_seat_them`.
  Dead code removed with it: `_requester_carried`, the `prior_out/prior_ret`
  undo bookkeeping, and both clients' now-unreachable "No seat for them yet"
  branches (plus `onMessageOwner`, whose only use was that branch).
- Main-screen Accept now reports failures via `Alert` instead of a `setError`
  box that can be scrolled off — a failed Accept must be seen.

## 2026-07-13 batch 14 (join 500; riders≠seats; main-screen date)

- **500 on "request to join" — FIXED.** `join-request`/`join-preview` never ran
  the cross-field time checks `_validate_participant` does on create/redeem, so
  an out-of-range time (leave AFTER the arrive-by; be-home-by BEFORE the
  departure) built a backwards `TimeWindow` → pydantic → 500. New
  `_validate_join_body` on both endpoints returns a readable 422 naming the
  event's own time. Test `test_join_with_an_out_of_range_time_is_a_422_not_a_500`.
- **`seats` no longer doubles as party size.** It meant capacity-if-driving AND
  riders-if-riding — impossible, since the SOLVER picks the role. New
  `Trip.party_size` + `event_participants.party_size` +
  `join_requests.party_size` (both migrations, default 1):
  - `Carpool.seats_used` = Σ rider `party_size`; matcher cheap filters compare
    `seats_remaining >= rider.party_size`; `group_matcher` spends
    `d.trip.seats` on riders' `party_size`.
  - API: `ParticipantIn/Out.party_size`, `JoinPreviewBody.party_size`,
    `JoinRequestOut.party_size`; `_commit_join` persists it.
  - Client: a new always-visible **"How many riders in your family?"** field in
    `ParticipantFields` (create + edit participation). The detail's join form's
    "How many riders" was WIRED TO `seats` — now bound to `joinParty`, with a
    separate "Seats available for others" shown only when they can drive.
  - Test `test_seats_offered_and_party_size_are_independent`.
- **`unmatched_owners` was hard-coded `[]`** in `_leg_out_from_latest_generation`
  — so a family the plan couldn't fit (now very reachable via party_size)
  silently vanished instead of showing as waiting. It's now computed (live leg
  participants minus seated, minus that date's excepted).
- **Main screen didn't reflect a driver switch.** It fetched the SERIES DEFAULT
  (no `occ_date`) while the detail fetches the selected date — so a per-date
  switch showed in one and not the other. `selectedOccIso` now drives both
  `getGroupEventAssignments` and `myLegRoute` on the main screen; `myLegRoute`
  also got the same no-store/cache-buster the plan fetch has.

## 2026-07-15 batch (SchlApp pivot — Step 1: multi-car schema & models)

The app is being renamed **SchlApp** and pivoted to a multi-car, variable-
return-time system (5-step plan agreed with the user: 1 schema → 2 algorithm →
3 API → 4 design system → 5 screens; approval between steps). This batch is
**Step 1 only** — schema + Pydantic plumbing, ZERO solver behavior change:

- **`group_events.cluster_wait_min`** (default 20): the return-clustering
  knob — families whose pickup times are within this many minutes may share
  a car. `ret_leave_at` is REINTERPRETED as the event's *default* lets-out
  time. On `CreateGroupEventBody` (0–240) and `UpdateGroupEventBody`
  (None = keep current, so old clients can't reset it); on `GroupEventOut`.
- **`event_participants.ret_leave_at`** (NULL = event default): each family's
  OWN return pickup time ("my kid gets out at 6:00"). On `ParticipantIn/Out`,
  `_participant_fields`, `_PARTICIPANT_COLS`. `_validate_participant`: it
  can't precede `out_arrive_by`, and `ret_home_by` must now clear the
  family's OWN pickup time (falls back to the event default as before).
- **`occurrence_availability.ret_leave_at`**: per-DATE pickup override —
  where the weekly prompt's "Tue 6:00, Thu 3:00" answers will land.
  `set_occurrence_availability` takes it; `AvailabilityOut` ships it.
- **`join_requests.ret_leave_at`**: a return-leg joiner's time travels with
  the request (same reason party_size does). `JoinRequestOut` ships it.
- **`assignments.depart_at`** + `ProposedCarOut.depart_at`: each CAR's own
  planned departure (return clusters leave at different times).
  `create_assignment_generation` accepts optional `depart_at` per car dict.
  Not populated yet (Step 2).
- **NEW `drive_history`** (fairness ledger): PK (event, leg, occ_date,
  owner), `people_carried`. `record_drive` (idempotent INSERT OR IGNORE),
  `drive_counts(owners, since, [event])` — cross-event by default.
  `ParticipantOut.drives_this_month` (30-day window, batched one query per
  event in `_group_event_out`). NOT yet written by the freeze path and NOT
  yet read by the solver — both are Step 2.
- **NEW `car_pins`** (manual "put me in Sarah's car"): owner+leg+occ_date
  (NULL = series) → target_driver_owner. `set_car_pin` (replace),
  `clear_car_pin`, `list_car_pins`, `pins_for_leg` (dated pin overrides
  series pin). Shipped as `GroupEventOut.car_pins` (`CarPinOut`). Solver
  honoring + endpoints are Steps 2–3.
- **NEW `weekly_submissions`**: (owner, event, week_start=Monday-ISO) marker
  for "answered the weekly prompt"; the ANSWERS themselves will land as
  occurrence_availability/exceptions rows. `mark/get/list_weekly_submissions`.
- `delete_group_event` cleans up all three new tables. All columns are
  additive ALTER TABLEs (dev DBs migrate in place, nothing dropped).
- Tests: 3 new (`test_multicar_schema_round_trips`,
  `test_participant_ret_leave_at_is_validated`,
  `test_weekly_submission_bookkeeping`); one existing exact-dict test updated
  for the new `ret_leave_at` key. **97 pytest green, tsc clean.**

## 2026-07-15 batch 2 (SchlApp pivot — Steps 2–5, run autonomously per user)

User said "proceed with the steps automatically" after approving Step 1.
All four remaining steps landed; gates: **110 pytest, tsc clean**.

**Step 2 — the algorithm (group_matcher.py + main.py):**
- Return-time clustering with NO new machinery: `_leg_participants` now
  builds each family's return boarding window as [THEIR pickup time, +
  event `cluster_wait_min`] via `_effective_ret_leave` (per-date override >
  participant `ret_leave_at` > event default) — the existing dropoff
  interval-intersection then clusters compatible times and splits the rest
  into separate cars. `_effective_ret_leave` re-anchors times onto the
  event's anchor date (time-of-day only) so per-date overrides can't build
  never-intersecting windows (the recurring-normalization bug class).
  Validation comparisons in `_validate_participant`/`_validate_join_body`
  switched to time-of-day for the same reason. RET_PICKUP_TOLERANCE_MIN is
  now only a pre-migration fallback (`_cluster_wait_min`).
- `assign_roles` policy grew two stages (docstring updated): pins are
  seated FIRST (a pinned rider can't be stolen by a cheaper seat; an
  infeasible pin silently falls back), and fairness — `LegParticipant.
  recent_drives` adds `FAIRNESS_MIN_PER_DRIVE` (6) synthetic minutes per
  recent drive to OPENING that person's car, plus ties in the processing
  order break toward seating frequent drivers as riders. The insertion
  search/commit was refactored into `_best_insertion`/`_commit_insertion`.
- `_decorate_solver_inputs` (main.py) feeds both from the db
  (drive_counts 30-day cross-event window, pins_for_leg) on every solve —
  including `_solve_leg_with_requester`, so previews match commits.
- `_freeze_past_occurrences` now writes the fairness ledger
  (`_record_drive_history`, idempotent) for every settled occurrence.
- Cars persist + ship `depart_at` (fresh-solve and stale-view paths).
- Join flow carries `ret_leave_at` end-to-end (JoinPreviewBody →
  join_requests → approve).
- KNOWN SOLVER PROPERTY re-confirmed: two equal can-drivers tiebreak by
  owner id (random per run) — a test asserting who drives must force it
  (prefers/seats/geometry); `test_pin_endpoint_hops_cars_and_unpin_restores`
  was flaky for exactly this until A got `prefers=True`.

**Step 3 — endpoints:**
- `POST/DELETE /group-events/{id}/pin` (validated: joined target, not
  yourself; dated pin overrides series pin) → re-solve → both legs back.
- `GET /weekly-prompt?owner&week_start` → per joined event running that
  week: occ_dates, submitted flag, default + my ret times.
- `POST /group-events/{id}/weekly-schedule` → batch of `WeeklyDayIn`
  (riding, per-leg drive answers, per-day `ret_leave_at`, counts) landing
  as occurrence_exceptions/availability rows + `mark_weekly_submission`,
  then re-solves every touched future date (past-frozen rules preserved).

**Step 4 — design system:** app-wide warm remap (sed over every hex):
slate→plum-tinted grays, blue `#3B6FF0`→deep purple `#6C5CE7`, indigo
fills→lavender, greens/reds softened. `UI` tokens extended (accentAlt,
dangerSoft/successSoft/warningSoft, radius 20 + radiusSmall, `UI_SHADOW`
soft plum shadow). Life360/Cozi north star.

**Step 5 — screens:**
- **SchlApp rename**: app.json name + permission strings; LoginScreen
  redesigned (🚗💨 mark, purple wordmark, tagline "Getting every kid where
  they need to be — together.", friendlier copy).
- **Weekly prompt UI**: new `src/WeeklyPromptSheet.tsx` (per-day cards:
  We're going/Skipping chip, tri-state Drive there?/back? chips, per-day
  pickup TimeField prefilled from my/default time; "That's my week ✓").
  Lavender banner on the Events screen (App.tsx `weeklyUnanswered`) with
  one "Plan {event} ›" button per unanswered event; refreshes on submit.
- **Multi-car detail**: CarCard shows `🕒 Leaves at {depart_at}` chip,
  "{name} is driving"/"Riding along:" microcopy, "Another car in this
  carpool" (was "Not your ride"); on other cars a purple "→ Ride with
  {name} instead" (pin + re-solve; recurring events ask Just-today/Every-
  time via ConfirmSheet); pinned car shows "📌 You chose this car · back
  to automatic". Wired through Section→LegView→CarCard with
  pinTargetOutbound/Return from `event.car_pins` (dated > series).
- **Forms**: ParticipantFields grew "When we get picked up" (event-time
  default vs own TimeField) → `ret_leave_at` in create/join/invite/
  broadcast (GroupEventForm, drafts include it) and EditParticipationModal
  (explicit null to clear). Participants list line adds "· drove N× this
  month" (the ledger, out in the open).
- Client types/api mirrors for everything above (types.ts, api.ts).

**Not done / notes:** the per-leg join sheet in GroupEventDetail doesn't
yet collect `ret_leave_at` (API accepts it; UI passes nothing — event
default applies). Old dev DBs migrate in place (additive columns only).
Visual verification pending the user's own emulator run, as always.

## 2026-07-15 batch 3 (codebase cleanup: N+1s, dedup, big-file splits)

User asked for a whole-codebase pass: redundancies, inefficiencies, and
splitting oversized files. Gates after every phase; final: **110 pytest,
tsc clean.**

**Inefficiency — the poll-path N+1 (the one flagged in "Open items") is
fixed.** New `db.get_usernames(ids)` / `db.get_profiles(ids)` batch lookups
(one query/connection each, de-duped, unknown ids → None/absent).
`_group_event_out` now makes ONE names query + ONE profiles query + ONE
fairness query per event (covering participants, join/drive requests, and
pins) instead of 2+ connections per person per event per 8s tick.
`_leg_participants`, `_solve_and_persist_leg`'s output loop, and
`_leg_out_from_latest_generation`'s member roster are batched the same way.
`_participant_out` takes optional dicts and falls back to single lookups so
no call site silently regresses.

**Backend dedup.** `_rebuild_carpool(driver, riders, mode)` is now the one
place the view paths rebuild a persisted car (mode dispatch + departure
policy — both `_leg_out_from_latest_generation` and `_viewer_leg_carpool`
restated it). `_legs_view(ge_row, occ_date)` replaces the four hand-rolled
ProposeGroupEventResponse blocks; `_resolve_pin_change` dedupes pin/unpin's
re-solve logic.

**Backend split — `app/planning.py` (819 lines) out of main.py (2,985 →
2,243).** Pure moves, no logic changes: routing/geometry provider setup +
geometry cache, RET_PICKUP_TOLERANCE_MIN/FAIRNESS_WINDOW_DAYS, all the
`_leg_participants`/ret-time helpers, `_solve_and_persist_leg` +
`_persisted_leg_structure`/`_cars_structure`, `_freeze_past_occurrences`/
`_auto_solve`/`_record_drive_history`, `_leg_passed`/`_generation_cars`,
`_waiting_leg_out`/`_leg_out_from_latest_generation`/`_viewer_leg_carpool`/
`_rebuild_carpool`/`_legs_view`, and the ProposedMember/Car/LegOut +
ProposeGroupEventResponse models. main.py imports them by (underscore) name
— explicit, minimal-diff choice. planning.py knows nothing about FastAPI.
**db.py (1,899) deliberately NOT split** — it's one cohesive
section-per-table module; a db package refactor would touch every import
for little navigational gain. Revisit only if it keeps growing.

**Mobile dead code removed.**
- `displayCarpool` (an identity passthrough since the mapHtml dropoff fix)
  — deleted, all 6 call sites unwrapped.
- The `myRouteOverride`/`myRouteOutbound`/`myRouteReturn` prop chain in
  ProposedAssignmentView — threaded through three layers, read by nobody
  (the detail shows the whole car on purpose). Gone.
- `volunteeringOut`/`volunteeringRet`/`volunteerBusy` Section props (display
  half of the volunteer UI removed in batch 2 of 07-07) + the volunteerBtn/
  sectionHeading/joinPendingText styles; the detail's now-write-only
  volunteerBusy state.
- theme.ts: unused `tripTitle`, `windowStr`, `accentAlt`.

**Mobile splits (self-contained components with their own styles/fetches):**
- `src/RequestCards.tsx` (252): ApprovalCard / MyRequestCard /
  DriveApprovalCard out of GroupEventDetail (1,887 → 1,656). While moving,
  the join previews now pass the request's `ret_leave_at` — the approver's
  preview matches what approval actually commits (was quietly omitted).
- `src/HomeRequestCards.tsx` (220): IncomingJoinCard / IncomingDriveCard out
  of App.tsx (2,254 → 2,082). The cards own their expand/lazy-preview state
  (keyed by request id, so it survives the 8s poll); App dropped the four
  preview-cache/open-set state pieces + toggle functions, and `joinPreview`/
  `drivePreview`/`useRef` imports. Styles copied verbatim.
- ProposedAssignmentView: 604 → 554 after the dead-prop sweep.

**Still big, deliberately:** App.tsx (2,082 — the events tab's state web is
genuinely shared), GroupEventDetail (1,656 — the calendar day-sheet is the
next natural extraction if it grows again), db.py (above).

## 2026-07-15 batch 4 (design feedback: blue back, Life360 SHELL, leg UX)

User feedback with Life360 screenshots. Key clarification, now a memory too:
**"model like Life360" means the INTERACTION/LAYOUT patterns (floating
controls over a full map, bottom sheet, pill selectors), NOT the colors —
the purple was disliked; accent is BLUE (#3B6FF0) again.** Gates: 110
pytest, tsc clean.

- **Palette reverted** to the original slate+blue via a reverse hex sweep
  (kept: bigger radii, softer greens/corals from earlier feedback rounds,
  UI_SHADOW now navy-tinted). theme.ts token docs updated.
- **Map**: destination badges are WHITE circles now (were dark slate —
  "black blob behind the emoji"). `DESTINATION` token deleted (dead).
- **Leg UX rework (ProposedAssignmentView)** per the described flow:
  - Only MY car renders as the full card (map/itinerary/actions).
  - Every other car sits behind a collapsed "Other carpools (N) ▾" /
    "Who's already going (N) ▾" toggle → compact rows (driver · leaves at ·
    N riding) with a "Ride with them ›" pill (the pin/hop, meInLeg only).
  - Not on the leg → one big blue "＋ Join this leg" (or "Start this leg")
    button; the form → auto-match flow is unchanged underneath.
  - MY pending join ask (MyRequestCard) renders DIRECTLY beneath the leg
    it's about (new `renderPendingJoin` prop threaded Section→LegView),
    not in a separate pile below.
  - CarCard's own per-card hop link + "Another car in this carpool"
    dimming removed (superseded by the rows).
- **Life360 shell (App.tsx Events tab → "Home")**:
  - The map IS the screen (height = 50% of window) with FLOATING controls
    over it: ⚙️ circle (opens Settings/Profile; shows a drafts badge) —
    center white PILL with the selected event's emoji+name and a ⌄ (taps
    open the event picker; falls back to "SchlApp"/create) — 💬 circle
    with the unread badge. Right edge: blue ＋ (create), 🔑 (join by code),
    📝 (drafts, when any).
  - Content lives in a rounded-top SHEET pulled 24px up over the map with
    a drag-handle bar (visual affordance; scrolling inside).
  - Old white header row (title, username·logout links, chips) deleted;
    **Log out moved into ProfileScreen** (new `onLogout` prop, a quiet row
    above Delete). The redundant own-profile ProfileViewModal path +
    `contactFromProfile` and the map Legend row (+ its styles/imports) are
    gone. Tab bar: shadowed white bar, 🏠 "Home" first, blue active tint.
- Weekly banner: the "A minute now saves everyone's morning…" subtext is
  removed (user disliked it); the title + per-event buttons stay.
- WATCH ON EMULATOR: floatTopRow uses top:54 for the status bar (no
  SafeAreaView — fine on modern iPhones, check Android); the -24 sheet
  overlap sits over the map's WebView (touches inside the sheet win).

## 2026-07-15 batch 5 (shell polish + detail redesign, from screenshots)

Screenshot-driven follow-up to batch 4. tsc clean; no backend changes (110
pytest unchanged). Model note: switched to Opus 4.8 mid-work.

- **Draggable bottom sheet (real).** New `src/DraggableSheet.tsx` — a
  PanResponder + Animated sheet (JS driver, NO new deps) that snaps between a
  low "peek" (default, more map) and a high "expanded", dragged by its handle.
  App's events tab now: `eventsRegion` (flex:1) holding a fixed-height map
  (`MAP_HEIGHT = SHEET_COLLAPSED_TOP = 0.60·winH`) + the absolute sheet
  (`SHEET_EXPANDED_TOP = 0.13·winH`). The old fixed `styles.sheet`/`results`/
  `sheetHandle` are gone. Default lower than before (0.60 vs 0.50) so more map
  shows, per feedback ("start a little lower"). The pan lives only on the
  handle strip, so content still scrolls.
- **Chevron removed** from the event pill (the "upside-down triangle").
- **Map control collisions fixed.** `mapHtml`: Leaflet `zoomControl: false`
  (the +/- buttons collided with the floating gear; pinch still zooms, Life360-
  style). `CarpoolMap` got `recenterInsetBottom` + `recenterSide` props; the
  main map lifts the ◎ recenter clear of the collapsed sheet and moves it to
  the LEFT, while the ＋/🔑/📝 stack stays on the RIGHT — no more overlap.
- **Event detail redesigned** (GroupEventDetail): the header is now an
  emoji-logo tile (soft-blue rounded, `eventEmoji`) + name + a single quiet
  meta line (`There by … · back … · Weekly`). This REPLACES both the old plain
  title AND the redundant "🏫 School ▾" summary card that repeated the place
  name right underneath (the main clutter). `descOpen` state + `summaryCard`/
  `expandHint` (main-detail use) removed; `summaryCard` styles kept for the
  join sub-modal. Date stepper is now a soft pill. `participantLine` dropped
  the "· drove N× this month" suffix (decluttered; fairness still drives the
  solver). Screen padding tightened.
- **Emoji as the event logo everywhere**: the Groups list/`GroupDetail` event
  rows now show the event emoji in a soft-blue tile (`EventAvatar` rewritten;
  a GROUP of people still gets the colored-initial circle) — matching the map
  pill and the detail header.
- **Main vs Groups detail UNIFIED.** The Groups page used to render its OWN
  `GroupEventDetail` without `initialDate`/`initialLeg`/`onDelete` — so the
  occurrence date and the creator's Delete button differed/went missing.
  GroupsTab now bubbles a joined-event open UP via new `onOpenJoinedEvent` →
  App's `openGeDetail`, so BOTH entry points render the ONE detail with the
  same props. GroupsTab's internal joined-detail + its EditParticipationModal
  path removed (unjoined preview + broadcast-join kept, the latter now also
  routes up).
- Log out already lives in Settings/Profile (batch 4); unchanged.

## 2026-07-15 batch 6 (azure shift, gradients, drag-anywhere, detail v2)

Screenshot feedback round (Opus 4.8). tsc clean; no backend changes (110
pytest). Big theme direction change — see memory feedback-design-language.

- **Accent shifted azure**: `#3B6FF0` → **`#2F80ED`** app-wide (user pointed at
  a cornflower/azure swatch; asked for azure / light-purple / slate-blue —
  went azure, safest given the earlier no-purple). theme.ts `UI.accent` +
  `accentDeep #1E6FE0` + `accentLight #6BA6F5`. One-token change if they want
  a different shade.
- **Single-hue (blues only) pass**: swept the green "your action" + amber
  "waiting/warning" colors to blues across the app (sed over all mobile
  files). Map route line + "you" tooltip green→azure (`PREVIEW_ROUTE
  #1E6FE0`). Timeline my-stop green→azure. The "You're driving/riding" line
  is now a **blue left→right GRADIENT strip** (`mineStrip`), the "this is
  your action" highlight the user asked for. Reds kept for destructive
  (Leave/Delete/decline); the 4-state calendar dots kept semantic.
- **Gradients with NO new dep**: `expo-linear-gradient` isn't installed and
  adding it needs a user install step, so new `src/Gradient.tsx` paints a
  gradient with interpolated color bands (pure RN). Used for the detail
  header wash + the action strip. `theme.GRAD` holds the stops
  (headerFade, actionFade, actionWash).
- **Sheet drags ANYWHERE now** (`DraggableSheet` rewrite): the whole sheet is
  the drag target, not just the handle. Trick without a gesture lib: inner
  ScrollView `scrollEnabled` is OFF while collapsed (so any drag/scroll
  expands it) and ON once expanded (the pan only steals a downward drag from
  scroll-top to collapse). Tapping the handle also toggles. Default still the
  low peek.
- **Weekly prompt orientation fixed**: it was top-anchored with an ugly gray
  gap (KeyboardAvoidingView had no flex:1). Now a proper bottom sheet
  (`avoider` flex:1 + flex-end + paddingBottom TAB_H=84); the backdrop stops
  above the tab bar so the four nav tabs stay visible under it. Added a grip.
- **Event detail v2**:
  - Azure→white **gradient header wash** bleeding from the top through the
    title (`headerFade`, bleeds past the 16px screen padding to the edges).
  - Header meta **no longer shows "back {time}"** — return times are
    per-family/flexible now, so a single event-wide "back" was misleading and
    was ALSO what got cut off. Now just "There by {t} · {recurrence}".
  - **Participants redone**: avatar rows (photo→emoji→initial via
    `PersonAvatar`) in one soft card; header reads "N families".
  - **Invite code redone**: an azure card with the big spaced code + Copy /
    Share pills (Share is the filled primary). Removed the old
    `mintedBox`/`row`/`name`/`meta` styles.
  - Join-modal "Join & recalculate" button green→azure.
- **Home floating controls** nudged up (`floatTopRow` top 54→44) + chevron
  already gone.
- WATCH ON EMULATOR: the drag-anywhere sheet's scrollEnabled toggle (make
  sure taps on peek buttons still fire and mid-content scroll doesn't
  collapse); the weekly sheet's tab-visible-behind trick; the band-gradient
  performance (should be trivial at the few spots used).

## 2026-07-15 batch 7 (lighter blue, soft buttons, weekly redesign, tab fix)

Screenshot feedback (Opus 4.8). tsc clean; no backend changes (110 pytest).

- **Tab bar always visible**: the draggable sheet (elevation 16) extends BELOW
  its layout box when collapsed and was painting over the nav tabs. Bumped
  `bottomTabBar` to elevation 30 + zIndex 30 so the four tabs always show.
- **Lighter accent**: azure `#2F80ED` → cornflower **`#4A90E2`** app-wide
  (route line `#2F6FD6`, accentLight `#8FBEF5`). One-token change in theme.ts.
- **Less blue overall**: itinerary **times are now light gray** (`#94a3b8`)
  EXCEPT the stops that concern you (your pickup/drop-off/home), which stay
  blue — see `Timeline` (`DEFAULT_TIME_COLOR`, mine `#2F6FD6`).
- **Buttons softened app-wide**: the bold solid-color/white-text CTAs and ALL
  save buttons → a soft light-blue pill (`#e6effc`) with deep-blue medium
  (700, not 800) text (`#2F6FD6`). New `theme.BTN` (soft/softText) documents
  the pattern; converted join/offer/invite-Share/save/submit/create/login/
  weekly/accept across ProposedAssignmentView, GroupEventDetail, App,
  ProfileScreen, Edit/EventEditModal, GroupEventForm, Groups/FriendsTab,
  LoginScreen. LEFT solid: FABs (＋/Fab), chat bubbles, MonthGrid selected day
  (those read right as solid).
- **"You're driving" strip redone**: was a bold solid-blue bar with white
  text; now a soft blue→white left-fade (`GRAD.mineFade`) with dark-navy text
  (`#1e3a8a`) — the same tint the itinerary uses on your own stops, per the
  ask. `GRAD.actionFade` removed.
- **Weekly plan redesigned (Life360 feel)**: big bold "Your week" heading +
  quiet subtitle; each day a clean white card with an **iOS-style segmented
  control** (light track, selected raised on a white pill) for Going/Skip and
  the Yes/No/Not-sure drive answers; pickup TimeField. Corny "That's my week
  ✓" → **"Save"**, "Maybe later" → "Not now". New `Segmented`/`DriveQuestion`
  (replaced `DriveChips`). Still a bottom sheet above the tab bar (batch 6).
- **Event detail header pushed up** (`screen` paddingTop 54→40) so the title
  sits higher in the gradient wash; invite Share pill softened too.
- WATCH ON EMULATOR: tab bar now over the sheet (confirm tabs tappable + the
  collapsed peek doesn't hide the last card behind them); the segmented
  controls' selected-pill shadow on Android; the soft buttons' contrast.

## 2026-07-15 batch 8 (gradient/route/zoom, whitespace, weekly v2, subheads, ride carousel)

Screenshot + video feedback (Opus 4.8). tsc clean; no backend changes (110 pytest).
Self-reviewed with a 10-agent adversarial workflow before finalizing — fixed 4
confirmed bugs it found (noted inline below).

- **Gradient "starts sooner"**: `GRAD.headerFade` top color deepened
  `#dbeafe`→`#cfe1fb` and the wash height cut 150→124 (`GroupEventDetail`
  `headerFade`), so the blue reads immediately and resolves to white higher up.
- **Route lines lighter**: `PREVIEW_ROUTE` `#2F6FD6`→**`#6BA6F5`** (soft azure)
  — every map's line + leader dots.
- **Zoom +/- on every map**: a joined white pill vertically centered on the
  map's middle-LEFT (`CarpoolMap` `zoomCol`/`zoomBtn`), injecting new
  `window.zoomIn/zoomOut` (`mapHtml`). Leaflet's own zoomControl stays off. On
  the main map it sits clear of the bottom-left recenter and bottom-right action
  stack (different vertical bands).
- **Home sheet whitespace → "ends at the last event"**: `DraggableSheet` is now
  content-aware — the collapsed peek is unchanged, but the EXPANDED height is
  capped to `handle + content`, so a short list no longer opens onto a void.
  BUGFIX (review): a `panning` ref guards the re-placement effect so the 8s home
  poll can't grow the content and yank the sheet mid-drag.
- **Weekly plan fully redesigned** (`WeeklyPromptSheet`): now a **full-screen**
  modal (covers the tab bar). "Plan your week" + a **"Week of Jul 13"** line with
  ‹ › week nav (can't page before this week); a row of tappable **day bubbles**
  (the days the event runs, Mon-first) flanked by ‹ › day arrows; the selected
  day shows Going/Skip · can-drive there/back · pickup time · **Riders** and
  **Open seats** steppers (default from my participation's party_size/seats,
  passed from App.tsx). BUGFIX (review): submit sends **only days the user
  actually touched** — restating every weekday would silently wipe a pre-existing
  per-date skip / pickup time / drive answer the sheet never loads.
- **Subheadings restyled app-wide**: the gray ALL-CAPS letter-spaced section
  labels → **light-blue `#4A90E2`, bold, sentence case** (new `theme.SUBHEAD`).
  Swept `App` (sectionTitle), `ProposedAssignmentView` (leg titles),
  `GroupEventDetail` (sectionLabel + inviteLabel), `CalendarTab`, `FriendsTab`,
  `GroupsTab`, `GroupEventPreview`, `GroupEventForm`. (Left input fields and the
  tiny "Past" status tag alone.)
- **"View other rides" carousel** (new `src/OtherRidesSheet.tsx`): the old
  collapsed "Other carpools ▾" list + `OtherCarRow` are gone. A **"View other
  rides (N)"** pill now opens a **half-height** bottom sheet of
  **horizontally-swipeable flashcards** (78%-width so neighbours peek), each =
  that carpool's map + itinerary + who's in it, with "Ride with them ›" to hop
  in. BUGFIX (review): cards are fixed-height so the inner ScrollView actually
  scrolls, and their maps pass a new `dragging={false}` (threaded
  `CarpoolMap`→`buildHtml`→`L.map({dragging})`) so a pannable map doesn't swallow
  the sideways swipe on Android.
- WATCH ON EMULATOR: the weekly bubbles + steppers on a small screen; the
  carousel's horizontal swipe AND per-card vertical scroll on Android; the sheet
  cap leaving ~20px under the last event (not a void, not clipped); zoom buttons
  not overlapping the recenter control.

## 2026-07-18 batch 9 (system font, weekly v3 w/ per-leg going, black subheads, detail bubbles)

Screenshot feedback round (Fable 5, /ui-ux-pro-max consulted). tsc clean · 110 pytest.

- **System font app-wide**: every `fontFamily: 'Nunito_*'` override removed
  (25 files, scripted) + the `useFonts` loader/gate in App.tsx — the app now
  renders in **SF Pro (iOS) / Roboto (Android)**, exactly Life360's choice.
  `fontWeight`s were already paired everywhere so hierarchy survives. The
  `@expo-google-fonts/nunito` package stays installed but unused.
- **Weekly planner v3** (`WeeklyPromptSheet`):
  - **All event days now show as bubbles.** Root cause of the missing Mon/Tue:
    bubbles were derived from `occ_dates`, which skips pre-creation days (the
    event was created on a Wednesday). Backend `WeeklyPromptEventOut` now also
    sends the event's **`days` pattern** (types.ts updated); past /
    pre-creation days render grayed-out + disabled, and the selection hops to
    the first plannable day on week change.
  - **There vs back are now distinct**: the per-day picker is
    **Both ways / There / Back / Skip** (maps to the API's `ride_leg`;
    one-way events keep Going/Skip). The drive-there question only shows when
    going there, drive-back + pickup time only when coming back.
  - **Open seats sits under both drive questions** (before pickup time);
    Riders last. Content moved up (paddingTop 54→44, tighter rows); the
    flanking day-step arrows were dropped so every bubble fits.
  - Title header wears the azure→white wash (`GRAD.headerFade`, steps 40) and
    the event line is an emoji-in-circle + bigger name.
- **Subheadings black + bigger**: `theme.SUBHEAD` → `#0f172a` @ **15pt** (was
  azure 13) — flows to every section label (main screen, detail legs,
  families, Friends/Groups/Calendar/forms).
- **Home weekly banner redesigned**: "Plan for the week ahead" (plain dark
  title) + one white row per event — event emoji in a soft circle on the left,
  "Plan {event} ›" on the right.
- **Maps**: the home marker is a **white** circle now (no blue-filled icons);
  YOUR person pin gets a thin **azure ring** (a stroke, not a fill) so you
  still read apart from someone using the same avatar emoji.
- **Event detail**: the ‹ date › stepper is replaced (recurring events) by the
  **same week-of + tappable day-bubble picker** as the planner (‹ › moves a
  week; one-time events keep the stepper). Header gradient lightened
  `#d8e7fc` and rendered at 40 bands (no visible striping); the "your ride"
  fade also smoothed (36 bands).
- **Color declutter**: stray indigo/purples + off-blues consolidated into the
  palette (`#1d4ed8`/`#3b6fb5`/`#4f46e5`/`#6d28d9`→`#2F6FD6`,
  `#3730a3`/`#312e81`/`#4c1d95`→`#1e3a8a`, `#7c3aed`→`#4A90E2`, lavender
  fills→soft azure). The invite-box Share button + InfoModal OK button were
  still solid fills — now soft pills. Cards rounded up a notch (leg cards 18,
  people card 18, itinerary highlight 10, embedded maps 14).
- WATCH ON EMULATOR: system-font weights on Android (Roboto '800' renders as
  sans-serif-black-ish); the 4-option Both ways/There/Back/Skip segmented on a
  narrow screen; disabled (gray) bubbles this week vs next week all-active;
  the detail's bubble row on 6-7-day events.

## 2026-07-18 batch 10 (per-date earliest-leave, no blue boxes, black subheads, detail declutter)

Feedback round with a Life360 reference PDF (life.pdf — big black headings +
boxless icon-circle rows). tsc clean · **111 pytest** (one new test).

- **NEW CONSTRAINT — per-date "Earliest you can leave"** (parents leave for
  work at different times): `occurrence_availability.out_earliest_leave`
  column (+ migration), `WeeklyDayIn.out_earliest_leave` (422 if ≥ arrive-by),
  written on both leg upserts, surfaced on `AvailabilityOut` and
  `WeeklyPromptEventOut.my_out_earliest_leave`, and **consumed by the solver**:
  `_out_time_overrides` mirrors `_ret_time_overrides` (re-anchored time-of-day)
  through `_leg_participants` in solve + both view paths. New test
  `test_weekly_out_earliest_leave_override_binds_that_days_solve` proves an
  override too tight to make the pickup leaves the family unmatched on that
  date only. The planner shows the field whenever you're going THERE
  (defaulted from your standing time, sent only when touched).
- **Subheads actually fixed**: batch 8's sweep had HARDCODED the blue label
  styles instead of using `theme.SUBHEAD` — the token was black but unused.
  All 8 files (+ App's sectionTitle) now spread `...SUBHEAD`, and the token is
  **17pt near-black** ("1-2 sizes bigger and black"). The invite-card caption
  became a plain gray caption.
- **No blue boxes** (the PDF pattern): the home weekly banner is now a plain
  section heading — "Plan for the week ahead" — over **boxless rows** (emoji
  in a 46px soft circle · bold accent "Plan School" · gray "Set your days and
  times" · chevron). Drive-prompt cards, group-broadcast invite cards, the
  detail's invite-code card, pending-join card, and both request-approval
  cards all went blue-tint → **white with a hairline border**.
- **Standardized top spacing**: Friends/Groups tabs paddingTop 16 → 44,
  Calendar +32 — every screen's title now starts at the planner's height
  (16 sat titles under the status bar; the reported "Groups too close").
- **Planner title/date polish**: day heading is now "Monday · Jul 20" (bold
  day, quiet gray date).
- **Event detail decluttered** (parents scan it weekly, 10+ member events):
  - CarCard dropped the "🕒 Leaves at", "👤 Riding along:", and "ETA …
    detour" lines — **the timeline already says all three** ("John departs
    7:53" / "Pick up Bob" / "Arrive 8:00"); the card is now strip → map →
    timeline → actions.
  - The families roster collapses to ONE row: overlapping avatar stack (first
    5) + "N families" + chevron; tap to expand the full list.
- WATCH ON EMULATOR: the boxless weekly rows against the sheet's gray; the
  avatar-stack row with 1-2 vs 8 participants; "Earliest you can leave"
  defaulting from your standing time; tab titles now sitting lower.

## 2026-07-18 batch 11 (boxless event rows, Life360 trip cards for legs)

Feedback vs the Life360 driver-detail reference. tsc clean · 111 pytest
(no backend changes).

- **"Your events" matches the plan section**: boxless rows — event emoji in a
  46px soft circle (deeper tint when selected), name (accent when selected),
  "Weekdays · 2 families" + "8:00 AM → 3:00 PM" gray sublines, ⏳ when a
  request is pending, chevron. Tap selects; tap again opens detail (unchanged
  behavior, just no bordered box and no "Details ›/Tap to view" links).
- **"No events for the next N days!" banner removed** — with nothing imminent,
  Your events sits directly beneath the plan section (`daysUntilNextEvent`
  memo deleted).
- **Leg cards are now Life360-style trip cards** (`ProposedAssignmentView`
  CarCard): the MAP rides **full-bleed across the top** of a white
  rounded-20 card; beneath it on white: bold "You're riding with John" /
  "You're driving", a quiet "7:53 AM – 8:00 AM" range, then the timeline and
  the action links. The gradient "mine strip" is gone (the whole card is your
  ride now) — `Gradient`/`GRAD` imports dropped from this file.
- **"Waiting for a driver" box** → white + hairline (was the last tinted box
  in the legs), title black, sub gray.
- **Detail's "Riding both ways…" participation card** → boxless main-screen
  row: MY avatar in a soft circle + plan line + times subline + Edit/Leave
  links (was a bordered white card).
- **"You asked to join…" pending card**: text de-blued (title near-black; the
  card itself went white in batch 10).
- WATCH ON EMULATOR: selected-event affordance (accent name + deeper circle)
  being obvious enough; the full-bleed map's corners clipping cleanly on
  Android (overflow:hidden + border radius); the events list density with 3+
  events.

## 2026-07-18 batch 12 (detail polish: wrap, "Your plan", boxless pending, subtitle scale)

Small follow-up round ("designs are much better"). tsc clean · 111 pytest
(no backend changes).

- **"Riding both ways · can drive back (1 seat)" wraps** — dropped the
  `numberOfLines={1}` truncation on the participation lines.
- **New "Your plan" subtitle** above that row, so it reads as its own section
  like "Getting there".
- **"You asked to join … waiting for the driver" is no longer a box** — a
  quiet slate inline note under the leg (`RequestCards.myReqCard` stripped of
  bg/border); "See details ▾" still expands the route preview.
- **Detail subtitles rescaled**: new `theme.SUBHEAD_SM` (15pt slate `#475569`
  700) for INSIDE detail screens — "Getting there" / "Heading home" /
  "Your plan" / "N families" now read subordinate to the 20pt screen title.
  The big black 17pt `SUBHEAD` stays for top-level screens (home tabs).
- WATCH ON EMULATOR: the two-line participation row pushing Edit/Leave
  vertically centered; the pending note's See-details expansion still reading
  as tappable without a box.

## 2026-07-18 batch 13 (pending-join is one-or-the-other; Your-plan row split)

Quick follow-up. tsc clean · 111 pytest (no backend changes).

- **Trip card XOR pending note**: the "You asked to join … waiting for the
  driver" ask now renders ONLY while you're NOT placed in a car on that leg
  (`ProposedLegView` gates `pendingJoinCard` on `!meInLeg`). Once a car
  carries you, the map card alone shows — a leftover approval note next to a
  ride you're already on was stale noise (the user's "why is there a map AND
  a you-asked-to-join?"). When it does show, it's back to being a proper
  white card (it's the leg's ONE card in that state).
- **"Your plan" row split into two lines**: bold "Riding both ways" (16/800),
  then one quiet gray line "7:15 AM → 4:30 PM · can drive back (1 seat) ·
  dropped at …" — `participantLine` was split into `participantLegsLine` +
  `participantDriveLine` (the roster still uses the combined line). The
  "Your plan" subtitle (batch 12) sits above it.
- WATCH ON EMULATOR: request to join a leg you're NOT on → white pending card
  under that leg; get approved → card disappears, trip card appears.

## 2026-07-19 batch 14 (Life360 settings, per-leg Your-plan, Families heading, request cards)

tsc clean · 111 pytest (no backend changes).

- **Settings completely reorganized Life360-style** (`ProfileScreen`): the
  wall of stacked labeled text boxes became **grouped white section cards**
  of hairline-separated **label-left / input-right rows** on a light-gray
  screen — Profile tab: *Personal information* (first/last/age), *Contact*
  (phone/email), *Home* (address tap-to-edit row + in-card search,
  neighborhood), *About you* (bio), *Account* (Log out · Delete, as list
  rows); Driver tab: *License* + *Car* (make/model/color/plate rows);
  Preferences: *Invites* card. New `FieldRow` component; invalid fields turn
  their LABEL red (was a red input outline). Role summary is a white card;
  top inset standardized to 44. BUGFIX found while in there: `saveText` was
  **white on the soft-blue pill** — the near-invisible "Save profile" in
  every screenshot; now deep blue.
- **"Your plan" reads per leg**: bold "Riding both ways", then one quiet line
  per direction — "There · leave after 7:15 AM · can drive (1 seat)" /
  "Back · home by 4:30 PM · dropped at …".
- **"Families" heading** added above the avatar-stack row (the count moved
  into a quiet gray inline label).
- **Home request cards** (Bob wants to join / drive-switch) → white +
  hairline with near-black titles, matching every other main-page card; the
  soft Accept/Reject pills stay.
- WATCH ON EMULATOR: right-aligned inputs in the settings rows (long emails
  wrap the row?); the Home card's search flow inside the card; red invalid
  LABELS on a failed save; "Save profile" text finally legible.

## 2026-07-19 batch 15 (week-ahead fix, per-leg seats, drop-off/pick-up, calendar top-sheet)

tsc clean · 111 pytest (ran on a Sunday — the new weekend branch is exercised).

- **BUGFIX — the weekly prompt opened LAST week on Sundays**: `/weekly-prompt`'s
  default week was the current ISO week (Mon–Sun), so Sunday showed the
  already-finished week. On Sat/Sun the default is now the week AHEAD
  (`_week_start_of(now + 2 days)`); weekdays unchanged.
- **Terminology: "Drop-off / Pick-up"** replaces the vague "There / Back" —
  the ways picker is now Both ways · Drop-off · Pick-up · Skip, the drive
  questions read "Can you drive the drop-off/pick-up?", and the detail's
  "Your plan" lines lead with "Drop-off ·" / "Pick-up ·".
- **Per-direction seats, grouped with their times** (weekly planner): each
  direction is now its own block — drive question → (if yes) that
  direction's **Open seats** → that direction's time (Earliest you can leave
  / Pick-up time). Backend: new `occurrence_availability.seats_offered_ret`
  column (+ migration, `WeeklyDayIn.seats_offered_ret`, surfaced on
  `AvailabilityOut`) — display/planning-only, exactly like `seats_offered`.
- **Event calendar redesigned as a top drop-down sheet**: white card with
  rounded BOTTOM corners over a dim scrim (the tab bar stays visible,
  dimmed; tapping the dim area closes). New header (emoji circle + event
  name + "Who's in, day by day"), friendlier hint, and the color legend is
  now **labeled chips** ("Can drive", "Not sure", "Can't drive",
  "Skipping") instead of a bare dot code. Modal uses fade (transparent
  slide animates from the bottom, fighting the top-sheet read).
- **MonthGrid lives on a rounded white card** (calendar-app inspo) — shared
  by the main Calendar tab and the event calendar.
- **Home**: the up-next itinerary moved ABOVE "Plan for the week ahead"
  (today's ride first, planning second — answered the user's question with
  yes); its title is now clean "School · tomorrow" with the role pill
  carrying direction ("You're driving home"); event rows say **"Getting
  there by 8:00 AM"**; the main map defaults one zoom notch tighter
  (`zoomAdjust={1}`).
- WATCH ON EMULATOR: Sunday's planner opening on Week of Jul 20; the
  4-option Both ways/Drop-off/Pick-up/Skip segmented width; the calendar
  top-sheet with the dimmed tab bar underneath; per-direction Open seats
  appearing only on a "Yes".

## 2026-07-19 batch 16 (day-sheet redesign, calendar polish, pending week, role art)

tsc clean · 111 pytest (backend untouched this round).

- **Shared controls extracted** (`src/controls.tsx`): the planner's `Segmented`
  + `StepRow` now live in one file, used by BOTH the weekly planner and the
  rebuilt day sheet.
- **The double-tap day sheet rebuilt in the planner idiom**: Going/Skip
  segmented → Both ways/Drop-off/Pick-up segmented → Riders stepper → per
  direction ("Can you drive the drop-off/pick-up?") a Yes/No/Not-sure
  segmented + (on Yes) an Open-seats stepper. Every change **saves as it's
  made** — all the little per-row "Save" buttons are gone, as are the boxy
  chip buttons and number inputs. Title bumped to 19pt.
  (`dayRideCount`/`daySeatsOffered*` state became numbers; return seats seed
  from the new `seats_offered_ret`.)
- **Event calendar copy/pardon**: subtitle "Who's in, day by day" →
  **"Availability"** (the old one read as cringe); the tap/double-tap hint got
  real breathing room above the grid (`calTopHint`, not italic-smushed).
- **Day cells are soft CIRCLES** (34px) — the selected day never renders as a
  rigid square (MonthGrid).
- **Main calendar shows only the upcoming week as real**: days ≥ today+7 get
  NO dots, and tapping one shows "Pending — plans this far out firm up the
  week before…" instead of a stale plan (schedules change; showing solver
  output weeks ahead was dishonest).
- **"Your plan" now carries the set pick-up time**: "Pick-up at 3:00 PM ·
  home by 4:30 PM · …" (my per-family `ret_leave_at`, falling back to the
  event default).
- **Role art on ride surfaces**: a car illustration next to "You're driving",
  a two-riders illustration next to "You're riding …" — on the detail trip
  cards (right of the title) and the home Up-next card (right of the role
  pill). Assets: `mobile/assets/role-driving.png` / `role-riding.png` —
  currently PROGRAMMATICALLY-GENERATED placeholders (flat orange car / two
  person silhouettes); the user should overwrite these two files with their
  exact chosen images (same filenames) — no code change needed.
- WATCH ON EMULATOR: the rebuilt day sheet (auto-save per tap — watch for
  API chattiness), circles on selected days, the pending note beyond next
  week, and the role art sizing (64×48 detail / 58×42 home).

## 2026-07-19 batch 17 (art reverted, calendar edge + day markers)

tsc clean · 111 pytest (backend untouched).

- **Role art REVERTED per feedback**: the driving/riding images beside the
  trip-card titles and the up-next pill are gone (placeholder PNGs deleted,
  emoji restored in the up-next pill). Don't re-add illustration assets
  without the user supplying finals first.
- **Calendar sheet no longer "cut off"**: fixed `height: '90%'` (was
  maxHeight 86%) so the bottom edge lands at the same clean spot every open,
  + inner scroll paddingBottom 40 so rows don't slice right on the curve.
- **Today vs selected day clearly DIFFERENT** (MonthGrid): today = soft
  tinted `#eaf2fe` circle with a deep-blue number; selected = solid azure
  circle with a white number — both explicitly `borderRadius: 17` circles
  (never squares; the selected style also carries its own radius so nothing
  can flatten it).
- NOTE: the user's screenshots were from the pre-batch-16 build (still
  square selected day) — circles + chips land together on next rebuild.
- WATCH ON EMULATOR: the calendar sheet bottom edge; today (tinted) vs
  selected (solid) reading apart at a glance.

## 2026-07-19 batch 18 (drop-off/pick-up sweep, day-sheet times, editor shell, map labels, cleanup)

Pre-algorithm-testing round. Gates re-run below.

- **Terminology finished app-wide**: every user-visible "getting there /
  heading home" is now **drop-off / pick-up** — leg section titles, join
  modal ("Join the drop-off"), pending note, home + detail request cards,
  drive-switch cards, event rows ("Drop-off by 8:00 AM"), and the
  "Drop-off address on the way home" field label.
- **The day sheet can now change TIMES**: "Earliest you can leave" (when on
  the drop-off) and "Pick-up time" (when on the pick-up) — per-DATE solver
  overrides, persisted on **Done** (typing a time per-keystroke would spam
  the API; the tap controls still save instantly). Backend: POST
  /availability accepts `ret_leave_at` / `out_earliest_leave` /
  `seats_offered_ret` (validated against arrive-by) — AND the day sheet now
  sends the full extras (`dayExtras()`) on EVERY save, fixing a real bug
  where any day-sheet save NULLed a weekly-set per-date time (the upsert
  restates the whole row).
- **"Your plan → Edit" aligned with the day sheet**: EditParticipationModal
  is now the same bottom-sheet shell (dim scrim, rounded top, same title
  row). NOTE: its inner fields are still ParticipantFields (shared with the
  join form) — converting those to the segmented/stepper controls is the
  natural next step but touches the join flow too; deferred deliberately.
- **Map label placement smarter** (`placeTooltips`): candidates are now 4
  sides × 2 distances (a crowded corner often has a clean spot one step
  out), the bottom attribution strip + edges count as covered space, and
  pin overlap weighs heavier — fixes the scattered/overlapping boxes and
  the "Home · 3:05 PM" clipped behind the attribution.
- **Main-map person pins ~20% bigger** (`pinScale` param, main map 1.2).
- **Cleanup**: dead `CARPOOL_COLORS`/`carpoolColor` removed from theme;
  scripted unused-StyleSheet-entry sweep across App + src (see below).
- WATCH ON EMULATOR: day-sheet time edits landing after Done (and showing in
  Your plan); labels on the pick-up map no longer colliding; bigger pins.

## Open items / next steps

1. **Visual verification is by hand** (user tests on an emulator; no session
   preview). Expect follow-up feedback; highest-risk this batch: the tap-to-
   select leg boxes (a Pressable now wraps each CarCard incl. the map WebView —
   watch that map pan still works), and the calendar single/double-tap split.
2. "Not now" on a broadcast invitation card is only in-memory this session
   (it reappears on next poll). The plan called for an AsyncStorage
   dismissed-set; trivial to add if the user complains.
3. Auto-solve runs synchronously on every participant write — fine at demo
   scale, flagged in `_auto_solve`'s docstring if it ever needs batching.
4. Live GPS tracking / push notifications: still deliberately absent (the
   "Completed" state is a 30-min-after-time heuristic stand-in).
5. Approval flows (join + drive) validate against state at REQUEST time, not
   re-checked at approve time — an edge case if the plan shifts in between.
6. Return boarding-window width is now the per-event `cluster_wait_min`
   (default 20; `RET_PICKUP_TOLERANCE_MIN = 15` in planning.py is only the
   pre-migration fallback) — if chained return dropoffs ever come back
   infeasible, or clustering feels too eager/too strict, this knob is why.

## Manual test recipe (two accounts)

1. Account A: + Add event → fill describe page (arrive-by via TimeField),
   two-way on, participation with "I can drive there", Share step → skip →
   create. Copy code from the detail sheet.
2. Account B: 🔑 header key → enter code → own participation ("I can drive
   back", different home) → join.
3. Both open the event detail: assignment should ALREADY be there (no
   button) — A drives "Getting there", B drives "Heading home" (per-leg
   flags). Accept seats on both accounts; volunteer toggles flip drivers.
4. Recurring event: tap a highlighted day on the detail calendar → skip it /
   answer can-drive; check the day-before banner by answering "not sure"
   for tomorrow's date.
5. Groups: create via FAB, second account joins by code, post an event to
   the group at the Share step → the OTHER member sees a "From your groups"
   card on Events and joins from it. Group chat via the 💬 button in group
   detail.
