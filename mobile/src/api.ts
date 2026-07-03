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
  CandidateDriver,
  ChatSummary,
  DoneConfirmation,
  EditNotice,
  EventOut,
  FindMatchResponse,
  Friend,
  Group,
  GroupEvent,
  InvitePreview,
  InviteRoutePreview,
  Location,
  MatchResponse,
  Message,
  MultiPreview,
  ParticipantIn,
  ProposedLeg,
  ProposeResult,
  Profile,
  RedeemInviteResult,
  RequestOut,
  RequestStatus,
  SoloRoute,
  Trip,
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

/** POST the pool of trips to /match and return the carpools + leftovers. */
export async function matchTrips(trips: Trip[]): Promise<MatchResponse> {
  const res = await fetch(`${BASE_URL}/match`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ trips }),
  });
  if (!res.ok) {
    // Surface the server's validation detail when it complains (e.g. 422).
    const detail = await res.text();
    throw new Error(`Match request failed (${res.status}): ${detail}`);
  }
  return (await res.json()) as MatchResponse;
}

/** Post MY trip and get back my carpool (if any) + others heading my way. */
export async function findMatch(trip: Trip): Promise<FindMatchResponse> {
  const res = await fetch(`${BASE_URL}/find-match`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ trip }),
  });
  if (!res.ok) {
    const detail = await res.text();
    throw new Error(`Find match failed (${res.status}): ${detail}`);
  }
  return (await res.json()) as FindMatchResponse;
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

// --- group events --------------------------------------------------------
export interface CreateGroupEventInput {
  owner: string;
  group_id?: string | null;
  title?: string | null;
  destination: Location;
  days: number[];
  two_way: boolean;
  out_arrival_earliest: string;
  out_arrival_latest: string;
  ret_pickup_earliest?: string | null;
  ret_pickup_latest?: string | null;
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

/** Run the solver fresh for both legs of a group event and persist the
 * result as a new generation each participant can accept/decline. */
export const proposeGroupEvent = (owner: string, groupEventId: string, occDate?: string | null) =>
  postJson<ProposeResult>(`/group-events/${encodeURIComponent(groupEventId)}/propose`, { owner, occ_date: occDate ?? null });

/** View the current proposal without triggering a fresh solve. */
export async function getGroupEventAssignments(owner: string, groupEventId: string): Promise<ProposeResult> {
  const res = await fetch(
    `${BASE_URL}/group-events/${encodeURIComponent(groupEventId)}/assignments?owner=${encodeURIComponent(owner)}`,
  );
  if (!res.ok) throw new Error(`Loading the proposal failed (${res.status})`);
  return (await res.json()) as ProposeResult;
}

/** Accept or decline YOUR OWN row in a proposed car. Declining a proposed
 * DRIVER role re-proposes that leg immediately (excluding you as a driver
 * candidate) — the return value is the new ProposedLeg when that happens,
 * else null. */
export const respondAssignment = (owner: string, assignmentId: string, decision: 'accept' | 'decline') =>
  postJson<ProposedLeg | null>(`/assignments/${encodeURIComponent(assignmentId)}/respond`, { owner, decision });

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

// --- persistent events -----------------------------------------------------
/** All my saved events (each with its current match). */
export async function listEvents(owner: string): Promise<EventOut[]> {
  const res = await fetch(`${BASE_URL}/events?owner=${encodeURIComponent(owner)}`);
  if (!res.ok) throw new Error(`Loading events failed (${res.status})`);
  const body = (await res.json()) as { events: EventOut[] };
  return body.events;
}

/** Save a new event and get it back with its match. */
export async function createEvent(
  owner: string,
  trip: Trip,
  days: number[],
  isPrivate: boolean = false,
): Promise<EventOut> {
  const res = await fetch(`${BASE_URL}/events`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ owner, days, trip, is_private: isPrivate }),
  });
  if (!res.ok) {
    const detail = await res.text();
    throw new Error(`Saving event failed (${res.status}): ${detail}`);
  }
  return (await res.json()) as EventOut;
}

