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

/** Lifecycle of a rider's ride request to a driver. */
export type RequestStatus = 'pending' | 'accepted' | 'declined' | 'cancelled';

/** A persisted event plus its current match — one of your saved carpools. */
export interface EventOut {
  id: string;
  days: number[];
  trip: Trip;
  matched: boolean;
  your_carpool: Carpool | null;
  // For rider events that have sent a request: its status + the driver you're
  // waiting on. Null on driver events (and rider events with no candidate).
  request_status: RequestStatus | null;
  request_id: string | null; // the active request, so the rider can cancel it
  driver_username: string | null;
  outgoing_requests: OutgoingRequest[]; // rider: every driver they've asked
  incoming_invites: OutgoingRequest[]; // rider: driver-initiated invites awaiting my decision
  contacts: ContactOut[]; // contact cards for your car-mates (once confirmed)
  chat_targets: ChatTarget[]; // people you can message about this event
  invite_count: number; // rider: pending driver invitations to decide
  pending_invites: string[]; // driver: riders invited, awaiting their reply
  pending_invite_requests: PendingInvite[]; // same, with request_id (to cancel one)
  driver_location: DriverLocation | null; // rider: their confirmed driver's live position
  my_rating: number | null; // rider: stars they already gave this driver (if any)
  invite_code: string | null; // every event has one — share to let someone join directly
  invite_redeemed_by: string[]; // usernames who joined via this event's invite code
  accepted_request_ids: Record<string, string>; // driver: rider_event_id -> request_id
  solo_route: SoloRoute | null; // this trip's own route, when there's no confirmed carpool yet
  pending_request_count: number; // driver: riders who've asked ME, awaiting MY accept/decline
  completed_early: boolean; // owner manually marked this ride done (see markEventCompleted)
}

/** The route a trip's own origin->destination would take alone, with real
 * road geometry when available — shown when there's no confirmed carpool. */
export interface SoloRoute {
  geometry: [number, number][] | null;
  duration_minutes: number | null;
}

/** A driver-initiated invite still awaiting the rider's reply. */
export interface PendingInvite {
  request_id: string;
  username: string | null;
}

/** A driver's last-reported live position while en route. */
export interface DriverLocation {
  lat: number;
  lng: number;
  updated_at: string; // ISO datetime
}

