/**
 * TypeScript mirrors of the backend's Pydantic models.
 *
 * These describe the JSON shapes the API speaks. They are hand-kept in sync
 * with carpool/backend/app/models.py — if a field changes there, change it here.
 * Datetimes cross the wire as ISO-8601 strings (e.g. "2026-06-23T07:30:00").
 */

export type Role = 'driver' | 'rider';

/**
 * Which weekdays an event repeats on (0=Sun .. 6=Sat). [] means one-time.
 * UI metadata for now; matching is per-occurrence.
 */
export type Recurrence = number[];

export interface Location {
  lat: number;
  lng: number;
  label?: string;
}

export interface TimeWindow {
  earliest: string; // ISO datetime
  latest: string; // ISO datetime
}

export interface Trip {
  id: string;
  family: string;
  // Optional user-chosen label (e.g. "Soccer practice carpool") — purely
  // cosmetic. Every display spot falls back to destination.label when unset.
  title?: string | null;
  role: Role;
  origin: Location;
  destination: Location;
  pickup: TimeWindow;
  arrival: TimeWindow;
  seats: number;
  share_ok?: boolean; // rider: OK to share the car with others (default true)
}

export interface StopTime {
  kind: 'depart' | 'pickup' | 'dropoff' | 'arrive';
  label: string;
  time: string; // ISO datetime
  // Upper end of the per-stop grace window; null on the depart stop.
  time_latest: string | null;
}

export interface Carpool {
  driver: Trip;
  riders: Trip[];
  // How to read `riders`: 'pickup' (collect everyone, one shared destination)
  // or 'dropoff' (return legs — board together, each dropped at their own home).
  leg_mode?: 'pickup' | 'dropoff';
  total_detour_minutes: number | null;
  estimated_arrival: string | null; // ISO datetime
  estimated_arrival_latest: string | null; // upper end of the arrival grace window
  // Per-stop ETAs: depart -> each pickup -> arrive.
  timeline: StopTime[];
  // Real road path as [lat, lng] points; null when the backend has no geometry
  // (e.g. offline) — the map then draws straight segments between stops.
  route_geometry: [number, number][] | null;
}

/** The route a trip's own origin->destination would take alone, with real
 * road geometry when available — shown when there's no confirmed carpool. */
export interface SoloRoute {
  geometry: [number, number][] | null;
  duration_minutes: number | null;
}

/** One conversation in the chat inbox — a DIRECT thread (keyed by the other
 * person) or a GROUP room (keyed by the group). Exactly one of
 * counterpart_owner / group_id is set, per `kind`. */
export interface ChatSummary {
  kind: 'direct' | 'group';
  counterpart_owner: string | null;
  counterpart_username: string | null;
  group_id: string | null;
  group_name: string | null;
  last_body: string | null;
  last_at: string | null;
  unread: number;
}

/** Which conversation a ChatModal is showing. */
export type ChatThread =
  | { kind: 'direct'; counterpartOwner: string }
  | { kind: 'group'; groupId: string };

/** One chat message (from the reader's point of view). */
export interface Message {
  id: string;
  sender_owner: string;
  sender_username: string | null; // shown per-bubble in group rooms
  body: string;
  created_at: string; // ISO datetime
  mine: boolean; // true if the reader sent it
}

/** A carpool member's shareable contact card. */
export interface ContactOut {
  id: string;
  username: string | null;
  first_name: string | null;
  last_name: string | null;
  phone: string | null;
  email: string | null;
  license: string | null;
  car_make: string | null;
  car_model: string | null;
  car_color: string | null;
  car_plate: string | null;
  photo_base64: string | null; // raw base64 JPEG, no "data:" prefix
  avatar_emoji: string | null; // preset avatar; a real photo_base64 wins over this
  bio: string | null;
  neighborhood: string | null;
  rating_avg: number | null;   // this person's average rating AS A DRIVER
  rating_count: number;
  home_lat: number | null;     // so the viewer can see roughly how far away they are
  home_lng: number | null;
  home_label: string | null;   // real home address text — where to pick this member up
}

/** A user's account profile. */
export interface Profile {
  username: string | null;
  first_name: string | null;
  last_name: string | null;
  age: number | null;
  phone: string | null;
  email: string | null;
  license: string | null;
  car_make: string | null;
  car_model: string | null;
  car_color: string | null;
  car_plate: string | null;
  photo_base64: string | null;
  avatar_emoji: string | null; // preset avatar; a real photo_base64 wins over this
  home_lat: number | null;
  home_lng: number | null;
  home_label: string | null;
  bio: string | null;
  neighborhood: string | null;
  // Chosen once via the rider/driver picker shown before the first profile
  // save; both null means "never chosen" — the client shows the picker again.
  wants_rider: boolean | null;
  wants_driver: boolean | null;
  // Preference: does redeeming YOUR invite code (as a driver) auto-accept
  // the resulting request? Defaults true (the original hardcoded behavior).
  auto_accept_invites: boolean;
}

/** Someone you're friends with — a bidirectional relationship, invited via
 * code/link like everything else. No carpool logic keys off this directly;
 * it's a faster way to find someone to invite to a group or event. */
