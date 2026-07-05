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

// --- group events --------------------------------------------------------
export interface CreateGroupEventInput {
  owner: string;
  group_id?: string | null;
  title?: string | null;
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

/** Answer "can you drive that day?" for one occurrence — re-solves that
 * date's assignment on the server, since the answer can change who drives. */
export const setAvailability = (owner: string, groupEventId: string, occDate: string, state: 'yes' | 'no' | 'unsure') =>
  postJson<ProposeResult>(`/group-events/${encodeURIComponent(groupEventId)}/availability`, {
    owner, occ_date: occDate, state,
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
