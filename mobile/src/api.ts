/**
 * Thin client for the carpool backend.
 *
 * IMPORTANT (Android emulator gotcha): the emulator is a virtual device, so its
 * "localhost" is the EMULATOR itself, not your PC. To reach a server running on
 * your computer you must use the special alias 10.0.2.2. iOS simulators and the
 * web target, by contrast, can use localhost directly. `BASE_URL` picks the
 * right host per platform.
 *
 * The backend must be running for these calls to work:
 *     cd carpool/backend && uvicorn app.main:app --reload
 */

import { Platform } from 'react-native';

import {
  Carpool,
  ChatSummary,
  ChatThread,
  EventInvite,
  Friend,
  Group,
  GroupEvent,
  Location,
  Message,
  ParticipantIn,
  ProposedLeg,
  ProposeResult,
  Profile,
  SoloRoute,
  Trip,
  WeeklyDayIn,
  WeeklyPromptResponse,
} from './types';

export const BASE_URL = Platform.select({
  android: 'http://10.0.2.2:8000',
  default: 'http://localhost:8000', // ios simulator, web
});

export interface GeocodeResult {
  label: string;
  lat: number;
  lng: number;
}

/** Look up an address string -> candidate coordinates (via the backend). */
export async function geocode(q: string): Promise<GeocodeResult[]> {
  const res = await fetch(`${BASE_URL}/geocode?q=${encodeURIComponent(q)}`);
  if (!res.ok) return [];
  const body = (await res.json()) as { results: GeocodeResult[] };
  return body.results;
}

// --- accounts --------------------------------------------------------------
export interface AuthResponse {
  token: string; // user id, used as the owner for events
  username: string;
}

async function postAuth(path: string, username: string, password: string): Promise<AuthResponse> {
  const res = await fetch(`${BASE_URL}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  if (!res.ok) {
    // FastAPI puts the message in {detail}; fall back to the raw text.
    let msg = `Request failed (${res.status})`;
    try {
      msg = (await res.json()).detail ?? msg;
    } catch {
      /* ignore */
    }
    throw new Error(msg);
  }
  return (await res.json()) as AuthResponse;
}

export const signup = (u: string, p: string) => postAuth('/signup', u, p);
export const login = (u: string, p: string) => postAuth('/login', u, p);

/** Permanently delete an account and every one of its events. Destructive —
 * the caller is expected to confirm with the user first. */
export async function deleteAccount(owner: string): Promise<void> {
  const res = await fetch(`${BASE_URL}/account?owner=${encodeURIComponent(owner)}`, {
    method: 'DELETE',
  });
  if (!res.ok) throw new Error(`Deleting account failed (${res.status})`);
}

// --- profile ---------------------------------------------------------------
/** Read my account profile (contact details + saved home). */
export async function getProfile(owner: string): Promise<Profile> {
  const res = await fetch(`${BASE_URL}/profile?owner=${encodeURIComponent(owner)}`);
  if (!res.ok) throw new Error(`Loading profile failed (${res.status})`);
  return (await res.json()) as Profile;
}

/** Update my profile (only provided fields change). */
export async function updateProfile(
  owner: string,
  fields: Partial<Omit<Profile, 'username'>>,
): Promise<Profile> {
  const res = await fetch(`${BASE_URL}/profile`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ owner, ...fields }),
  });
  if (!res.ok) {
    const detail = await res.text();
    throw new Error(`Saving profile failed (${res.status}): ${detail}`);
  }
  return (await res.json()) as Profile;
}

// --- friends -----------------------------------------------------------------
/** Mint a fresh, single-use invite code to share with a friend. */
export async function inviteFriend(owner: string): Promise<string> {
  const res = await fetch(`${BASE_URL}/friends/invite?owner=${encodeURIComponent(owner)}`, { method: 'POST' });
  if (!res.ok) throw new Error(`Creating invite failed (${res.status})`);
  return ((await res.json()) as { code: string }).code;
}

/** Redeem someone else's friend invite code, becoming friends with them. */
export async function redeemFriend(owner: string, code: string): Promise<Friend> {
  const res = await fetch(`${BASE_URL}/friends/redeem`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ owner, code }),
  });
  if (!res.ok) {
    const detail = await res.text();
    throw new Error(`That code didn't work (${res.status}): ${detail}`);
  }
  return (await res.json()) as Friend;
}