export interface Friend {
  owner: string;
  username: string | null;
}

/** One member of a Group. `role` is group-admin status ('owner'/'member'),
 * not a carpool role. */
export interface GroupMember {
  owner: string;
  username: string | null;
  role: 'owner' | 'member';
}

/** A persistent group of people (e.g. one carpool circle of families),
 * invited via a REUSABLE code/link — unlike a friend/event invite, joining
 * a group never consumes its code. */
export interface Group {
  id: string;
  name: string;
  owner: string; // the creator's owner id
  invite_code: string;
  members: GroupMember[];
}

/** The client-supplied shape of `Participant` — no id/owner/username/status,
 * those are server-assigned. Used for create/join/redeem/update-participation. */
export interface ParticipantIn {
  origin: Location;
  out_earliest_leave?: string | null; // ISO — required to join the outbound leg
  ret_home_by?: string | null;        // ISO — required to join the return leg
  ret_destination?: Location | null;  // return drop-off; null = same as origin
  can_drive_out?: boolean;            // driving is per LEG — there vs back
  prefers_drive_out?: boolean;
  can_drive_ret?: boolean;
  prefers_drive_ret?: boolean;
  seats?: number;
  share_ok?: boolean;
  join_outbound?: boolean;
  join_return?: boolean;
}

/** What ONE person brings to a group event — never a pre-declared role,
 * just their own constraints. The algorithm (not the person) decides who
 * actually drives (see GroupEvent's doc comment). `out_earliest_leave` is
 * required to join the outbound leg, `ret_home_by` the return leg. */
export interface Participant {
  id: string;
  owner: string;
  username: string | null;
  origin: Location;
  out_earliest_leave: string | null;
  ret_home_by: string | null;
  ret_destination: Location | null;  // null = dropped at their origin
  can_drive_out: boolean;
  prefers_drive_out: boolean;
  can_drive_ret: boolean;
  prefers_drive_ret: boolean;
  seats: number;
  share_ok: boolean;
  join_outbound: boolean;
  join_return: boolean;
  status: 'joined' | 'left';
}

/** A shared trip to one destination that several people join, each with
 * their OWN origin/times/can-drive (see Participant) — unlike a plain event,
 * nobody declares "I'm a driver" or "I'm a rider" up front; an algorithm
 * proposes who drives once enough people have joined. `group_id` is
 * optional — an ad-hoc, code-shared group event needs no group at all. */
/** One family's per-date drive answer: 'yes'/'no' override the static
 * that leg's can-drive for the occurrence; 'unsure' means "ask me again the day
 * before" (and is treated as a no when the solver runs for that date). */
export interface AvailabilityEntry {
  owner: string;
  occ_date: string; // real ISO date, e.g. '2026-07-07'
  state: 'yes' | 'no' | 'unsure';
}

/** One family's per-date drop-out ("not this Tuesday"). */
export interface ExceptionEntry {
  owner: string;
  occ_date: string;
  leg: 'outbound' | 'return' | 'both';
}

export interface GroupEvent {
  id: string;
  group_id: string | null;
  owner: string; // the creator's owner id
  title: string | null;
  destination: Location;
  days: number[]; // [] = one-time, else weekday set (0=Sun..6=Sat)
  two_way: boolean;
  out_arrive_by: string;              // the single shared "be there by" time
  ret_leave_at: string | null;        // when the event lets out (two_way only)
  invite_code: string;
  // False when this event was posted to a group you belong to but you
  // haven't joined (yet) — rendered as an invitation card.
  joined: boolean;
  participants: Participant[];
  availability: AvailabilityEntry[]; // every per-date drive answer on this event
  exceptions: ExceptionEntry[];      // every per-date drop-out on this event
}

/** A friend shared an event straight to you — preview it, then accept with
 * your own participation (no code to type) or decline. */
export interface EventInvite {
  from_owner: string;
  from_username: string | null;
  group_event: GroupEvent;
}

/** One person's role in a proposed car — the solver's OUTPUT, never
 * self-declared. `response` is THIS person's own accept/decline. */
export interface ProposedMember {
  owner: string;
  username: string | null;
  seat_role: 'driver' | 'rider';
  pickup_order: number | null;
  response: 'pending' | 'accepted' | 'declined';
}

/** One proposed car for a leg — respond to your own row via
 * POST /assignments/{id}/respond, keyed by this `id`. */
export interface ProposedCar {
  id: string; // the assignment id
  driver_owner: string;
  members: ProposedMember[];
  // Null only when re-viewing a stale proposal whose manifest no longer
  // computes (someone changed their own numbers since); a fresh propose
  // always includes a real Carpool.
  carpool: Carpool | null;
}

/** The current (or freshly re-solved) proposal for ONE leg. */
export interface ProposedLeg {
  generation: number;
  cars: ProposedCar[];
  unmatched_owners: string[]; // joined this leg, but nobody could carry them and they can't drive
}

/** Both legs' proposals together — what POST .../propose and
 * GET .../assignments both return. `return_leg` is null for a one-way event. */
export interface ProposeResult {
  outbound: ProposedLeg | null;
  return_leg: ProposedLeg | null;
}
