# Handoff — read this first (updated 2026-07-05)

This is a session artifact so a new session doesn't re-derive context. Only
the user should delete it. **Note: `README.md`'s Status section is now badly
stale** (it describes the old rider/driver request system, which no longer
exists) — trust this file + `git log` over the README until someone rewrites it.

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
- `App.tsx` (~1200 lines) — events tab (invitation cards + event cards + map
  of the selected event's assignment), drafts, day-before banner, chat inbox.
- `src/GroupEventForm.tsx` — create (describe → Share → review) / join-by-code
  / 'invite' (friend invite accept) / 'broadcast' (group-posted join) modes;
  exports `ParticipantFields`, `GroupEventDraft`.
- `src/GroupEventDetail.tsx` — summary, invite code (working Copy), your
  participation, occurrence calendar (tap a day → skip / can-drive actions
  with There/Back/Both toggle), participants, assignment + volunteer buttons,
  creator delete.
- `src/TimeField.tsx` — THE time input (parse-as-you-type + AM/PM toggle;
  `timeInputToIso`). `src/MonthGrid.tsx` — shared calendar grid.
  `src/Fab.tsx` — bottom-right ⊕ menu (Groups/Friends create+join).
  `src/theme.ts` — `UI` tokens, `avatarColor`.
- Tabs: Events, Groups, Friends, Calendar.

## Gates (run these before and after any change)

- `cd carpool/backend && python -m pytest -q` → **79 passed**.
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

## Open items / next steps

1. **Nothing since the first screenshots has been visually verified.** The
   user tests by hand; expect a feedback batch. Highest-risk areas: the new
   create-flow pages, the occurrence calendar action sheet, broadcast
   invitation cards, TimeField edge cases on device keyboards.
2. **README.md rewrite** — its Status/Roadmap describe the deleted system.
3. "Not now" on a broadcast invitation card is only in-memory this session
   (it reappears on next poll). The plan called for an AsyncStorage
   dismissed-set; trivial to add if the user complains.
4. Auto-solve runs synchronously on every participant write — fine at demo
   scale, flagged in `_auto_solve`'s docstring if it ever needs batching.
5. Ratings / live tracking / push notifications: still deliberately absent.
6. `RET_PICKUP_TOLERANCE_MIN = 15` (main.py) — if chained return dropoffs
   ever come back infeasible, this knob is why.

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