export async function listFriends(owner: string): Promise<Friend[]> {
  const res = await fetch(`${BASE_URL}/friends?owner=${encodeURIComponent(owner)}`);
  if (!res.ok) throw new Error(`Loading friends failed (${res.status})`);
  return ((await res.json()) as { friends: Friend[] }).friends;
}

export async function removeFriend(owner: string, friendOwner: string): Promise<void> {
  const res = await fetch(
    `${BASE_URL}/friends/${encodeURIComponent(friendOwner)}?owner=${encodeURIComponent(owner)}`,
    { method: 'DELETE' },
  );
  if (!res.ok) throw new Error(`Removing friend failed (${res.status})`);
}

// --- groups ------------------------------------------------------------------
export async function createGroup(owner: string, name: string): Promise<Group> {
  const res = await fetch(`${BASE_URL}/groups`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ owner, name }),
  });
  if (!res.ok) {
    const detail = await res.text();
    throw new Error(`Creating the group failed (${res.status}): ${detail}`);
  }
  return (await res.json()) as Group;
}

export async function listGroups(owner: string): Promise<Group[]> {
  const res = await fetch(`${BASE_URL}/groups?owner=${encodeURIComponent(owner)}`);
  if (!res.ok) throw new Error(`Loading groups failed (${res.status})`);
  return ((await res.json()) as { groups: Group[] }).groups;
}

/** Join a group via its invite code — reusable, unlike a friend/event code. */
export async function redeemGroup(owner: string, code: string): Promise<Group> {
  const res = await fetch(`${BASE_URL}/groups/redeem`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ owner, code }),
  });
  if (!res.ok) {
    const detail = await res.text();
    throw new Error(`That code didn't work (${res.status}): ${detail}`);
  }
  return (await res.json()) as Group;
}

/** Leave a group yourself, or (if you're the group's owner) remove someone
 * else from it. */
export async function removeGroupMember(owner: string, groupId: string, memberOwner: string): Promise<void> {
  const res = await fetch(
    `${BASE_URL}/groups/${encodeURIComponent(groupId)}/members/${encodeURIComponent(memberOwner)}?owner=${encodeURIComponent(owner)}`,
    { method: 'DELETE' },
  );
  if (!res.ok) throw new Error(`That didn't work (${res.status})`);
}

/** Delete a whole group — owner only. Events posted to it survive (detached). */
export async function deleteGroup(owner: string, groupId: string): Promise<void> {
  const res = await fetch(
    `${BASE_URL}/groups/${encodeURIComponent(groupId)}?owner=${encodeURIComponent(owner)}`,
    { method: 'DELETE' },
  );
  if (!res.ok) throw new Error(`Couldn't delete the group (${res.status})`);
}

// --- group events --------------------------------------------------------
export interface CreateGroupEventInput {
  owner: string;
  group_id?: string | null;
  title?: string | null;
  emoji?: string | null;
  destination: Location;
  days: number[];
  two_way: boolean;
  out_arrive_by: string;          // the single shared "be there by" time (ISO)
  ret_leave_at?: string | null;   // when the event lets out (two_way only)
  participant: ParticipantIn;
}

async function postJson<T>(path: string, body: unknown): Promise<T> {
  const res = await fetch(`${BASE_URL}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const detail = await res.text();
    throw new Error(`That didn't work (${res.status}): ${detail}`);
  }
  return (await res.json()) as T;
}

export const createGroupEvent = (body: CreateGroupEventInput) =>
  postJson<GroupEvent>('/group-events', body);

