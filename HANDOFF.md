# Handoff — read this first, then go straight to the next steps

This is a session artifact, not project documentation — `README.md` is the
source of truth for what's built (its "Status" section is a full changelog;
"Roadmap" is what's deliberately deferred). This file exists so a new
session doesn't have to re-derive context. Only the user should delete it.

## Orientation (30 seconds)

- `carpool/backend/app/main.py` — FastAPI, all matching/request/chat logic.
- `carpool/backend/app/db.py` — SQLite persistence.
- `carpool/mobile/App.tsx` — the whole app UI (~3900 lines, one file).
- `carpool/mobile/src/CarpoolMap.tsx` — Leaflet/WebView map (route lines, markers).
- `carpool/mobile/src/AddTripForm.tsx` — new/edit event form.
- `carpool/mobile/src/CalendarTab.tsx` — the Calendar bottom tab.
- `carpool/mobile/src/ProfileScreen.tsx` — Settings (Profile/Driver/Preferences tabs).
- Run backend tests: `cd carpool/backend && python -m pytest -q` (**74 passing**
  as of this session — keep it that way).
- Typecheck mobile: `cd carpool/mobile && npx tsc --noEmit` (must stay clean).

## What happened this session (very high level)

A large batch of bug reports + feature requests, worked through via an
explicit task list (see README's Status section for the full changelog —
this is just the headline list):

1. Login keyboard-dismiss fix, driver-signup flow fix, green route map on
   Confirm/Review, Calendar tab (new bottom nav), map redesign (Life360-
   style pins, tooltip collision avoidance, real-photo avatars).
2. A real correctness bug: **accepting two overlapping ride requests could
   silently orphan a rider** — the accept endpoint never re-validated
   feasibility. Fixed with a new `_fits_with_current` helper (tries
   inserting the new rider into the EXISTING accepted order rather than
   re-optimizing everyone, which could reshuffle who's actually seated).
2b. **"Mark ride as done"** — a real `completed_early` column, always a
   per-owner LOCAL action (critical: never cascades to the other party,
   even in a multi-rider car). Paired with a **cross-party "ride done?"
   confirmation notice** (`GET /requests/done-confirmations`) — when one
   side marks done, the other gets a prompt to do the same, entirely
   independently per linked ride (a driver with 5 riders gets 5 separate
   prompts; confirming one never touches the others). Verified with a test
   that specifically exercises this isolation guarantee
   (`test_done_confirmation_is_per_ride_never_a_group_cascade`).
3. Two bugs where a "done" ride kept acting alive: still blocked new events
   via the overlap check, and still showed up as a live candidate to
   riders. Both fixed by excluding `completed_early` events from the
   relevant checks/queries.
4. A driver-side "Cancel this ride" (previously only riders had one) —
   cancels every currently accepted rider at once.
5. A "seats full" UX fix: a pending request that no longer fits (car full,
   schedule conflict) now shows "⚠ No longer fits" instead of a clickable
   Accept button that would 409 — using the SAME feasibility signal the
   accept-time fix (#2) already computes server-side
   (`RequestOut.preview_carpool === null`).
6. Assorted polish: History's delete dialog said "cancel the ride" (wrong
   for a past event, now says "Delete this event?"); Calendar rows now say
   "✓ Done" instead of "Confirmed" once marked done; the "ride done?" notice
   card was restyled (was solid green with a mismatched brownish text
   color — now neutral white/gray, green reserved for the affirmative
   button only).

All of the above is implemented, tested, and already in `README.md`'s
Status section with full detail — **read that, not just this file**, if you
need the "why" behind any specific change.

## Verify before starting new work

- `cd carpool/backend && python -m pytest -q` → should show **74 passed**.
- `cd carpool/mobile && npx tsc --noEmit` → should be silent (no errors).

If either is red, something regressed between sessions — fix that first,
don't build on top of a broken baseline.

## Open items — not done yet, in rough priority order

1. **None of this has been visually verified on a real device/emulator.**
   Every fix this session was reasoned through by reading code + backend
   tests + TypeScript compiling clean — there is real risk that a screen
   looks wrong in ways type-checking can't catch (spacing, overflow, a
   style prop that doesn't do what its name implies). **Before trusting any
   of the map/Calendar/notice-card work, actually run the app and look at
   it.** This is the single highest-value next step.
2. **Friends system** (README Roadmap #1) — friend requests, a friends
   list, sharing a specific event to chosen friends instead of/alongside
   open candidate matching. Real data model (friend requests/edges) + UI
   (list, request inbox, "share to friend" picker). Needs its own scoping
   pass; deliberately not started.
3. **Username/password change** — explicitly deferred by the user earlier
   this session; noted as likely needing text/email verification, so
   scope that out before starting (what verification provider? is SMS/email
   even wired up anywhere yet? — currently it is not).
4. **Neighborhood tab** and **live-GPS-tracking real-device verification** —
   both already in README's Backlog, still not done, still low priority
   per the user's own prior calls.
5. Small thing noticed but not chased down: the account-deletion flow, the
   invite-redeem flow, and the new done-confirmation flow all now touch
   `requests` rows in slightly different ways (soft-delete, cascade-cancel,
   flag-only) — if a future bug report is "a stale/ghost request/notice
   shows up after X," start by checking whether X's cleanup path forgot to
   handle one of: pending asks, accepted rides, chat-message-bearing rows,
   or the new done-confirmation flags. There's no single "delete this
   request everywhere" helper; each caller does its own thing.

## Known limitations (carried over, still true)

- No token expiry / real session security (token = user id). Fine for a
  class project; harden before any real deployment.
- No login rate-limiting / brute-force protection.
- The public OSRM demo server is best-effort; falls back to straight-line
  segments on failure.
- Matching ignores repeat days in one specific sense — see README's "Known
  limitations" section for the exact caveat.
- Repo is still not under git (by choice, per the user). `backend/carpool.db`
  is the live database.

## Quick manual test recipe (from prior sessions, still accurate)

- Accept/decline needs TWO real accounts (seed pool families can't log in).
  Demo on two logins: account A posts a *driver* event to Mission Dolores
  Park; account B posts a *rider* event to the same park → B sees "⏳
  waiting", A sees an incoming request → A taps Accept → within ~8s B flips
  to matched.
- To test this session's multi-rider "ride done?" isolation feature: get a
  driver with 2+ accepted riders (repeat the above twice against one
  driver), mark the driver's event done, confirm EACH rider independently
  gets their own "ride done?" prompt, and that one rider confirming doesn't
  clear the other rider's prompt or touch the driver's/other rider's event.
- Pattern that works: change code → `python -m pytest` (backend) and
  `npx tsc --noEmit` (mobile) → reload the app (`r` in Metro; `-c` if native
  deps changed).