/** Edit one of my existing events in place (same id, same invite code). */
export async function updateEvent(
  owner: string,
  eventId: string,
  trip: Trip,
  days: number[],
  isPrivate: boolean = false,
): Promise<EventOut> {
  const res = await fetch(`${BASE_URL}/events/${eventId}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ owner, days, trip, is_private: isPrivate }),
  });
  if (!res.ok) {
    const detail = await res.text();
    throw new Error(`Saving changes failed (${res.status}): ${detail}`);
  }
  return (await res.json()) as EventOut;
}

/** Look up what a driver's code is FOR, without redeeming it — used to
 * prefill destination/time/recurrence/visibility on a new rider event so it
 * actually matches the driver's trip. */
export async function previewInvite(code: string, owner: string): Promise<InvitePreview> {
  const res = await fetch(
    `${BASE_URL}/invite/preview?code=${encodeURIComponent(code)}&owner=${encodeURIComponent(owner)}`
  );
  if (!res.ok) {
    const detail = await res.text();
    throw new Error(`Looking up that code failed (${res.status}): ${detail}`);
  }
  return (await res.json()) as InvitePreview;
}

/** The REAL combined route/itinerary a redeemer would get by joining a
 * code's driver, computed from their chosen home — before any rider event
 * exists yet, so the Confirm screen can show a real route instead of a
 * generic solo commute. */
export async function previewInviteRoute(
  code: string,
  owner: string,
  home: { lat: number; lng: number; label?: string },
  seats: number,
  shareOk: boolean,
): Promise<InviteRoutePreview> {
  const params = new URLSearchParams({
    code, owner, home_lat: String(home.lat), home_lng: String(home.lng),
    seats: String(seats), share_ok: String(shareOk),
  });
  if (home.label) params.set('home_label', home.label);
  const res = await fetch(`${BASE_URL}/invite/route-preview?${params.toString()}`);
  if (!res.ok) {
    const detail = await res.text();
    throw new Error(`Loading that route failed (${res.status}): ${detail}`);
  }
  return (await res.json()) as InviteRoutePreview;
}

/** Join a driver's event via their invite code, using one of my own RIDER
 * events as my side of the link. Auto-accepts — the driver already agreed to
 * this specific person by sharing the code. */
export async function redeemInvite(
  owner: string,
  code: string,
  myEventId: string,
): Promise<RedeemInviteResult> {
  const res = await fetch(`${BASE_URL}/invite/redeem`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ owner, code, my_event_id: myEventId }),
  });
  if (!res.ok) {
    const detail = await res.text();
    throw new Error(`Redeeming that code failed (${res.status}): ${detail}`);
  }
  return (await res.json()) as RedeemInviteResult;
}

/** Delete one of my events. */
export async function deleteEvent(owner: string, id: string): Promise<void> {
  const res = await fetch(`${BASE_URL}/events/${id}?owner=${encodeURIComponent(owner)}`, {
    method: 'DELETE',
  });
  if (!res.ok) throw new Error(`Deleting event failed (${res.status})`);
}

/** "Mark ride as done" — a per-owner, local action only (no shared carpool
 * object; the other party's own event is completely unaffected). Moves this
 * event into your own History early, same as it would once its window
 * naturally passes. */
export async function markEventCompleted(owner: string, id: string): Promise<void> {
  const res = await fetch(`${BASE_URL}/events/${id}/complete`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ owner }),
  });
  if (!res.ok) throw new Error(`Marking ride done failed (${res.status})`);
}

/** "They marked it done — you too?" prompts waiting on me, one per linked
 * ride (see DoneConfirmation's docstring). */
export async function getDoneConfirmations(owner: string): Promise<DoneConfirmation[]> {
  const res = await fetch(`${BASE_URL}/requests/done-confirmations?owner=${encodeURIComponent(owner)}`);
  if (!res.ok) throw new Error(`Loading done-confirmations failed (${res.status})`);
  return (await res.json()) as DoneConfirmation[];
}

/** Dismiss a "ride done?" prompt without marking your own side done. */
export async function dismissDoneNotice(owner: string, requestId: string): Promise<void> {
  const res = await fetch(`${BASE_URL}/requests/${requestId}/dismiss-done-notice`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ owner }),
  });
  if (!res.ok) throw new Error(`Dismissing notice failed (${res.status})`);
}

/** "This ride's details changed" prompts waiting on me, one per linked ride
 * (see EditNotice's docstring). */
export async function getEditNotices(owner: string): Promise<EditNotice[]> {
  const res = await fetch(`${BASE_URL}/requests/edit-notices?owner=${encodeURIComponent(owner)}`);
  if (!res.ok) throw new Error(`Loading edit notices failed (${res.status})`);
  return (await res.json()) as EditNotice[];
}

/** Dismiss a "this ride changed" notice. */
export async function dismissEditNotice(owner: string, requestId: string): Promise<void> {
  const res = await fetch(`${BASE_URL}/requests/${requestId}/dismiss-edit-notice`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ owner }),
  });
  if (!res.ok) throw new Error(`Dismissing notice failed (${res.status})`);
}

// --- ride requests (accept / decline) --------------------------------------
/** Ride requests addressed to my driver events (default: still pending). */
export async function incomingRequests(
  owner: string,
  status: RequestStatus = 'pending',
): Promise<RequestOut[]> {
  const res = await fetch(
    `${BASE_URL}/requests/incoming?owner=${encodeURIComponent(owner)}&status=${status}`,
  );
  if (!res.ok) throw new Error(`Loading requests failed (${res.status})`);
  const body = (await res.json()) as { requests: RequestOut[] };
  return body.requests;
}

export interface CandidatesResult {
  candidates: CandidateDriver[];
}

/** Drivers this rider event could ask, cheapest detour first. */
export async function getCandidates(owner: string, eventId: string): Promise<CandidatesResult> {
  const res = await fetch(
    `${BASE_URL}/events/${eventId}/candidates?owner=${encodeURIComponent(owner)}`,
  );
  if (!res.ok) throw new Error(`Loading drivers failed (${res.status})`);
  return (await res.json()) as CandidatesResult;
}

/** Riders a driver could invite (mirror of getCandidates, from the driver side). */
export async function getRiderCandidates(
  owner: string,
  driverEventId: string,
): Promise<CandidatesResult> {
  const res = await fetch(
    `${BASE_URL}/events/${driverEventId}/rider-candidates?owner=${encodeURIComponent(owner)}`,
  );
  if (!res.ok) throw new Error(`Loading riders failed (${res.status})`);
  return (await res.json()) as CandidatesResult;
}

/** The would-be carpool for ONE chosen pair, WITH real road geometry for the map.
 * (Candidate lists omit geometry; the confirm step fetches it for just the pick.) */
export async function getPreviewRoute(
  owner: string,
  riderEventId: string,
  driverEventId: string,
): Promise<CandidateDriver> {
  const res = await fetch(
    `${BASE_URL}/preview-route?owner=${encodeURIComponent(owner)}` +
      `&rider_event_id=${encodeURIComponent(riderEventId)}` +
      `&driver_event_id=${encodeURIComponent(driverEventId)}`,
  );
  if (!res.ok) {
    const detail = await res.text();
    throw new Error(`Loading route failed (${res.status}): ${detail}`);
  }
  return (await res.json()) as CandidateDriver;
}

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

/** Preview the combined route for several of a driver's pending/accepted riders,
 * picked up in the given order — lets a driver compare orders before deciding
 * who to take. Needs at least two rider event ids. */
export async function getMultiPreview(
  owner: string,
  driverEventId: string,
  riderEventIdsInOrder: string[],
): Promise<MultiPreview> {
  const res = await fetch(
    `${BASE_URL}/events/${driverEventId}/multi-preview?owner=${encodeURIComponent(owner)}` +
      `&rider_event_ids=${encodeURIComponent(riderEventIdsInOrder.join(','))}`,
  );
  if (!res.ok) {
    const detail = await res.text();
    throw new Error(`Loading combined route failed (${res.status}): ${detail}`);
  }
  return (await res.json()) as MultiPreview;
}

/** Commit a new pickup order for a driver's CONFIRMED carpool (unlike
 * getMultiPreview, this persists). Must list exactly the currently-accepted
 * riders; refused (without changing anything) if the order isn't feasible. */
export async function reorderPickups(
  owner: string,
  driverEventId: string,
  riderEventIdsInOrder: string[],
): Promise<MultiPreview> {
  const res = await fetch(`${BASE_URL}/events/${driverEventId}/reorder`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ owner, rider_event_ids: riderEventIdsInOrder }),
  });
  if (!res.ok) {
    const detail = await res.text();
    throw new Error(`Saving the new order failed (${res.status}): ${detail}`);
  }
  return (await res.json()) as MultiPreview;
}

/** A driver reports their current position while en route (confirmed riders
 * see it as a live pin — see EventOut.driver_location). */
export async function postLocation(
  owner: string,
  driverEventId: string,
  lat: number,
  lng: number,
): Promise<void> {
  const res = await fetch(`${BASE_URL}/events/${driverEventId}/location`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ owner, lat, lng }),
  });
  if (!res.ok) {
    const detail = await res.text();
    throw new Error(`Sharing location failed (${res.status}): ${detail}`);
  }
}

/** Send a request (rider→driver) or invitation (driver→rider) with an optional note. */
export async function sendRequest(
  owner: string,
  riderEventId: string,
  driverEventId: string,
  message?: string,
  initiatedBy: 'rider' | 'driver' = 'rider',
): Promise<void> {
  const res = await fetch(`${BASE_URL}/requests`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      owner,
      rider_event_id: riderEventId,
      driver_event_id: driverEventId,
      message: message || null,
      initiated_by: initiatedBy,
    }),
  });
  if (!res.ok) {
    const detail = await res.text();
    throw new Error(`Sending request failed (${res.status}): ${detail}`);
  }
}

/** Accept or decline a ride request I received as a driver. */
export async function respondRequest(
  owner: string,
  requestId: string,
  decision: 'accept' | 'decline',
): Promise<void> {
  const res = await fetch(`${BASE_URL}/requests/${requestId}/respond`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ owner, decision }),
  });
  if (!res.ok) {
    const detail = await res.text();
    throw new Error(`Responding to request failed (${res.status}): ${detail}`);
  }
}

/** Rider cancels their own (pending or accepted) request, with an optional note. */
export async function cancelRequest(
  owner: string,
  requestId: string,
  message?: string,
): Promise<void> {
  const res = await fetch(`${BASE_URL}/requests/${requestId}/cancel`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ owner, message: message || null }),
  });
  if (!res.ok) {
    const detail = await res.text();
    throw new Error(`Cancelling failed (${res.status}): ${detail}`);
  }
}

// --- chat (a persistent conversation per COUNTERPART, not per request) -----
/** Read the full conversation with one other account, spanning every ride
 * request that ever linked the two of you. */
export async function getChatMessages(owner: string, counterpartOwner: string): Promise<Message[]> {
  const res = await fetch(
    `${BASE_URL}/chats/${counterpartOwner}/messages?owner=${encodeURIComponent(owner)}`,
  );
  if (!res.ok) throw new Error(`Loading messages failed (${res.status})`);
  const body = (await res.json()) as { messages: Message[] };
  return body.messages;
}

/** My chat inbox: all conversations + total unread (for the header badge). */
export async function getChats(
  owner: string,
): Promise<{ chats: ChatSummary[]; total_unread: number }> {
  const res = await fetch(`${BASE_URL}/chats?owner=${encodeURIComponent(owner)}`);
  if (!res.ok) throw new Error(`Loading chats failed (${res.status})`);
  return (await res.json()) as { chats: ChatSummary[]; total_unread: number };
}

/** Post a chat message in the conversation with one other account — attaches
 * to whichever request between you is most recent. */
export async function sendChatMessage(
  owner: string,
  counterpartOwner: string,
  body: string,
): Promise<Message> {
  const res = await fetch(`${BASE_URL}/chats/${counterpartOwner}/messages`, {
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

/** One request, from my point of view — used to jump from a chat message
 * straight to the request detail it's about. */
export async function getRequestDetail(owner: string, requestId: string): Promise<RequestOut> {
  const res = await fetch(`${BASE_URL}/requests/${requestId}?owner=${encodeURIComponent(owner)}`);
  if (!res.ok) throw new Error(`Loading that request failed (${res.status})`);
  return (await res.json()) as RequestOut;
}

/** Rate the driver on a confirmed request (1-5 stars). Rating again replaces
 * the previous value rather than adding a second rating. */
export async function rateDriver(owner: string, requestId: string, stars: number): Promise<void> {
  const res = await fetch(`${BASE_URL}/requests/${requestId}/rate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ owner, stars }),
  });
  if (!res.ok) {
    const detail = await res.text();
    throw new Error(`Rating failed (${res.status}): ${detail}`);
  }
}

/** Remove a request row (e.g. a driver dismissing a cancellation notice). */
export async function dismissRequest(owner: string, requestId: string): Promise<void> {
  const res = await fetch(
    `${BASE_URL}/requests/${requestId}?owner=${encodeURIComponent(owner)}`,
    { method: 'DELETE' },
  );
  if (!res.ok) throw new Error(`Dismissing failed (${res.status})`);
}