/** Someone I can chat with about an event, with this thread's unread count. */
export interface ChatTarget {
  request_id: string;
  counterpart_owner: string | null; // chat is keyed by this, not request_id
  username: string | null;
  unread: number;
  status: 'pending' | 'accepted';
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

/** One driver a rider has asked, and where that ask stands. */
export interface OutgoingRequest {
  request_id: string;
  driver_event_id: string;
  driver_username: string | null;
  counterpart_owner: string | null; // the driver's account id — chat is keyed by this
  status: 'pending' | 'accepted';
  preview_carpool: Carpool | null; // the route/timeline if this driver accepts
  // Contact cards (photo/avatar_emoji) for the driver + any other riders
  // already in preview_carpool.
  contacts: ContactOut[];
}

/** One request awaiting MY decision (a rider asking, or a driver inviting). */
export interface RequestOut {
  id: string;
  status: RequestStatus;
  initiated_by: 'rider' | 'driver';
  rider_username: string | null;
  driver_username: string | null;
  counterpart_username: string | null; // the other party, relative to me
  counterpart_owner: string | null; // the other party's account id — chat is keyed by this
  cancelled_by_username: string | null; // who backed out, when status='cancelled'
  rider_event_id: string;
  driver_event_id: string;
  trip: Trip; // the counterpart's trip
  message: string | null; // optional note from whoever acted
  contact: ContactOut | null; // the counterpart's contact card
  // Decision support: what accepting would do.
  added_minutes: number | null;
  preview_carpool: Carpool | null; // the timeline if accepted
}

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

/** A driver a rider could ask, with the cost of riding along. */
export interface CandidateDriver {
  driver_event_id: string;
  driver_username: string | null;
  added_minutes: number | null;
  preview_carpool: Carpool | null;
  contact: ContactOut | null;
  // Contact cards (photo/avatar_emoji) for everyone else in preview_carpool
  // besides the viewer — e.g. other already-accepted riders in that car.
  contacts: ContactOut[];
}

/** The combined route for several of a driver's riders, in a chosen pickup order. */
export interface MultiPreview {
  feasible: boolean;
  carpool: Carpool | null;
  reason: string | null;
}

/** Result of redeeming a driver's invite code. Redeeming auto-accepts — the
 * driver already agreed to this specific person by sharing the code. */
export interface RedeemInviteResult {
  request_id: string;
  driver_event_id: string;
  rider_event_id: string;
  accepted: boolean;
}

/** What an invite code is FOR, looked up WITHOUT redeeming it — lets the
 * redeemer's form prefill destination/time/recurrence so the new rider event
 * actually matches the driver's trip. */
export interface InvitePreview {
  driver_username: string | null;
  trip: Trip;
  days: number[];
  // The driver's CURRENT car (confirmed riders only — you're not in it yet)
  // with real route geometry, so you can see the actual itinerary you'd be
  // joining. Null if the driver has no confirmed riders yet.
  preview_carpool: Carpool | null;
  // The driver's own solo route — set whenever preview_carpool isn't (no
  // confirmed riders yet), so there's still a real route to show.
  solo_route: SoloRoute | null;
  // Contact cards (photo/avatar_emoji) for the driver + any already-accepted
  // riders shown on the preview map — Trip itself carries neither.
  contacts: ContactOut[];
  // Free seats left in the driver's car right now (0 = full). The redeem
  // modal blocks "Continue" when this is 0.
  seats_available: number;
}

/** The REAL combined route/itinerary a redeemer would get by joining a
 * code's driver, computed from their chosen home — before the rider event
 * is even created (see GET /invite/route-preview). */
export interface InviteRoutePreview {
  feasible: boolean;
  carpool: Carpool | null;
  reason: string | null;
  contacts: ContactOut[];
}

/** "They marked their ride done — is it done for you too?" One entry per
 * linked ride (never aggregated) — see POST /events/{id}/complete's
 * docstring for why a single confirmation must never cascade to anyone
 * else in a shared car. */
export interface DoneConfirmation {
  request_id: string;
  my_event_id: string; // pass to markEventCompleted to confirm
  counterpart_username: string | null;
}

/** "This ride's details changed" — the counterpart edited their linked
 * event (new time, fewer seats, different destination, ...). One entry per
 * linked ride, same never-a-cascade shape as DoneConfirmation. */
export interface EditNotice {
  request_id: string;
  my_event_id: string;
  counterpart_username: string | null;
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
  out_pickup_earliest?: string | null;
  out_pickup_latest?: string | null;
  ret_arrival_earliest?: string | null;
  ret_arrival_latest?: string | null;
  can_drive?: boolean;
  prefers_to_drive?: boolean;
  seats?: number;
  share_ok?: boolean;
  join_outbound?: boolean;
  join_return?: boolean;
}

/** What ONE person brings to a group event — never a pre-declared role,
 * just their own constraints. The algorithm (not the person) decides who
 * actually drives (see GroupEvent's doc comment). `out_pickup_*` is required
 * to join the outbound leg, `ret_arrival_*` to join the return leg. */
export interface Participant {
  id: string;
  owner: string;
  username: string | null;
  origin: Location;
  out_pickup_earliest: string | null;
  out_pickup_latest: string | null;
  ret_arrival_earliest: string | null;
  ret_arrival_latest: string | null;
  can_drive: boolean;
  prefers_to_drive: boolean;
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
 * can_drive for that occurrence; 'unsure' means "ask me again the day
 * before" (and is treated as a no when the solver runs for that date). */
export interface AvailabilityEntry {
  owner: string;
  occ_date: string; // real ISO date, e.g. '2026-07-07'
  state: 'yes' | 'no' | 'unsure';
}

export interface GroupEvent {
  id: string;
  group_id: string | null;
  owner: string; // the creator's owner id
  title: string | null;
  destination: Location;
  days: number[]; // [] = one-time, else weekday set (0=Sun..6=Sat)
  two_way: boolean;
  out_arrival_earliest: string;
  out_arrival_latest: string;
  ret_pickup_earliest: string | null; // set only when two_way
  ret_pickup_latest: string | null;
  invite_code: string;
  participants: Participant[];
  availability: AvailabilityEntry[]; // every per-date drive answer on this event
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