export interface UpdateGroupEventInput {
  owner: string;
  title?: string | null;
  emoji?: string | null;
  destination: Location;
  days: number[];
  two_way: boolean;
  out_arrive_by: string;
  ret_leave_at?: string | null;
}

/** Edit an event's own plan (place/days/times/two-way) — creator only. Keeps
 * the same id + invite code and every participant's participation; the server
 * re-solves afterward since a changed time/place can change who fits. */
export async function updateGroupEvent(groupEventId: string, body: UpdateGroupEventInput): Promise<GroupEvent> {
  const res = await fetch(`${BASE_URL}/group-events/${encodeURIComponent(groupEventId)}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const detail = await res.text();
    throw new Error(`Saving the event failed (${res.status}): ${detail}`);
  }
  return (await res.json()) as GroupEvent;
}

/** Remove an event entirely — creator only; everything hanging off it goes. */
export async function deleteGroupEvent(owner: string, groupEventId: string): Promise<void> {
  const res = await fetch(
    `${BASE_URL}/group-events/${encodeURIComponent(groupEventId)}?owner=${encodeURIComponent(owner)}`,
    { method: 'DELETE' },
  );
  if (!res.ok) {
    const detail = await res.text();
    throw new Error(`Deleting the event failed (${res.status}): ${detail}`);
  }
}

/** Raise (or lower) your hand to drive one leg — the assignment re-runs
 * immediately and honors the volunteer outright when their schedule works. */
export const volunteerToDrive = (
  owner: string, groupEventId: string, leg: 'outbound' | 'return', volunteering: boolean,
) =>
  postJson<GroupEvent>(`/group-events/${encodeURIComponent(groupEventId)}/volunteer`, {
    owner, leg, volunteering,
  });

export async function listGroupEvents(owner: string): Promise<GroupEvent[]> {
  const res = await fetch(`${BASE_URL}/group-events?owner=${encodeURIComponent(owner)}`);
  if (!res.ok) throw new Error(`Loading group events failed (${res.status})`);
  return ((await res.json()) as { group_events: GroupEvent[] }).group_events;
}

export async function getGroupEvent(owner: string, groupEventId: string): Promise<GroupEvent> {
  const res = await fetch(
    `${BASE_URL}/group-events/${encodeURIComponent(groupEventId)}?owner=${encodeURIComponent(owner)}`,
  );
  if (!res.ok) throw new Error(`Loading that event failed (${res.status})`);
  return (await res.json()) as GroupEvent;
}

export const redeemGroupEvent = (owner: string, code: string, participant: ParticipantIn) =>
  postJson<GroupEvent>('/group-events/redeem', { owner, code, participant });

export const joinGroupEvent = (owner: string, groupEventId: string, participant: ParticipantIn) =>
  postJson<GroupEvent>(`/group-events/${encodeURIComponent(groupEventId)}/join`, { owner, participant });

export async function updateParticipation(
  owner: string, groupEventId: string, participant: ParticipantIn,
): Promise<GroupEvent> {
  const res = await fetch(`${BASE_URL}/group-events/${encodeURIComponent(groupEventId)}/participation`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ owner, participant }),
  });
  if (!res.ok) {
    const detail = await res.text();
    throw new Error(`Saving your changes failed (${res.status}): ${detail}`);
  }
  return (await res.json()) as GroupEvent;
}

export const leaveGroupEvent = (owner: string, groupEventId: string) =>
  postJson<{ left: boolean }>(`/group-events/${encodeURIComponent(groupEventId)}/leave`, { owner });

export interface JoinPreviewInput {
  owner: string;
  leg: 'outbound' | 'return';
  out_earliest_leave?: string | null;
  ret_home_by?: string | null;
  ret_leave_at?: string | null; // return only: MY OWN pickup time (null = event default)
  seats: number;       // capacity you'd offer others if you drive this leg
  party_size: number;  // how many of you need the ride
  can_drive: boolean;
}

/** The route/itinerary you'd get IF you joined this leg with these inputs —
 * solved fresh WITH you, never persisted. `null` when nobody could carry you.
 * Powers the "route if accepted" preview on the request-to-join screen. */
export const joinPreview = (groupEventId: string, body: JoinPreviewInput) =>
  postJson<Carpool | null>(`/group-events/${encodeURIComponent(groupEventId)}/join-preview`, body);

/** The route to draw for ME on one leg, from my own point of view — a return
 * rider's view stops at their own drop-off, with REAL road geometry and no
 * duplicate markers. `null` if I'm not in a car on this leg. */
export async function myLegRoute(
  groupEventId: string, owner: string, leg: 'outbound' | 'return', occDate?: string | null,
): Promise<Carpool | null> {
  const qs = occDate ? `&occ_date=${encodeURIComponent(occDate)}` : '';
  // Polled alongside the plan — same no-cache treatment, or a driver switch
  // would leave a stale route drawn on the main map.
  const res = await fetch(
    `${BASE_URL}/group-events/${encodeURIComponent(groupEventId)}/my-route`
    + `?owner=${encodeURIComponent(owner)}&leg=${encodeURIComponent(leg)}${qs}&_=${Date.now()}`,
    { cache: 'no-store' },
  );
  if (!res.ok) throw new Error(`Loading your route failed (${res.status})`);
  return (await res.json()) as Carpool | null;
}

/** Ask to join a leg. Returns {status:'pending'} when an existing driver must
 * approve first (you stay out of the route until they do), or {status:'approved'}
 * when it committed immediately (nobody's car was affected). */
export const requestJoin = (groupEventId: string, body: JoinPreviewInput) =>
  postJson<{ status: 'pending' | 'approved' }>(`/group-events/${encodeURIComponent(groupEventId)}/join-request`, body);

/** The affected driver (or creator) approves/rejects a pending join request. */
export const respondJoinRequest = (groupEventId: string, requestId: string, owner: string, decision: 'approve' | 'reject') =>
  postJson<GroupEvent>(`/group-events/${encodeURIComponent(groupEventId)}/join-request/${encodeURIComponent(requestId)}/respond`, { owner, decision });

/** Ask to take over DRIVING a leg from its current driver (who must accept).
 * `from_now_on` = also become the persistent default driver; `occDate` scopes a
 * one-time switch to a single occurrence. */
export const requestToDrive = (
  groupEventId: string, owner: string, leg: 'outbound' | 'return', fromNowOn: boolean, occDate?: string | null,
) =>
  postJson<{ status: 'pending' }>(`/group-events/${encodeURIComponent(groupEventId)}/drive-request`, {
    owner, leg, from_now_on: fromNowOn, occ_date: occDate ?? null,
  });

/** The current driver (or creator) accepts/rejects a drive-over request. */
export const respondDriveRequest = (groupEventId: string, requestId: string, owner: string, decision: 'approve' | 'reject') =>
  postJson<GroupEvent>(`/group-events/${encodeURIComponent(groupEventId)}/drive-request/${encodeURIComponent(requestId)}/respond`, { owner, decision });

/** The REQUESTER withdraws their own pending drive-switch request. */
export async function cancelDriveRequest(groupEventId: string, requestId: string, owner: string): Promise<GroupEvent> {
  const res = await fetch(
    `${BASE_URL}/group-events/${encodeURIComponent(groupEventId)}/drive-request/${encodeURIComponent(requestId)}?owner=${encodeURIComponent(owner)}`,
    { method: 'DELETE' },
  );
  if (!res.ok) throw new Error(`Couldn't cancel the request (${res.status})`);
  return (await res.json()) as GroupEvent;
}

/** The route/itinerary that would result if a drive request's requester drove —
 * shown to the approver before they accept. */
export async function drivePreview(groupEventId: string, requestId: string): Promise<Carpool | null> {
  const res = await fetch(
    `${BASE_URL}/group-events/${encodeURIComponent(groupEventId)}/drive-preview?request_id=${encodeURIComponent(requestId)}`,
  );
  if (!res.ok) throw new Error(`Loading the switch preview failed (${res.status})`);
  return (await res.json()) as Carpool | null;
}

/** The route/itinerary that WOULD result if I drove this leg — a preview before
 * I even send the switch request ("want to see what that looks like?"). */
export async function wouldDrivePreview(groupEventId: string, owner: string, leg: 'outbound' | 'return'): Promise<Carpool | null> {
  const res = await fetch(
    `${BASE_URL}/group-events/${encodeURIComponent(groupEventId)}/would-drive?owner=${encodeURIComponent(owner)}&leg=${encodeURIComponent(leg)}`,
  );
  if (!res.ok) throw new Error(`Loading the preview failed (${res.status})`);
  return (await res.json()) as Carpool | null;
}

/** Run the solver fresh for both legs of a group event and persist the
 * result as a new generation each participant can accept/decline. */
export const proposeGroupEvent = (owner: string, groupEventId: string, occDate?: string | null) =>
  postJson<ProposeResult>(`/group-events/${encodeURIComponent(groupEventId)}/propose`, { owner, occ_date: occDate ?? null });

/** View the current proposal without triggering a fresh solve. `occDate`
 * views that specific date's override (falls back to the series default if
 * nobody's touched that date) instead of the series-wide default proposal —
 * lets the event screen show "who's driving" for whichever day is selected. */
export async function getGroupEventAssignments(
  owner: string, groupEventId: string, occDate?: string | null,
): Promise<ProposeResult> {
  const qs = occDate ? `&occ_date=${encodeURIComponent(occDate)}` : '';
  // `cache: no-store` + a timestamp cache-buster: this is polled on an open
  // sheet, and a cached response (identical URL every tick) would freeze the
  // plan — showing e.g. a driver who already handed off the wheel.
  const res = await fetch(
    `${BASE_URL}/group-events/${encodeURIComponent(groupEventId)}/assignments?owner=${encodeURIComponent(owner)}${qs}&_=${Date.now()}`,
    { cache: 'no-store' },
  );
  if (!res.ok) throw new Error(`Loading the proposal failed (${res.status})`);
  return (await res.json()) as ProposeResult;
}

/** Accept or decline YOUR OWN row in a proposed car. Declining backs you out
 * of the leg entirely (re-solved without you) — unless you're the DRIVER and
 * pass `stillRide: true`, which means "I can't drive but I still need the
 * ride": your can-drive turns off and someone else takes the wheel if anyone
 * can. Returns the re-solved leg (or null on a plain accept). */
export const respondAssignment = (
  owner: string, assignmentId: string, decision: 'accept' | 'decline', stillRide = false,
  opts?: { scope?: 'series' | 'occurrence'; occDate?: string | null },
) =>
  postJson<ProposedLeg | null>(`/assignments/${encodeURIComponent(assignmentId)}/respond`, {
    owner, decision, still_ride: stillRide,
    scope: opts?.scope ?? 'series', occ_date: opts?.occDate ?? null,
  });

/** Drop out of a SINGLE occurrence ("not this Tuesday") without leaving the
 * whole recurring series — `leg` is 'outbound' | 'return' | 'both'. */
export const skipOccurrence = (owner: string, groupEventId: string, occDate: string, leg: string) =>
  postJson<ProposeResult>(`/group-events/${encodeURIComponent(groupEventId)}/skip`, { owner, occ_date: occDate, leg });

/** Un-skip — back in for that date. */
export async function unskipOccurrence(owner: string, groupEventId: string, occDate: string, leg: string): Promise<ProposeResult> {
  const res = await fetch(
    `${BASE_URL}/group-events/${encodeURIComponent(groupEventId)}/skip?owner=${encodeURIComponent(owner)}`
    + `&occ_date=${encodeURIComponent(occDate)}&leg=${encodeURIComponent(leg)}`,
    { method: 'DELETE' },
  );
  if (!res.ok) throw new Error(`That didn't work (${res.status})`);
  return (await res.json()) as ProposeResult;
}

/** Share an event straight to chosen friends — each gets a pending invite. */
export const inviteFriendsToEvent = (owner: string, groupEventId: string, toOwners: string[]) =>
  postJson<{ invited: number }>(`/group-events/${encodeURIComponent(groupEventId)}/invite`, {
    owner, to_owners: toOwners,
  });

/** Event invites waiting on MY decision, each with a full event preview. */
export async function listEventInvites(owner: string): Promise<EventInvite[]> {
  const res = await fetch(`${BASE_URL}/group-events/invites?owner=${encodeURIComponent(owner)}`);
  if (!res.ok) throw new Error(`Loading invites failed (${res.status})`);
  return ((await res.json()) as { invites: EventInvite[] }).invites;
}

/** Decide a pending event invite. Accepting requires your own participation
 * and returns the joined event; declining returns null. */
export const respondEventInvite = (
  owner: string, groupEventId: string, decision: 'accept' | 'decline', participant?: ParticipantIn,
) =>
  postJson<GroupEvent | null>(`/group-events/${encodeURIComponent(groupEventId)}/invite/respond`, {
    owner, decision, participant: participant ?? null,
  });

/** Answer "can you drive there?" or "can you drive back?" for one
 * occurrence — `leg` picks which; the two are independent questions with
 * independent answers, and only `leg`'s plan gets re-solved. `extra`
 * carries the day sheet's separate "I am riding: There/Back/Both + how
 * many" and "how many open seats" answers (display/planning only for now). */
export const setAvailability = (
  owner: string, groupEventId: string, occDate: string, leg: 'outbound' | 'return', state: 'yes' | 'no' | 'unsure',
  extra?: {
    rideLeg?: 'outbound' | 'return' | 'both'; rideCount?: number;
    seatsOffered?: number; seatsOfferedRet?: number;
    // Per-DATE time overrides (solver inputs — same as the weekly prompt's).
    // The row is restated on every save, so callers must pass the CURRENT
    // times on every call or a prior override gets nulled.
    retLeaveAt?: string | null; outEarliestLeave?: string | null;
  },
) =>
  postJson<ProposeResult>(`/group-events/${encodeURIComponent(groupEventId)}/availability`, {
    owner, occ_date: occDate, leg, state,
    ride_leg: extra?.rideLeg ?? null, ride_count: extra?.rideCount ?? null,
    seats_offered: extra?.seatsOffered ?? null, seats_offered_ret: extra?.seatsOfferedRet ?? null,
    ret_leave_at: extra?.retLeaveAt ?? null, out_earliest_leave: extra?.outEarliestLeave ?? null,
  });

/** Back to the static default for that date. */
export async function clearAvailability(owner: string, groupEventId: string, occDate: string): Promise<ProposeResult> {
  const res = await fetch(
    `${BASE_URL}/group-events/${encodeURIComponent(groupEventId)}/availability?owner=${encodeURIComponent(owner)}`
    + `&occ_date=${encodeURIComponent(occDate)}`,
    { method: 'DELETE' },
  );
  if (!res.ok) throw new Error(`That didn't work (${res.status})`);
  return (await res.json()) as ProposeResult;
}

// --- car pins (the manual "I want to hop in this car" choice) ----------------
/** Choose a specific driver's car for a leg (series-wide, or one date when
 * `occDate` is given). The plan re-solves immediately with the choice. */
export const pinCar = (
  owner: string, groupEventId: string, leg: 'outbound' | 'return',
  targetDriverOwner: string, occDate?: string | null,
) =>
  postJson<ProposeResult>(`/group-events/${encodeURIComponent(groupEventId)}/pin`, {
    owner, leg, occ_date: occDate ?? null, target_driver_owner: targetDriverOwner,
  });

/** Back to automatic assignment for that leg/scope (idempotent). */
export async function unpinCar(
  owner: string, groupEventId: string, leg: 'outbound' | 'return', occDate?: string | null,
): Promise<ProposeResult> {
  const qs = occDate ? `&occ_date=${encodeURIComponent(occDate)}` : '';
  const res = await fetch(
    `${BASE_URL}/group-events/${encodeURIComponent(groupEventId)}/pin?owner=${encodeURIComponent(owner)}&leg=${leg}${qs}`,
    { method: 'DELETE' },
  );
  if (!res.ok) throw new Error(`That didn't work (${res.status})`);
  return (await res.json()) as ProposeResult;
}

// --- the weekly prompt ("what's your schedule this week?") --------------------
/** What the weekly prompt should ask this family: joined events running in
 * the given week (default: this week) + whether each is already answered. */
export async function getWeeklyPrompt(owner: string, weekStart?: string): Promise<WeeklyPromptResponse> {
  const qs = weekStart ? `&week_start=${encodeURIComponent(weekStart)}` : '';
  const res = await fetch(`${BASE_URL}/weekly-prompt?owner=${encodeURIComponent(owner)}${qs}`);
  if (!res.ok) throw new Error(`Loading the weekly prompt failed (${res.status})`);
  return (await res.json()) as WeeklyPromptResponse;
}

/** Submit one family's whole week for an event in a single batch — skipped
 * days, drive answers, and each day's pickup time. The touched dates
 * re-solve right away; returns the refreshed event. */
export const submitWeeklySchedule = (
  owner: string, groupEventId: string, days: WeeklyDayIn[], weekStart?: string,
) =>
  postJson<GroupEvent>(`/group-events/${encodeURIComponent(groupEventId)}/weekly-schedule`, {
    owner, week_start: weekStart ?? null, days,
  });

/** Real route + drive time between two raw coordinates — no saved event
 * needed on either end. Used by the new-event form's Confirm/Review screen
 * to show the actual route before the event has been submitted at all. */
export async function getRouteBetween(
  origin: { lat: number; lng: number },
  destination: { lat: number; lng: number },
): Promise<SoloRoute> {
  const res = await fetch(
    `${BASE_URL}/route-between?o_lat=${origin.lat}&o_lng=${origin.lng}` +
      `&d_lat=${destination.lat}&d_lng=${destination.lng}`,
  );
  if (!res.ok) throw new Error(`Loading route failed (${res.status})`);
  return (await res.json()) as SoloRoute;
}

// --- chat (direct person-to-person threads + group rooms) -------------------
function threadPath(thread: ChatThread): string {
  return thread.kind === 'direct'
    ? `/chats/${encodeURIComponent(thread.counterpartOwner)}/messages`
    : `/groups/${encodeURIComponent(thread.groupId)}/messages`;
}

/** Read one conversation (a direct thread or a group room). Opening it also
 * marks it read server-side. */
export async function getChatMessages(owner: string, thread: ChatThread): Promise<Message[]> {
  const res = await fetch(`${BASE_URL}${threadPath(thread)}?owner=${encodeURIComponent(owner)}`);
  if (!res.ok) throw new Error(`Loading messages failed (${res.status})`);
  const body = (await res.json()) as { messages: Message[] };
  return body.messages;
}

/** My chat inbox: all conversations (direct + group rooms) + total unread
 * (for the header badge). */
export async function getChats(
  owner: string,
): Promise<{ chats: ChatSummary[]; total_unread: number }> {
  const res = await fetch(`${BASE_URL}/chats?owner=${encodeURIComponent(owner)}`);
  if (!res.ok) throw new Error(`Loading chats failed (${res.status})`);
  return (await res.json()) as { chats: ChatSummary[]; total_unread: number };
}

/** Post a message to one conversation (direct thread or group room). */
export async function sendChatMessage(
  owner: string,
  thread: ChatThread,
  body: string,
): Promise<Message> {
  const res = await fetch(`${BASE_URL}${threadPath(thread)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ owner, body }),
  });
  if (!res.ok) {
    const detail = await res.text();
    throw new Error(`Sending message failed (${res.status}): ${detail}`);
  }
  return (await res.json()) as Message;
}
