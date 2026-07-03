/**
 * Carpool app — single user, multiple events, PERSISTENT.
 *
 * Your events live on the server (SQLite), keyed by a device id we keep in
 * AsyncStorage, so they survive reloads. On launch we load them; adding/removing
 * saves to the server. Each event arrives with its match already computed (the
 * server is the thin-client's brain). Your home address is remembered locally.
 */

import {
  useFonts,
  Nunito_400Regular,
  Nunito_600SemiBold,
  Nunito_700Bold,
  Nunito_800ExtraBold,
} from '@expo-google-fonts/nunito';
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as Clipboard from 'expo-clipboard';
import * as Location from 'expo-location';
import { StatusBar } from 'expo-status-bar';
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Image,
  Keyboard,
  Linking,
  Modal,
  Pressable,
  ScrollView,
  Share,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';

import { AddTripForm, editInitFromEvent, EventPrefill, prefillFromDriverTrip } from './src/AddTripForm';
import {
  cancelRequest,
  createEvent,
  deleteAccount,
  deleteEvent,
  dismissDoneNotice,
  dismissEditNotice,
  dismissRequest,
  getCandidates,
  getChats,
  getDoneConfirmations,
  getEditNotices,
  createGroup,
  getMultiPreview,
  getProfile,
  getPreviewRoute,
  getRequestDetail,
  getRiderCandidates,
  incomingRequests,
  inviteFriend,
  leaveGroupEvent,
  listEvents,
  listFriends,
  listGroupEvents,
  listGroups,
  postLocation,
  previewInvite,
  rateDriver,
  redeemFriend,
  redeemGroup,
  redeemInvite,
  removeFriend,
  removeGroupMember,
  markEventCompleted,
  reorderPickups,
  respondRequest,
  sendChatMessage,
  sendRequest,
  updateEvent,
} from './src/api';
import { CalendarTab } from './src/CalendarTab';
import { CarpoolMap } from './src/CarpoolMap';
import { ChatListModal } from './src/ChatListModal';
import { ChatModal } from './src/ChatModal';
import { isConfirmedEvent, scheduleLines } from './src/eventStatus';
import { FriendsTab } from './src/FriendsTab';
import { GroupsTab } from './src/GroupsTab';
import { LoginScreen } from './src/LoginScreen';
import { PeopleContext, PeopleLooks } from './src/people';
import { ProfileScreen } from './src/ProfileScreen';
import { Timeline } from './src/Timeline';
import {
  dateLabel,
  DAY_NAMES,
  hhmm,
  hhmmRange,
  ICON_DEST,
  ICON_DRIVER,
  ICON_RIDER,
  nextOccurrenceLabel,
  PREVIEW_ROUTE,
  recurrenceLabel,
  tripTitle,
  windowStr,
} from './src/theme';
import {
  CandidateDriver,
  Carpool,
  ChatSummary,
  ContactOut,
  DoneConfirmation,
  EditNotice,
  EventOut,
  Friend,
  Group,
  GroupEvent,
  InvitePreview,
  MultiPreview,
  OutgoingRequest,
  Profile,
  Recurrence,
  RequestOut,
  Trip,
} from './src/types';

type Home = { lat: number; lng: number; label?: string } | null;

/** "First Last" from a contact card, or null if neither is set. */
function fullName(c: { first_name: string | null; last_name: string | null }): string | null {
  const name = [c.first_name, c.last_name].filter(Boolean).join(' ').trim();
  return name || null;
}

/** Reshape the account's own `Profile` into a `ContactOut` so the same
 * read-only `ProfileViewModal` card others see when tapping your name can
 * show your own profile too — no separate "view my own profile" component. */
function contactFromProfile(p: Profile, ownerId: string): ContactOut {
  return {
    id: ownerId,
    username: p.username,
    first_name: p.first_name,
    last_name: p.last_name,
    phone: p.phone,
    email: p.email,
    license: p.license,
    car_make: p.car_make,
    car_model: p.car_model,
    car_color: p.car_color,
    car_plate: p.car_plate,
    photo_base64: p.photo_base64,
    avatar_emoji: p.avatar_emoji,
    bio: p.bio,
    neighborhood: p.neighborhood,
    rating_avg: null,
    rating_count: 0,
    home_lat: p.home_lat,
    home_lng: p.home_lng,
    home_label: p.home_label,
  };
}

/** "3s ago" / "2m ago", for a live driver-location timestamp. */
function timeAgo(iso: string): string {
  const secs = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 1000));
  return secs < 60 ? `${secs}s ago` : `${Math.round(secs / 60)}m ago`;
}

/** "🚗 Blue Honda Civic · ABC123", or null if no car details are set. */
function carLine(c: {
  car_make: string | null; car_model: string | null; car_color: string | null; car_plate: string | null;
}): string | null {
  const desc = [c.car_color, c.car_make, c.car_model].filter(Boolean).join(' ');
  if (!desc) return null;
  return `🚗 ${desc}${c.car_plate ? ' · ' + c.car_plate : ''}`;
}

/** "⭐ 4.8 (12)", or null if this person has no ratings yet (as a driver). */
function ratingLine(c: { rating_avg: number | null; rating_count: number }): string | null {
  return c.rating_avg != null ? `⭐ ${c.rating_avg.toFixed(1)} (${c.rating_count})` : null;
}

/** Open a lat/lng (with an optional address label) in the device's default
 * maps app — used so a driver can navigate to a rider's pickup with one tap.
 * The `?q=lat,lng(Label)` / geo: forms are understood by both Google Maps
 * and Apple Maps; we hand it to Linking and let the OS pick the app. */
function openInMaps(lat: number, lng: number, label?: string | null) {
  const q = `${lat},${lng}`;
  const name = label ? encodeURIComponent(label) : '';
  // A universal https maps URL resolves to whichever maps app the user has —
  // more reliable across iOS/Android than a bare geo: scheme.
  const url = `https://www.google.com/maps/search/?api=1&query=${q}${name ? `&query_place_id=${name}` : ''}`;
  Linking.openURL(url).catch(() => {
    Linking.openURL(`https://maps.google.com/?q=${q}`).catch(() => {});
  });
}

/** Straight-line distance in miles between two lat/lng points (haversine) —
 * an approximation (not the road distance), good enough for "roughly how
 * far away is this person." */
function milesBetween(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const R = 3958.8;
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const s = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(s), Math.sqrt(1 - s));
}

/** Read-only profile card — tapping a name in a candidate list opens this
 * instead of immediately jumping into "send a request." Shows whatever the
 * contact card already carries (photo, name, rating, car if a driver, bio,
 * neighborhood) — no new data fetch, since `ContactOut` already has it all. */
function ProfileViewModal({
  contact,
  displayName,
  isDriver,
  viewerHome = null,
  onClose,
}: {
  contact: ContactOut | null;
  displayName: string | null;
  isDriver: boolean;
  // The viewer's own saved home — lets the card show roughly how far away
  // this person lives, without ever showing their exact location on a map.
  viewerHome?: { lat: number; lng: number; label?: string } | null;
  onClose: () => void;
}) {
  if (!contact) return null;
  const name = fullName(contact) ?? displayName ?? contact.username ?? 'Person';
  const car = isDriver ? carLine(contact) : null;
  const rating = isDriver ? ratingLine(contact) : null;
  const distance = viewerHome && contact.home_lat != null && contact.home_lng != null
    ? `📏 ~${milesBetween(viewerHome, { lat: contact.home_lat, lng: contact.home_lng }).toFixed(1)} mi from you`
    : null;
  const hasDetails = !!(contact.neighborhood || rating || car || contact.bio || distance || contact.phone || contact.email);
  return (
    <Modal visible animationType="fade" transparent onRequestClose={onClose}>
      <View style={styles.centerBackdrop}>
        <Pressable style={{ flex: 1, position: 'absolute', inset: 0 }} onPress={onClose} />
        <View style={styles.confirmCard}>
          {contact.photo_base64 ? (
            <Image
              source={{ uri: `data:image/jpeg;base64,${contact.photo_base64}` }}
              style={[styles.candAvatar, { alignSelf: 'center' }]}
            />
          ) : contact.avatar_emoji ? (
            <View style={[styles.candAvatar, styles.memberAvatarEmojiWrap, { alignSelf: 'center', borderRadius: 24 }]}>
              <Text style={[styles.memberAvatarEmoji, { fontSize: 24 }]}>{contact.avatar_emoji}</Text>
            </View>
          ) : null}
          <Text style={[styles.confirmTitle, { textAlign: 'center' }]}>{name}</Text>
          {contact.username && contact.username !== name ? (
            <Text style={styles.pviUsername}>@{contact.username}</Text>
          ) : null}
          {contact.phone ? <Text style={styles.pviLine}>📞 {contact.phone}</Text> : null}
          {contact.email ? <Text style={styles.pviLine}>✉️ {contact.email}</Text> : null}
          {contact.neighborhood ? <Text style={styles.pviLine}>📍 {contact.neighborhood}</Text> : null}
          {distance ? <Text style={styles.pviLine}>{distance}</Text> : null}
          {rating ? <Text style={styles.pviLine}>{rating}</Text> : null}
          {car ? <Text style={styles.pviLine}>{car}</Text> : null}
          {contact.bio ? <Text style={styles.pviBio}>{contact.bio}</Text> : null}
          {!hasDetails ? (
            <Text style={styles.pviEmpty}>No profile details added yet.</Text>
          ) : null}
          <Pressable onPress={onClose} style={styles.pviCloseBtn}>
            <Text style={styles.pviCloseText}>Close</Text>
          </Pressable>
        </View>
      </View>
    </Modal>
  );
}

/** Your key times in a carpool: when you're collected (or depart) and the ETA.
 * Each value carries an optional `*Latest` for the grace window (a range). */
function myTimes(
  cp: Carpool,
  meId: string,
): { label: string; time: string | null; timeLatest: string | null; eta: string | null; etaLatest: string | null } {
  if (cp.driver.id === meId) {
    return {
      label: 'You depart',
      time: cp.timeline[0]?.time ?? null,
      timeLatest: null, // departing has no preceding pickups, so no grace
      eta: cp.estimated_arrival,
      etaLatest: cp.estimated_arrival_latest,
    };
  }
  const idx = cp.riders.findIndex((r) => r.id === meId);
  const stop = idx >= 0 ? cp.timeline[idx + 1] : undefined;
  return {
    label: "You're picked up",
    time: stop?.time ?? null,
    timeLatest: stop?.time_latest ?? null,
    eta: cp.estimated_arrival,
    etaLatest: cp.estimated_arrival_latest,
  };
}

/** Two events clash if they share a repeat day AND their time spans overlap. */
function eventsConflict(aTrip: Trip, aDays: number[], bTrip: Trip, bDays: number[]): boolean {
  const everyday = [0, 1, 2, 3, 4, 5, 6];
  const da = aDays.length ? aDays : everyday;
  const db = bDays.length ? bDays : everyday;
  if (!da.some((d) => db.includes(d))) return false;
  return aTrip.pickup.earliest < bTrip.arrival.latest && bTrip.pickup.earliest < aTrip.arrival.latest;
}

function Legend() {
  return (
    <View style={styles.legend}>
      <Text style={styles.legendItem}>{ICON_DRIVER} Driver</Text>
      <Text style={styles.legendItem}>{ICON_RIDER} Rider</Text>
      <Text style={styles.legendItem}>{ICON_DEST} Destination</Text>
      <View style={styles.legendDivider} />
      <View style={styles.legendSwatchRow}>
        <View style={[styles.legendSwatch, { backgroundColor: '#0d9488' }]} />
        <Text style={styles.legendItem}>Confirmed route</Text>
      </View>
      <View style={styles.legendSwatchRow}>
        <View style={[styles.legendSwatch, { backgroundColor: '#b45309' }]} />
        <Text style={styles.legendItem}>Unconfirmed route</Text>
      </View>
    </View>
  );
}

function statusOf(e: EventOut): { text: string; color: string } {
  // Rider events go through a request lifecycle (choose -> waiting -> accepted/declined).
  if (e.trip.role === 'rider') {
    if (!e.request_status) return { text: 'Find driver', color: '#3B6FF0' };
    if (e.request_status === 'pending') {
      const n = e.outgoing_requests.filter((o) => o.status === 'pending').length;
      return { text: n > 1 ? `⏳ Waiting on ${n}` : '⏳ Waiting', color: '#b45309' };
    }
    if (e.request_status === 'declined') return { text: '✕ Declined', color: '#b91c1c' };
    if (e.request_status === 'accepted') {
      return { text: `✓ ${e.driver_username ?? e.your_carpool?.driver.family ?? 'Accepted'}`, color: '#15803d' };
    }
  }
  // Drivers don't request — they wait for riders to ask. Their OWN trip is
  // real/confirmed regardless of riders; amber is reserved for an actual
  // pending decision (someone asked and is waiting on THEM), not just "no
  // riders yet" — which used to read as if something were wrong or
  // incomplete about the driver's own plans.
  if (e.trip.role === 'driver') {
    const n = e.your_carpool?.riders.length ?? 0;
    if (n > 0) return { text: `✓ ${n} rider${n === 1 ? '' : 's'}`, color: '#15803d' };
    if (e.pending_request_count > 0) {
      return {
        text: `${e.pending_request_count} pending request${e.pending_request_count > 1 ? 's' : ''}`,
        color: '#b45309',
      };
    }
    return { text: '✓ Confirmed', color: '#15803d' };
  }
  return e.matched && e.your_carpool
    ? { text: `✓ ${e.your_carpool.driver.family}`, color: '#15803d' }
    : { text: 'No match', color: '#b45309' };
}

/** Has this event's window already passed? Only meaningful for a ONE-TIME
 * event (`days: []`) — a recurring event has no end date, so it's never
 * "past" (and "mark ride as done" doesn't apply to it either — it repeats
 * forever, there's no single ride to be done with). Drives moving it out of
 * the main list and into History, either automatically once the window
 * passes or manually via "Mark ride as done" (`completed_early`). */
export function isPastEvent(e: EventOut): boolean {
  if (e.days.length > 0) return false;
  return e.completed_early || new Date(e.trip.arrival.latest).getTime() < Date.now();
}

/** Split events into Confirmed / Unconfirmed, each soonest-pickup first.
 * Replaces an earlier day-of-week agenda grouping — "is everyone sorted?" is
 * the more actionable question on a safety-focused main screen than "what's
 * on Wednesday," and with several events at once the day grouping didn't
 * make it any clearer WHICH ones still need attention. */
function groupEventsByConfirmation(
  events: EventOut[],
): { label: string; color: string; events: EventOut[] }[] {
  const byPickup = (a: EventOut, b: EventOut) => a.trip.pickup.earliest.localeCompare(b.trip.pickup.earliest);
  const confirmed = events.filter(isConfirmedEvent).sort(byPickup);
  const unconfirmed = events.filter((e) => !isConfirmedEvent(e)).sort(byPickup);
  const groups: { label: string; color: string; events: EventOut[] }[] = [];
  if (confirmed.length > 0) groups.push({ label: '✓ Confirmed', color: '#15803d', events: confirmed });
  if (unconfirmed.length > 0) groups.push({ label: 'Unconfirmed', color: '#b45309', events: unconfirmed });
  return groups;
}

/** The two key-time boxes ("You're picked up / Arrive (ETA)") for a confirmed
 * event, shown inline right under its row — previously only ever shown once,
 * in a bottom panel tied to whichever event happened to be `selected`, which
 * read as unclear which event it was about whenever more than one was
 * confirmed at the same time. */
function ConfirmedSummary({ carpool, meId }: { carpool: Carpool; meId: string }) {
  const mt = myTimes(carpool, meId);
  const [showItinerary, setShowItinerary] = useState(false);
  return (
    <View>
      <View style={styles.summary}>
        <View style={styles.summaryItem}>
          <Text style={styles.summaryLabel}>{mt.label}</Text>
          <Text style={styles.summaryTime}>{mt.time ? hhmm(mt.time) : '—'}</Text>
          {mt.time && mt.timeLatest && hhmm(mt.timeLatest) !== hhmm(mt.time) && (
            <Text style={styles.summaryGrace}>to {hhmm(mt.timeLatest)}</Text>
          )}
        </View>
        <View style={styles.summaryDivider} />
        <View style={styles.summaryItem}>
          <Text style={styles.summaryLabel}>Arrive (ETA)</Text>
          <Text style={styles.summaryTime}>{mt.eta ? hhmm(mt.eta) : '—'}</Text>
          {mt.eta && mt.etaLatest && hhmm(mt.etaLatest) !== hhmm(mt.eta) && (
            <Text style={styles.summaryGrace}>to {hhmm(mt.etaLatest)}</Text>
          )}
        </View>
      </View>
      <Pressable onPress={() => setShowItinerary((v) => !v)} style={styles.itineraryToggle}>
        <Text style={styles.itineraryToggleText}>
          {showItinerary ? '▲ Hide itinerary' : '▼ Itinerary'}
        </Text>
      </Pressable>
      {showItinerary && <Timeline timeline={carpool.timeline} />}
    </View>
  );
}

function EventRow({
  event,
  selected,
  changed,
  onSelect,
  onDetails,
  onChooseDriver,
  onRemove,
}: {
  event: EventOut;
  selected: boolean;
  changed: number;
  onSelect: () => void;
  onDetails: () => void;
  onChooseDriver: () => void;
  onRemove: () => void;
}) {
  const { trip, days } = event;
  const isDriverRow = trip.role === 'driver';
  // Once matched, the engine has already picked ONE real schedule (not just
  // "the earliest possible") — show that actual time instead of the raw
  // pickup/arrival window, which used to read as "leave at the earliest
  // time," misleading for a rider whose real pickup could land anywhere in
  // that window. Pre-match, there's genuinely no fixed time yet, so the
  // window itself (both ends) is the honest thing to show. "Planned" —
  // even once matched, this is still the ENGINE's chosen schedule, not
  // something the driver has live-confirmed they're actually doing, so it
  // shouldn't read as a guarantee. (Same logic as CalendarTab's own
  // schedule line — see src/eventStatus.ts.)
  const { leaveLabel, leave: leaveLine, arriveLabel, arrive: arriveLine } = scheduleLines(event);
  // A persistent count, not a "new since you last looked" diff — it used to
  // disappear the moment you opened the event (acknowledging it), which read
  // as "the match vanished" once you later cancelled on someone, even though
  // nothing about THIS count was tied to that action. Always accurate: anyone
  // still heading your way you're not already carpooling with, full stop.
  const stillLooking = isDriverRow || event.request_status !== 'accepted';
  // A private event is only reachable via its invite code — candidate
  // matching never sees it either way — so a "match" count here would just
  // advertise people you can't actually be auto-matched with.
  const matchCount = stillLooking && !event.is_private ? event.others_to_destination.length : 0;
  const confirmedRiderNames = isDriverRow ? event.your_carpool?.riders.map((r) => r.family) ?? [] : [];
  // Pending invites this event still owes a decision: a rider's incoming ride
  // offers, or a driver's outstanding invites waiting on a reply — surfaced
  // here so they're visible without opening the detail sheet.
  const pendingInviteCount = isDriverRow
    ? event.pending_invite_requests.length
    : event.incoming_invites.length;
  // `Pressable`'s style-callback `hovered` flag isn't in the core RN type defs
  // (react-native-web supplies it at runtime; native ignores it) — tracked
  // via onHoverIn/onHoverOut instead, which ARE typed, so this stays type-safe
  // on every platform (a no-op on iOS/Android, since those never fire).
  const [rowHovered, setRowHovered] = useState(false);
  const [actionHovered, setActionHovered] = useState(false);
  return (
    <Pressable
      onPress={onSelect}
      onHoverIn={() => setRowHovered(true)}
      onHoverOut={() => setRowHovered(false)}
      style={[styles.eventRow, selected && styles.eventRowOn, rowHovered && styles.eventRowHover]}
    >
      <View style={{ flex: 1 }}>
        <Pressable onPress={onDetails}>
          <Text style={styles.eventTitle} numberOfLines={1}>
            {trip.role === 'driver' ? ICON_DRIVER : ICON_RIDER} {tripTitle(trip)}
          </Text>
          <Text style={styles.eventSub} numberOfLines={1}>
            {event.is_private ? '🔒' : '🌐'} {recurrenceLabel(days)}
          </Text>
          <Text style={styles.eventSub} numberOfLines={1}>{leaveLabel} {leaveLine}</Text>
          <Text style={styles.eventSub} numberOfLines={1}>{arriveLabel} {arriveLine}</Text>
          {pendingInviteCount > 0 && (
            <Text style={styles.eventPendingInvite} numberOfLines={1}>
              📨 {pendingInviteCount} pending invite{pendingInviteCount > 1 ? 's' : ''} — tap for details
            </Text>
          )}
          {/* A driver's event reads "Confirmed" regardless of riders (see
              isConfirmedEvent) — this is the one thing that DOES still need
              their attention: a rider asked and is waiting on a decision. */}
          {isDriverRow && event.pending_request_count > 0 && (
            <Text style={styles.eventPendingInvite} numberOfLines={1}>
              🙋 {event.pending_request_count} ride request{event.pending_request_count > 1 ? 's' : ''} — tap for details
            </Text>
          )}
        </Pressable>

        {/* Per-event status/action line — replaces the old side chip, so each
            row is unambiguous about its OWN state and its OWN action, instead
            of sharing one tiny corner chip (or worse, the bottom "selected"
            panel) across however many events of that role you have. Each one
            is its own little "text box" that highlights on mouse hover (web)
            so it visibly reads as something you can click. */}
        {isDriverRow ? (
          confirmedRiderNames.length > 0 ? (
            <Pressable
              onPress={onDetails}
              onHoverIn={() => setActionHovered(true)}
              onHoverOut={() => setActionHovered(false)}
              style={[styles.rowActionBox, actionHovered && styles.rowActionBoxHover]}
            >
              <Text style={styles.confirmedLine} numberOfLines={1}>
                ✓ Confirmed: {confirmedRiderNames.join(', ')}
              </Text>
            </Pressable>
          ) : null
        ) : !event.request_status || event.request_status === 'declined' ? (
          <Pressable
            onPress={onChooseDriver}
            onHoverIn={() => setActionHovered(true)}
            onHoverOut={() => setActionHovered(false)}
            style={[styles.rowActionBox, actionHovered && styles.rowActionBoxHover]}
          >
            <Text style={styles.rowActionLine}>
              {event.request_status === 'declined' ? 'Declined — find another driver ›' : 'Find a driver ›'}
            </Text>
          </Pressable>
        ) : (
          <Pressable
            onPress={onDetails}
            onHoverIn={() => setActionHovered(true)}
            onHoverOut={() => setActionHovered(false)}
            style={[styles.rowActionBox, actionHovered && styles.rowActionBoxHover]}
          >
            <Text style={styles.confirmedLine} numberOfLines={1}>
              {event.request_status === 'accepted'
                ? `✓ Riding with ${event.driver_username ?? event.your_carpool?.driver.family ?? 'your driver'}`
                : `⏳ Waiting for ${event.driver_username ?? 'the driver'} to accept`}
            </Text>
          </Pressable>
        )}

        <Pressable onPress={onDetails}>
        {(() => {
          // The orange "N pending invite(s) — tap for details" line above
          // already covers this (and, for a rider, duplicates `invite_count`
          // exactly) — showing a second "tap for details" line under it was
          // redundant.
          if (pendingInviteCount > 0) return null;
          const unread = event.chat_targets.reduce((n, t) => n + t.unread, 0);
          if (unread > 0) {
            return (
              <Text style={styles.unreadBadge}>
                💬 {unread} new message{unread === 1 ? '' : 's'} — tap for details
              </Text>
            );
          }
          if (changed > 0) {
            return <Text style={styles.changedBadge}>⚠ Itinerary changed — tap to view</Text>;
          }
          if (event.invite_count > 0) {
            return (
              <Text style={styles.inviteBadge}>
                📨 {event.invite_count} ride offer{event.invite_count === 1 ? '' : 's'} — tap for details
              </Text>
            );
          }
          if (matchCount > 0) {
            return (
              <Text style={styles.newMatchBadge}>
                👥 {matchCount} {isDriverRow ? 'rider' : 'driver'} match{matchCount === 1 ? '' : 'es'} — tap for details
              </Text>
            );
          }
          return <Text style={styles.reqDetails}>Tap for details ›</Text>;
        })()}
        </Pressable>
      </View>
      <Pressable onPress={onRemove} hitSlop={8} style={styles.removeBtn}>
        <Text style={styles.removeText}>✕</Text>
      </Pressable>
    </Pressable>
  );
}

// Timeline now lives in ./src/Timeline — shared with AddTripForm's Confirm
// screen (an invite-redeem preview needs the same per-stop ETA list before
// the event even exists yet).

/** One driver a rider is waiting on — rendered like a real event card (full
 * itinerary, ETA, and a map of the proposed route) but amber/"pending"-colored,
 * since nothing's confirmed yet. */
function PendingAskCard({
  ask,
  meId,
  myPhoto = null,
  myAvatar = null,
  onCancel,
  onChat,
}: {
  ask: OutgoingRequest;
  meId: string;
  myPhoto?: string | null;
  myAvatar?: string | null;
  onCancel: () => void;
  onChat: () => void;
}) {
  const cp = ask.preview_carpool;
  const photosById: Record<string, string | undefined> = {
    ...(myPhoto ? { [meId]: myPhoto } : {}),
    ...Object.fromEntries(ask.contacts.filter((c) => c.photo_base64).map((c) => [c.id, c.photo_base64 as string])),
  };
  const avatarsById: Record<string, string | undefined> = {
    ...(myAvatar ? { [meId]: myAvatar } : {}),
    ...Object.fromEntries(ask.contacts.filter((c) => c.avatar_emoji).map((c) => [c.id, c.avatar_emoji as string])),
  };
  return (
    <View style={styles.pendingCard}>
      <View style={styles.pendingCardHeader}>
        <Text style={styles.pendingCardName} numberOfLines={1}>
          {ICON_DRIVER} {ask.driver_username ?? 'Driver'}
        </Text>
        <Text style={styles.pendingCardBadge}>⏳ Pending</Text>
      </View>
      {cp && (
        <>
          {cp.estimated_arrival && (
            <Text style={styles.pendingCardEta}>
              If accepted: ETA {hhmmRange(cp.estimated_arrival, cp.estimated_arrival_latest)}
              {cp.total_detour_minutes != null ? ` · +${Math.round(cp.total_detour_minutes)} min detour` : ''}
            </Text>
          )}
          <View style={styles.previewMap}>
            <CarpoolMap
              trips={[cp.driver, ...cp.riders]}
              carpools={[]}
              unconfirmedCarpools={[cp]}
              meId={meId}
              selectedId={null}
              onSelect={() => {}}
              photosById={photosById}
              avatarsById={avatarsById}
              height={160}
            />
          </View>
          <Timeline timeline={cp.timeline} color="#b45309" />
        </>
      )}
      <View style={styles.pendingCardActions}>
        <Pressable onPress={onChat} hitSlop={6}>
          <Text style={styles.pendingCardChat}>💬 Message</Text>
        </Pressable>
        <Pressable onPress={onCancel} hitSlop={6}>
          <Text style={styles.askCancel}>Cancel this ask</Text>
        </Pressable>
      </View>
    </View>
  );
}

/** A driver-initiated invite this rider hasn't decided on, shown directly
 * inside their event's own detail sheet — previously the event had nothing
 * to show for this (no driver, no preview), only a badge pointing back up
 * at the "Ride requests" list, even though that's confusing once you're
 * already looking at the specific event the offer is for. */
function IncomingInviteCard({
  invite,
  meId,
  myPhoto = null,
  myAvatar = null,
  onAccept,
  onDecline,
  onChat,
}: {
  invite: OutgoingRequest;
  meId: string;
  myPhoto?: string | null;
  myAvatar?: string | null;
  onAccept: () => void;
  onDecline: () => void;
  onChat: () => void;
}) {
  const cp = invite.preview_carpool;
  // Same feasibility signal every pending-request view relies on: null means
  // this driver's car no longer has room, not just "no geometry yet."
  const doesntFit = invite.status === 'pending' && cp === null;
  const photosById: Record<string, string | undefined> = {
    ...(myPhoto ? { [meId]: myPhoto } : {}),
    ...Object.fromEntries(invite.contacts.filter((c) => c.photo_base64).map((c) => [c.id, c.photo_base64 as string])),
  };
  const avatarsById: Record<string, string | undefined> = {
    ...(myAvatar ? { [meId]: myAvatar } : {}),
    ...Object.fromEntries(invite.contacts.filter((c) => c.avatar_emoji).map((c) => [c.id, c.avatar_emoji as string])),
  };
  return (
    <View style={styles.pendingCard}>
      <View style={styles.pendingCardHeader}>
        <Text style={styles.pendingCardName} numberOfLines={1}>
          {ICON_DRIVER} {invite.driver_username ?? 'A driver'} wants to drive you
        </Text>
      </View>
      {doesntFit && <Text style={styles.reqDoesntFit}>⚠ No longer fits their car</Text>}
      {cp && (
        <>
          {cp.estimated_arrival && (
            <Text style={styles.pendingCardEta}>
              If accepted: ETA {hhmmRange(cp.estimated_arrival, cp.estimated_arrival_latest)}
              {cp.total_detour_minutes != null ? ` · +${Math.round(cp.total_detour_minutes)} min detour` : ''}
            </Text>
          )}
          <View style={styles.previewMap}>
            <CarpoolMap
              trips={[cp.driver, ...cp.riders]}
              carpools={[]}
              unconfirmedCarpools={[cp]}
              meId={meId}
              selectedId={null}
              onSelect={() => {}}
              photosById={photosById}
              avatarsById={avatarsById}
              height={160}
            />
          </View>
          <Timeline timeline={cp.timeline} color="#b45309" />
        </>
      )}
      <View style={styles.pendingCardActions}>
        <Pressable onPress={onChat} hitSlop={6}>
          <Text style={styles.pendingCardChat}>💬 Message</Text>
        </Pressable>
        <View style={{ flexDirection: 'row', gap: 16 }}>
          <Pressable onPress={onDecline} hitSlop={6}>
            <Text style={styles.askCancel}>Decline</Text>
          </Pressable>
          {!doesntFit && (
            <Pressable onPress={onAccept} hitSlop={6}>
              <Text style={styles.inviteAccept}>Accept</Text>
            </Pressable>
          )}
        </View>
      </View>
    </View>
  );
}

/** Everyone in a car — tap a name to view that person on the map, with their
 *  contact details (shown once a ride is confirmed). */
function CarMembers({
  carpool,
  meId,
  contacts,
  acceptedRequestIds,
  viewerHome = null,
  onFocus,
  onCancelRider,
}: {
  carpool: Carpool;
  meId: string | null;
  contacts: ContactOut[];
  acceptedRequestIds?: Record<string, string>; // driver only: rider event id -> request id
  viewerHome?: { lat: number; lng: number; label?: string } | null;
  onFocus: (id: string) => void;
  onCancelRider?: (requestId: string, riderName: string) => void;
}) {
  const members = [carpool.driver, ...carpool.riders];
  const byId = new Map(contacts.map((c) => [c.id, c]));
  const iAmDriver = meId === carpool.driver.id;
  const [viewing, setViewing] = useState<{ contact: ContactOut; name: string; isDriver: boolean } | null>(null);
  return (
    <View style={{ marginTop: 6 }}>
      <Text style={styles.sectionTitle}>Who's in this car</Text>
      {members.map((m) => {
        const isMe = m.id === meId;
        const isDriver = m.id === carpool.driver.id;
        const c = byId.get(m.id);
        // `m.family` is the account's USERNAME (the trip's `family` field is
        // stamped with it server-side) — show the actual full name as the
        // bold heading when we have one, with the username as a secondary
        // "@handle" line, instead of the username reading as if it WERE
        // their name.
        const name = !isMe ? fullName(c ?? { first_name: null, last_name: null }) ?? m.family : 'You';
        const showHandle = !isMe && !!fullName(c ?? { first_name: null, last_name: null });
        const contactLine = c
          ? [
              c.phone, c.email,
              isDriver && c.license ? `License ${c.license}` : null,
              isDriver ? carLine(c) : null,
              isDriver ? ratingLine(c) : null,
            ]
              .filter(Boolean)
              .join(' · ')
          : '';
        const myRequestId = acceptedRequestIds?.[m.id];
        return (
          <View key={m.id} style={styles.memberRow}>
            <Pressable
              style={{ flex: 1, flexDirection: 'row', alignItems: 'center' }}
              onPress={() => { if (!isMe && c) setViewing({ contact: c, name: m.family, isDriver }); }}
            >
              {c?.photo_base64 ? (
                <Image source={{ uri: `data:image/jpeg;base64,${c.photo_base64}` }} style={styles.memberAvatar} />
              ) : c?.avatar_emoji ? (
                <View style={[styles.memberAvatar, styles.memberAvatarEmojiWrap]}>
                  <Text style={styles.memberAvatarEmoji}>{c.avatar_emoji}</Text>
                </View>
              ) : null}
              <View style={{ flex: 1, marginRight: 8 }}>
                <Text style={styles.memberName} numberOfLines={1}>
                  {isDriver ? ICON_DRIVER : ICON_RIDER} {name}
                  {isDriver ? ' · driving' : ` · party of ${m.seats}`}
                </Text>
                {showHandle && <Text style={styles.memberHandle} numberOfLines={1}>@{m.family}</Text>}
                {!isMe && contactLine ? (
                  <Text style={styles.memberContact} numberOfLines={1}>{contactLine}</Text>
                ) : null}
                {/* Pickup address for a co-rider — the driver especially needs
                    to know where to go. Trip.origin.label is always the
                    generic "Home" server-side, so this comes from the
                    member's contact card (their profile's real home). */}
                {!isMe && !isDriver && c?.home_label ? (
                  <Text style={styles.memberContact} numberOfLines={2}>🏠 {c.home_label}</Text>
                ) : null}
              </View>
            </Pressable>
            {!isMe && !isDriver && c?.home_lat != null && c?.home_lng != null && (
              <Pressable
                onPress={() => openInMaps(c.home_lat as number, c.home_lng as number, c.home_label)}
                hitSlop={6}
                style={{ marginRight: 10 }}
              >
                <Text style={styles.memberMap}>Directions ›</Text>
              </Pressable>
            )}
            {iAmDriver && !isDriver && myRequestId && onCancelRider && (
              <Pressable onPress={() => onCancelRider(myRequestId, m.family)} hitSlop={6} style={{ marginRight: 10 }}>
                <Text style={styles.askCancel}>Remove</Text>
              </Pressable>
            )}
            <Pressable onPress={() => onFocus(m.id)} hitSlop={6}>
              <Text style={styles.memberMap}>Map ›</Text>
            </Pressable>
          </View>
        );
      })}
      <ProfileViewModal
        contact={viewing?.contact ?? null}
        displayName={viewing?.name ?? null}
        isDriver={viewing?.isDriver ?? false}
        viewerHome={viewerHome}
        onClose={() => setViewing(null)}
      />
    </View>
  );
}

/** One incoming ride request a driver can accept or decline. */
function RequestCard({
  request,
  busy,
  onRespond,
  onOpen,
}: {
  request: RequestOut;
  busy: boolean;
  onRespond: (decision: 'accept' | 'decline') => void;
  onOpen: () => void;
}) {
  const { trip, counterpart_username, added_minutes, initiated_by } = request;
  const fromDriver = initiated_by === 'driver';
  const who = counterpart_username ?? (fromDriver ? 'A driver' : 'A rider');
  // The server already computes this per pending request (`_fits_with_current`,
  // the same feasibility check now enforced at accept time) — null means
  // accepting wouldn't actually fit anymore (seats full, or a schedule
  // conflict with who's already accepted), not just "no geometry yet."
  // Surfacing that here means the user never taps Accept only to hit an
  // error that then vanishes with the row unchanged.
  const doesntFit = request.preview_carpool === null;
  return (
    <View style={styles.reqCard}>
      <Pressable style={{ flex: 1 }} onPress={onOpen}>
        <Text style={styles.reqWho} numberOfLines={1}>
          {fromDriver ? ICON_DRIVER : ICON_RIDER} {who} {fromDriver ? 'offers you a ride' : 'wants a ride'}
        </Text>
        <Text style={styles.reqMeta} numberOfLines={1}>
          to {trip.destination.label} · pickup ~{hhmm(trip.pickup.earliest)}
          {added_minutes != null ? ` · +${Math.round(added_minutes)} min` : ''}
        </Text>
        {doesntFit ? (
          <Text style={styles.reqDoesntFit}>⚠ No longer fits your current car</Text>
        ) : (
          <Text style={styles.reqDetails}>
            {request.message ? '✉ Note attached — tap for details ›' : 'Tap for details ›'}
          </Text>
        )}
      </Pressable>
      <Pressable
        onPress={() => onRespond('decline')}
        disabled={busy}
        style={[styles.reqBtn, styles.reqDecline, busy && { opacity: 0.5 }]}
      >
        <Text style={styles.reqDeclineText}>Decline</Text>
      </Pressable>
      {!doesntFit && (
        <Pressable
          onPress={() => onRespond('accept')}
          disabled={busy}
          style={[styles.reqBtn, styles.reqAccept, busy && { opacity: 0.5 }]}
        >
          <Text style={styles.reqAcceptText}>Accept</Text>
        </Pressable>
      )}
    </View>
  );
}

/** One rider this driver could include in a combined-route preview, accepted
 *  (already in the car) or pending (still deciding). */
interface PreviewMember {
  riderEventId: string;
  username: string;
  status: 'pending' | 'accepted';
  requestId: string | null; // pending members: their request, so Accept/Decline can act on it
}

/** A driver's combined-route preview for several pending/accepted riders at
 *  once. Reorder arrows sit right on each pickup stop of the itinerary; every
 *  move automatically fetches the resulting route + timeline (no separate
 *  "Preview" step). The "Save this order" button appears right below the
 *  itinerary once that auto-preview resolves feasible, every rider in it is
 *  already accepted, AND the order actually differs from what's saved. */
function MultiRiderPreview({
  owner,
  driverEventId,
  meId,
  members,
  showRoutePreview = true,
  photosById,
  avatarsById,
  onRefresh,
  onDone,
  onRespond,
  respondingId = null,
}: {
  owner: string;
  driverEventId: string;
  meId: string;
  members: PreviewMember[]; // accepted riders + pending requests for this driver event
  photosById?: Record<string, string | undefined>;
  avatarsById?: Record<string, string | undefined>;
  // False when EVERY member is already accepted — the confirmed-carpool
  // block elsewhere on this screen already shows that same route/map, so
  // rendering it again here would just be a duplicate. The itinerary (with
  // reorder arrows) + Save button below are still rendered in that case
  // (this is the only place to reorder pickups), just not a second map.
  showRoutePreview?: boolean;
  onRefresh: () => void;  // a saved reorder changed the confirmed itinerary
  onDone: () => void;     // saved successfully — close out of this event
  // Decide a pending member's request right here — the combined preview is
  // where the driver is already looking at what accepting would mean, so
  // Accept/Decline live under it instead of only behind the status box.
  onRespond?: (requestId: string, decision: 'accept' | 'decline') => void;
  respondingId?: string | null;
}) {
  const [order, setOrder] = useState<string[]>(members.map((m) => m.riderEventId));
  // The last order the caller's data actually reflects (i.e. what's really
  // saved, or the freshly-recomputed baseline after members changed) — the
  // Save button only shows once `order` drifts away from this via a manual
  // reorder tap, not just because a new pending request got appended.
  const [savedOrder, setSavedOrder] = useState<string[]>(members.map((m) => m.riderEventId));
  const [preview, setPreview] = useState<MultiPreview | null>(null);
  const [state, setState] = useState<'loading' | 'idle' | 'error'>('loading');
  const [saving, setSaving] = useState(false);
  const [done, setDone] = useState(false);

  // Keep the order in sync as members come and go (one's declined, another
  // asks) — but only touch state when the content actually changed, so a
  // parent re-render (e.g. the 8s poll) doesn't retrigger the auto-preview below.
  useEffect(() => {
    const ids = members.map((m) => m.riderEventId);
    setOrder((cur) => {
      const kept = cur.filter((id) => ids.includes(id));
      const added = ids.filter((id) => !kept.includes(id));
      const next = [...kept, ...added];
      const unchanged = next.length === cur.length && next.every((id, i) => id === cur[i]);
      if (!unchanged) setSavedOrder(next);
      return unchanged ? cur : next;
    });
  }, [members]);

  const byRiderEventId = new Map(members.map((m) => [m.riderEventId, m]));

  function move(index: number, dir: -1 | 1) {
    const next = [...order];
    const target = index + dir;
    if (target < 0 || target >= next.length) return;
    [next[index], next[target]] = [next[target], next[index]];
    setOrder(next);
  }

  // Auto-preview: fetch the combined route for the current order, on mount and
  // on every reorder — the driver just sees the result of each move directly.
  useEffect(() => {
    let alive = true;
    setState('loading');
    getMultiPreview(owner, driverEventId, order)
      .then((result) => {
        if (!alive) return;
        setPreview(result);
        setState('idle');
      })
      .catch(() => { if (alive) setState('error'); });
    return () => { alive = false; };
  }, [order, owner, driverEventId]);

  // Only an order made up ENTIRELY of already-accepted riders can be committed
  // as the real pickup order — a pending request isn't confirmed yet, so there's
  // nothing to reorder for them.
  const allAccepted = order.length > 0 && order.every((id) => byRiderEventId.get(id)?.status === 'accepted');

  async function doSave() {
    setSaving(true);
    try {
      const result = await reorderPickups(owner, driverEventId, order);
      setPreview(result);
      if (result.feasible) {
        setSavedOrder(order);
        onRefresh();
        setSaving(false);
        setDone(true);
        setTimeout(onDone, 700);
        return;
      }
    } catch {
      setState('error');
    }
    setSaving(false);
  }

  function confirmSave() {
    const etaText = preview?.carpool?.estimated_arrival
      ? `New ETA ${hhmmRange(preview.carpool.estimated_arrival, preview.carpool.estimated_arrival_latest)}.`
      : '';
    Alert.alert(
      'Change pickup order?',
      `This updates your scheduled route for everyone in the car. ${etaText}`,
      [
        { text: 'Cancel', style: 'cancel' },
        { text: 'Change it', onPress: doSave },
      ],
    );
  }

  // A single member (typically one pending request, nothing accepted yet)
  // has nothing to reorder — the up/down arrows on the itinerary below only
  // render once there's actually something to compare orders against.
  const canReorder = order.length > 1;
  // Only offer to save once the order the driver is looking at actually
  // differs from what's really saved — otherwise "Save this order" showed
  // up unconditionally the instant everyone was accepted, even with nothing
  // to save.
  const orderChanged = order.length !== savedOrder.length || order.some((id, i) => id !== savedOrder[i]);
  const pendingMembers = order
    .map((id) => byRiderEventId.get(id))
    .filter((m): m is PreviewMember => !!m && m.status === 'pending');
  const hasPending = pendingMembers.length > 0;
  return (
    <View style={{ marginTop: 16 }}>
      <Text style={styles.sectionTitle}>
        {hasPending
          ? pendingMembers.length > 1 ? 'Pending requests' : 'Pending request'
          : canReorder ? `Itinerary (${order.length} riders)` : 'Who’s in this car'}
      </Text>
      {/* Pending deciders lead the section — who's asking and the
          Accept/Decline actions come first, then what saying yes would
          actually mean (ETA, route, itinerary) below them. */}
      {onRespond && pendingMembers.map((m) => m.requestId && (
        <View key={m.requestId} style={styles.askRow}>
          <Text style={styles.askName} numberOfLines={1}>⏳ {m.username} (pending)</Text>
          <Pressable
            onPress={() => onRespond(m.requestId!, 'decline')}
            disabled={respondingId === m.requestId}
            style={[styles.reqBtn, styles.reqDecline, respondingId === m.requestId && { opacity: 0.5 }]}
          >
            <Text style={styles.reqDeclineText}>Decline</Text>
          </Pressable>
          <Pressable
            onPress={() => onRespond(m.requestId!, 'accept')}
            disabled={respondingId === m.requestId}
            style={[styles.reqBtn, styles.reqAccept, respondingId === m.requestId && { opacity: 0.5 }]}
          >
            <Text style={styles.reqAcceptText}>Accept</Text>
          </Pressable>
        </View>
      ))}
      {/* Keep showing the PREVIOUS preview (map/timeline/button) while a new
          one loads, just dimmed — collapsing it down to a bare spinner on
          every single reorder tap made the content above shrink and
          re-expand each time, which read as "the screen jumped back to the
          top" even though the scroll offset itself never actually changed. */}
      {state === 'loading' && !preview && <ActivityIndicator style={{ marginTop: 8 }} />}
      {state === 'error' && (
        <Text style={styles.previewHint}>Couldn't load the combined route. Try a different order.</Text>
      )}
      {preview && !preview.feasible && (
        <Text style={[styles.previewHint, { color: '#b91c1c' }, state === 'loading' && { opacity: 0.5 }]}>
          Not feasible: {preview.reason ?? 'no schedule fits everyone in this order'}.
        </Text>
      )}
      {preview && preview.feasible && preview.carpool && (
        <View style={state === 'loading' ? { opacity: 0.5 } : undefined}>
          {hasPending ? (
            <Text style={styles.previewHint}>
              {preview.carpool.estimated_arrival
                ? `If accepted: Combined ETA ${hhmmRange(preview.carpool.estimated_arrival, preview.carpool.estimated_arrival_latest)}`
                : 'If accepted:'}
              {preview.carpool.total_detour_minutes != null
                ? ` · +${Math.round(preview.carpool.total_detour_minutes)} min detour`
                : ''}
            </Text>
          ) : showRoutePreview && (
            <Text style={styles.previewEta}>
              {preview.carpool.estimated_arrival
                ? `Combined ETA ${hhmmRange(preview.carpool.estimated_arrival, preview.carpool.estimated_arrival_latest)}`
                : ''}
              {preview.carpool.total_detour_minutes != null
                ? ` · +${Math.round(preview.carpool.total_detour_minutes)} min detour`
                : ''}
            </Text>
          )}
          {showRoutePreview && (
            <View style={styles.previewMap}>
              <CarpoolMap
                trips={[preview.carpool.driver, ...preview.carpool.riders]}
                carpools={hasPending ? [] : [preview.carpool]}
                unconfirmedCarpools={hasPending ? [preview.carpool] : []}
                meId={meId}
                selectedId={null}
                onSelect={() => {}}
                photosById={photosById}
                avatarsById={avatarsById}
                height={200}
              />
            </View>
          )}
          <Timeline
            timeline={preview.carpool.timeline}
            color={hasPending ? '#b45309' : undefined}
            reorder={canReorder ? { count: order.length, onMove: move } : undefined}
          />
          {allAccepted && orderChanged && (
            <Pressable
              onPress={confirmSave}
              disabled={saving || done || state === 'loading'}
              style={[styles.nudgeBtn, styles.saveOrderBtnSubtle, { marginTop: 8 }, (saving || done) && { opacity: 0.7 }]}
            >
              <Text style={[styles.nudgeBtnText, styles.saveOrderBtnSubtleText]}>
                {done ? '✓ Done' : saving ? 'Saving…' : 'Save this order'}
              </Text>
            </Pressable>
          )}
        </View>
      )}
    </View>
  );
}

/** A driver's one-tap nudge to every confirmed rider — "I'm heading out
 * now," posted as a regular timestamped chat message to each of them. The
 * app shows a PLANNED schedule (the matcher's chosen feasible time), not a
 * live-confirmed one — a driver who actually leaves later than planned
 * previously had no way to tell their riders, who'd just be waiting around.
 * This doesn't predict anything or require picking a time; it's just a real
 * signal sent at the moment it's true. Re-tappable (e.g. "false start, NOW
 * I'm actually leaving") — state resets back to idle a few seconds after
 * sending rather than locking to a one-time "done".
 */
function HeadingOutNudge({
  owner,
  riders,
}: {
  owner: string;
  riders: { counterpart_owner: string | null; username: string | null }[];
}) {
  const [state, setState] = useState<'idle' | 'sending' | 'sent' | 'error'>('idle');

  useEffect(() => {
    if (state !== 'sent') return;
    const id = setTimeout(() => setState('idle'), 4000);
    return () => clearTimeout(id);
  }, [state]);

  async function send() {
    const targets = riders.filter((r): r is { counterpart_owner: string; username: string | null } => !!r.counterpart_owner);
    if (targets.length === 0) return;
    setState('sending');
    try {
      await Promise.all(targets.map((r) => sendChatMessage(owner, r.counterpart_owner, "🚗 I'm heading out now!")));
      setState('sent');
    } catch {
      setState('error');
    }
  }

  return (
    <View style={{ marginTop: 10 }}>
      <Pressable
        onPress={send}
        disabled={state === 'sending'}
        style={[styles.nudgeBtn, state === 'sent' && styles.nudgeBtnSent, state === 'sending' && { opacity: 0.6 }]}
      >
        <Text style={[styles.nudgeBtnText, state === 'sent' && styles.nudgeBtnTextSent]}>
          {state === 'sent' ? '✓ Riders notified' : state === 'sending' ? 'Sending…' : "🚗 I'm heading out"}
        </Text>
      </Pressable>
      {state === 'error' && (
        <Text style={styles.previewHint}>Couldn't notify riders — check your connection and try again.</Text>
      )}
    </View>
  );
}

/** A driver's toggle to share their live position with confirmed riders.
 *  Polls the device GPS every 15s while on and posts it to the backend; off by
 *  default (and turned off again whenever the screen unmounts) so it never runs
 *  silently in the background. */
function LiveLocationShare({ owner, driverEventId }: { owner: string; driverEventId: string }) {
  const [sharing, setSharing] = useState(false);
  const [status, setStatus] = useState<'idle' | 'denied' | 'error'>('idle');
  const [lastSentAt, setLastSentAt] = useState<string | null>(null);

  useEffect(() => {
    if (!sharing) return;
    let alive = true;
    async function tick() {
      try {
        const pos = await Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.Balanced });
        if (!alive) return;
        await postLocation(owner, driverEventId, pos.coords.latitude, pos.coords.longitude);
        setLastSentAt(new Date().toISOString());
        setStatus('idle');
      } catch {
        if (alive) setStatus('error');
      }
    }
    tick();
    const id = setInterval(tick, 15000);
    return () => { alive = false; clearInterval(id); };
  }, [sharing, owner, driverEventId]);

  async function toggle() {
    if (sharing) {
      setSharing(false);
      return;
    }
    const { status: perm } = await Location.requestForegroundPermissionsAsync();
    if (perm !== 'granted') {
      setStatus('denied');
      return;
    }
    setStatus('idle');
    setSharing(true);
  }

  return (
    <View style={{ marginTop: 12 }}>
      <Pressable onPress={toggle} style={[styles.button, sharing && styles.saveOrderBtn]}>
        <Text style={styles.buttonText}>
          {sharing ? '🚗 Sharing location — tap to stop' : 'Share my live location'}
        </Text>
      </Pressable>
      {status === 'denied' && (
        <Text style={styles.previewHint}>Location permission denied — enable it in Settings to share.</Text>
      )}
      {status === 'error' && (
        <Text style={styles.previewHint}>Couldn't get your location — retrying…</Text>
      )}
      {sharing && lastSentAt && (
        <Text style={styles.liveLocation}>Last shared {timeAgo(lastSentAt)}</Text>
      )}
    </View>
  );
}

/** A rider's 1-5 star rating of their confirmed driver. Tapping a star submits
 *  immediately (re-tapping replaces the rating, not a second one). */
function RateDriver({
  owner,
  requestId,
  driverName,
  current,
  onRefresh,
}: {
  owner: string;
  requestId: string;
  driverName: string;
  current: number | null;
  onRefresh: () => void;
}) {
  const [saving, setSaving] = useState(false);

  async function star(n: number) {
    setSaving(true);
    try {
      await rateDriver(owner, requestId, n);
      onRefresh();
    } catch {
      Alert.alert('Couldn’t save your rating', 'Please try again.');
    } finally {
      setSaving(false);
    }
  }

  return (
    <View style={{ marginTop: 12 }}>
      <Text style={styles.sectionTitle}>
        {current ? `Your rating of ${driverName}` : `Rate ${driverName}`}
      </Text>
      <View style={{ flexDirection: 'row', gap: 6, marginTop: 4 }}>
        {[1, 2, 3, 4, 5].map((n) => (
          <Pressable key={n} onPress={() => star(n)} disabled={saving} hitSlop={6}>
            <Text style={styles.star}>{current != null && n <= current ? '★' : '☆'}</Text>
          </Pressable>
        ))}
      </View>
    </View>
  );
}

/** Rider's "choose a driver" sheet. Picking a driver opens a confirm step where
 *  the rider can attach a note before the request is sent. */
function DriverPicker({
  event,
  owner,
  mode,
  candidates,
  loading,
  sendingTo,
  message,
  onMessage,
  onSend,
  onClose,
  viewerHome = null,
  myPhoto = null,
  myAvatar = null,
}: {
  event: EventOut | null;
  owner: string | null;
  mode: 'choose' | 'invite';
  candidates: CandidateDriver[];
  loading: boolean;
  sendingTo: string | null;
  message: string;
  onMessage: (s: string) => void;
  onSend: (targetEventId: string) => void;
  onClose: () => void;
  viewerHome?: { lat: number; lng: number; label?: string } | null;
  myPhoto?: string | null;
  myAvatar?: string | null;
}) {
  const [confirm, setConfirm] = useState<CandidateDriver | null>(null);
  // The chosen route enriched with real road geometry (fetched on confirm).
  const [routeCp, setRouteCp] = useState<Carpool | null>(null);
  const [routeState, setRouteState] = useState<'loading' | 'ready' | 'error'>('loading');
  const [viewing, setViewing] = useState<CandidateDriver | null>(null);
  useEffect(() => { if (!event) setConfirm(null); }, [event]);

  const invite = mode === 'invite';

  // When a candidate is picked, fetch the same preview WITH road geometry so the
  // mini-map draws the actual route instead of straight lines. In invite mode the
  // candidate's id holds the RIDER event; the driver side is this event. We hold
  // the map back until this resolves so the user never sees a straight-line draft.
  useEffect(() => {
    setRouteCp(null);
    setRouteState('loading');
    if (!confirm || !event || !owner) return;
    const riderEventId = invite ? confirm.driver_event_id : event.id;
    const driverEventId = invite ? event.id : confirm.driver_event_id;
    let alive = true;
    getPreviewRoute(owner, riderEventId, driverEventId)
      .then((c) => {
        if (!alive) return;
        setRouteCp(c.preview_carpool ?? null);
        setRouteState(c.preview_carpool?.route_geometry?.length ? 'ready' : 'error');
      })
      .catch(() => { if (alive) setRouteState('error'); });
    return () => { alive = false; };
  }, [confirm, event, owner, invite]);

  if (!event) return null;

  const personIcon = invite ? ICON_RIDER : ICON_DRIVER;
  const listTitle = invite ? 'Find riders to invite' : 'Find a driver';
  // Tapping a row doesn't send anything yet — it opens the confirm step
  // (route preview, contact card, optional note) where "Send invitation"/
  // "Send request" is the actual send action. "Invite"/"Request" on the row
  // itself read as if tapping it already did something.
  const rowActionVerb = 'View more';
  const close = () => { setConfirm(null); onClose(); };

  return (
    <Modal visible animationType="slide" transparent onRequestClose={close}>
      <View style={styles.modalBackdrop}>
        <Pressable style={{ flex: 1 }} onPress={close} />
        <View style={styles.modalSheet}>
          <View style={styles.handleRow}>
            <Text style={styles.modalTitle} numberOfLines={1}>
              {confirm ? (invite ? 'Send invitation' : 'Send request') : listTitle}
            </Text>
            <Pressable onPress={confirm ? () => setConfirm(null) : close} hitSlop={10}>
              <Text style={styles.close}>{confirm ? 'Back' : 'Close'}</Text>
            </Pressable>
          </View>

          {confirm ? (() => {
            const confirmPhotos: Record<string, string | undefined> = {
              ...Object.fromEntries(confirm.contacts.filter((c) => c.photo_base64).map((c) => [c.id, c.photo_base64 as string])),
              ...(confirm.contact?.photo_base64 ? { [confirm.driver_event_id]: confirm.contact.photo_base64 } : {}),
              ...(myPhoto ? { [event.trip.id]: myPhoto } : {}),
            };
            const confirmAvatars: Record<string, string | undefined> = {
              ...Object.fromEntries(confirm.contacts.filter((c) => c.avatar_emoji).map((c) => [c.id, c.avatar_emoji as string])),
              ...(confirm.contact?.avatar_emoji ? { [confirm.driver_event_id]: confirm.contact.avatar_emoji } : {}),
              ...(myAvatar ? { [event.trip.id]: myAvatar } : {}),
            };
            return (
            <ScrollView contentContainerStyle={{ paddingBottom: 24 }}>
              {/* Same compact-card language as Confirm/invite-preview
                  screens — plain name, no avatar/role icon clutter here
                  (the map below already shows who's who). */}
              <View style={styles.tripSummaryCard}>
                <Pressable onPress={() => setViewing(confirm)}>
                  <Text style={styles.tripSummaryTitle}>
                    {fullName(confirm.contact ?? { first_name: null, last_name: null }) ?? confirm.driver_username ?? 'Person'} ›
                  </Text>
                </Pressable>
                <Text style={styles.tripSummaryLine}>
                  {confirm.added_minutes != null ? `+${Math.round(confirm.added_minutes)} min detour` : ''}
                  {confirm.preview_carpool?.estimated_arrival
                    ? ` · ETA ${hhmm(confirm.preview_carpool.estimated_arrival)}`
                    : ''}
                </Text>
              </View>
              {confirm.preview_carpool && (
                <>
                  <Text style={styles.sectionTitle}>
                    {invite ? 'Route if they accept your invite' : 'Your route if they accept'}
                  </Text>
                  {routeState === 'loading' ? (
                    <View style={[styles.previewMap, styles.previewLoading]}>
                      <ActivityIndicator />
                      <Text style={styles.previewHint}>Drawing route…</Text>
                    </View>
                  ) : (
                    <>
                      <View style={styles.previewMap}>
                        <CarpoolMap
                          trips={[
                            (routeCp ?? confirm.preview_carpool).driver,
                            ...(routeCp ?? confirm.preview_carpool).riders,
                          ]}
                          carpools={[routeCp ?? confirm.preview_carpool]}
                          meId={event.trip.id}
                          selectedId={null}
                          onSelect={() => {}}
                          photosById={confirmPhotos}
                          avatarsById={confirmAvatars}
                          height={200}
                        />
                      </View>
                      {routeState === 'error' && (
                        <Text style={styles.previewHint}>
                          Showing a straight-line estimate (road routing unavailable —
                          is the backend restarted and online?).
                        </Text>
                      )}
                    </>
                  )}
                  <Timeline timeline={confirm.preview_carpool.timeline} />
                </>
              )}
              <Text style={[styles.sectionTitle, { marginTop: 12 }]}>Add a note (optional)</Text>
              <TextInput
                style={styles.msgInput}
                placeholder={`Message to ${confirm.driver_username ?? 'them'}…`}
                value={message}
                onChangeText={onMessage}
                multiline
              />
              <Pressable
                onPress={() => onSend(confirm.driver_event_id)}
                disabled={sendingTo !== null}
                style={[styles.addBtnLike, sendingTo !== null && { opacity: 0.5 }]}
              >
                <Text style={styles.buttonText}>
                  {sendingTo === confirm.driver_event_id ? 'Sending…' : (invite ? 'Send invitation' : 'Send request')}
                </Text>
              </Pressable>
            </ScrollView>
            );
          })() : (
            <>
              <Text style={styles.pickerSub}>
                To {event.trip.destination.label} · {invite ? 'riders' : 'drivers'} going your way, least detour first.
              </Text>
              <ScrollView contentContainerStyle={{ paddingBottom: 24 }}>
                {loading ? (
                  <ActivityIndicator style={{ marginTop: 20 }} />
                ) : candidates.length === 0 ? (
                  <Text style={styles.pickerEmpty}>
                    No {invite ? 'riders' : 'drivers'} are heading your way yet. Check back later.
                  </Text>
                ) : (
                  candidates.map((c) => {
                    const cp = c.preview_carpool;
                    const rating = !invite && c.contact ? ratingLine(c.contact) : null;
                    return (
                      <View key={c.driver_event_id} style={styles.candRow}>
                        <Pressable style={{ flex: 1 }} onPress={() => setViewing(c)}>
                          <Text style={styles.candName} numberOfLines={1}>
                            {personIcon} {c.driver_username ?? 'Person'}
                          </Text>
                          <Text style={styles.candMeta} numberOfLines={1}>
                            {c.added_minutes != null ? `+${Math.round(c.added_minutes)} min detour` : ''}
                            {cp?.estimated_arrival ? ` · ETA ${hhmm(cp.estimated_arrival)}` : ''}
                            {cp && cp.riders.length > 1 ? ` · ${cp.riders.length - 1} other rider` : ''}
                            {rating ? ` · ${rating}` : ''}
                          </Text>
                        </Pressable>
                        <Pressable
                          onPress={() => { onMessage(''); setConfirm(c); }}
                          style={[styles.reqBtn, styles.reqAccept]}
                        >
                          <Text style={styles.reqAcceptText}>{rowActionVerb}</Text>
                        </Pressable>
                      </View>
                    );
                  })
                )}
              </ScrollView>
            </>
          )}
        </View>
      </View>
      <ProfileViewModal
        contact={viewing?.contact ?? null}
        displayName={viewing?.driver_username ?? null}
        isDriver={!invite}
        viewerHome={viewerHome}
        onClose={() => setViewing(null)}
      />
    </Modal>
  );
}

/** Either a rider's own accepted ride, or (driver side) one specific accepted
 * rider — both back out the same way now: cancel an accepted request, with
 * an optional note to the other party. */
export interface CancelTarget {
  requestId: string;
  counterpartName: string;  // who the note/notice goes to
  body: string;             // explanatory copy, since the two cases read differently
}

/** Confirm cancelling a ride, with an optional note to the other party. */
function CancelModal({
  target,
  busy,
  message,
  onMessage,
  onConfirm,
  onClose,
}: {
  target: CancelTarget | null;
  busy: boolean;
  message: string;
  onMessage: (s: string) => void;
  onConfirm: () => void;
  onClose: () => void;
}) {
  if (!target) return null;
  return (
    <Modal visible animationType="fade" transparent onRequestClose={onClose}>
      <View style={styles.centerBackdrop}>
        <View style={styles.confirmCard}>
          <Text style={styles.confirmTitle}>Cancel this ride?</Text>
          <Text style={styles.confirmBody}>{target.body}</Text>
          <TextInput
            style={styles.msgInput}
            placeholder={`Note to ${target.counterpartName} (optional)…`}
            value={message}
            onChangeText={onMessage}
            multiline
          />
          <View style={styles.modalBtnRow}>
            <Pressable onPress={onClose} disabled={busy} style={[styles.reqBtn, styles.reqDecline, { flex: 1 }]}>
              <Text style={styles.reqDeclineText}>Keep ride</Text>
            </Pressable>
            <Pressable onPress={onConfirm} disabled={busy} style={[styles.reqBtn, styles.cancelBtn, { flex: 1 }]}>
              <Text style={styles.cancelBtnText}>{busy ? '…' : 'Yes, cancel'}</Text>
            </Pressable>
          </View>
        </View>
      </View>
    </Modal>
  );
}

/** Past one-time events — their window has already passed, so they're moved
 * out of the main "Your events" list (which is for things still ahead of
 * you) into this read-only history, reachable via the "📜 N past events"
 * link. Still deletable, same as any other event. */
function PastEventsModal({
  visible,
  events,
  onRemove,
  onRemoveAll,
  onClose,
}: {
  visible: boolean;
  events: EventOut[];
  onRemove: (id: string) => void;
  onRemoveAll: () => void;
  onClose: () => void;
}) {
  const sorted = [...events].sort((a, b) => b.trip.pickup.earliest.localeCompare(a.trip.pickup.earliest));
  return (
    <Modal visible={visible} animationType="slide" onRequestClose={onClose}>
      <View style={styles.historyScreen}>
        <View style={styles.handleRow}>
          <Text style={styles.historyTitle}>📜 Past events</Text>
          <Pressable onPress={onClose} hitSlop={10}>
            <Text style={styles.close}>Close</Text>
          </Pressable>
        </View>
        {sorted.length > 0 && (
          <Pressable onPress={onRemoveAll} hitSlop={6} style={styles.deleteAllBtn}>
            <Text style={styles.pastEventDelete}>Delete all</Text>
          </Pressable>
        )}
        <ScrollView contentContainerStyle={{ paddingBottom: 24 }}>
          {sorted.length === 0 ? (
            <Text style={styles.emptyBody}>No past events.</Text>
          ) : (
            sorted.map((e) => (
              <View key={e.id} style={styles.pastEventRow}>
                <View style={{ flex: 1 }}>
                  <Text style={styles.pastEventTitle} numberOfLines={1}>
                    {e.trip.role === 'driver' ? ICON_DRIVER : ICON_RIDER} {tripTitle(e.trip)}
                  </Text>
                  <Text style={styles.pastEventSub}>
                    {dateLabel(e.trip.pickup.earliest)} · leave {hhmm(e.trip.pickup.earliest)}
                  </Text>
                </View>
                <Pressable onPress={() => onRemove(e.id)} hitSlop={8}>
                  <Text style={styles.pastEventDelete}>Delete</Text>
                </Pressable>
              </View>
            ))
          )}
        </ScrollView>
      </View>
    </Modal>
  );
}

/** A simple centered, dismissible message — for one-line confirmations like
 * "Ride accepted!" where the native `Alert.alert` reads oddly left-aligned
 * with no way to center it (RN gives no styling hooks for the OS dialog). */
function InfoModal({ message, onClose }: { message: string | null; onClose: () => void }) {
  if (!message) return null;
  return (
    <Modal visible animationType="fade" transparent onRequestClose={onClose}>
      <View style={styles.centerBackdrop}>
        <Pressable style={{ flex: 1, position: 'absolute', inset: 0 }} onPress={onClose} />
        <View style={styles.confirmCard}>
          <Text style={[styles.confirmTitle, { textAlign: 'center' }]}>{message}</Text>
          <Pressable onPress={onClose} style={[styles.addBtnLike, { marginTop: 16 }]}>
            <Text style={styles.buttonText}>OK</Text>
          </Pressable>
        </View>
      </View>
    </Modal>
  );
}

/** "Have an invite code?" — look up a driver's code (without redeeming it
 * yet) and show what it's FOR, then hand off to a fresh, prefilled rider
 * event instead of guessing which of the redeemer's existing events applies.
 * Destination/time/recurrence/visibility all come straight from the driver's
 * trip, so the new event is GUARANTEED to match — no ambiguity. */
function RedeemInviteModal({
  visible,
  code,
  preview,
  loading,
  error,
  onCode,
  onContinue,
  onClose,
}: {
  visible: boolean;
  code: string;
  preview: InvitePreview | null;
  loading: boolean;
  error: string | null;
  onCode: (s: string) => void;
  onContinue: () => void;
  onClose: () => void;
}) {
  return (
    <Modal visible={visible} animationType="fade" transparent onRequestClose={onClose}>
      <View style={styles.centerBackdrop}>
        <View style={styles.confirmCard}>
          <Text style={styles.confirmTitle}>Have an invite code?</Text>
          <Text style={styles.confirmBody}>Enter the driver's code they shared with you.</Text>
          <TextInput
            style={[styles.msgInput, { textTransform: 'uppercase' }]}
            placeholder="e.g. AB23CD"
            value={code}
            onChangeText={onCode}
            autoCapitalize="characters"
            autoCorrect={false}
            maxLength={6}
          />
          {loading && <Text style={styles.confirmBody}>Looking up that code…</Text>}
          {preview && (() => {
            const previewPhotos: Record<string, string | undefined> = Object.fromEntries(
              preview.contacts.filter((c) => c.photo_base64).map((c) => [c.id, c.photo_base64 as string]),
            );
            const previewAvatars: Record<string, string | undefined> = Object.fromEntries(
              preview.contacts.filter((c) => c.avatar_emoji).map((c) => [c.id, c.avatar_emoji as string]),
            );
            return (
              <View style={styles.invitePreviewCard}>
                {preview.trip.title?.trim() && (
                  <Text style={styles.invitePreviewTitle} numberOfLines={1}>{preview.trip.title}</Text>
                )}
                <Text style={styles.invitePreviewLine}>
                  {ICON_DRIVER} {preview.driver_username ?? 'A driver'} · {preview.is_private ? '🔒 Private' : '🌐 Public'}
                </Text>
                <Text style={styles.invitePreviewLine}>{ICON_DEST} {preview.trip.destination.label}</Text>
                {preview.preview_carpool ? (
                  <>
                    <Text style={styles.invitePreviewLine}>
                      {ICON_RIDER} Already in the car: {preview.preview_carpool.riders.map((r) => r.family).join(', ')}
                    </Text>
                    <View style={styles.invitePreviewMap}>
                      <CarpoolMap
                        trips={[preview.preview_carpool.driver, ...preview.preview_carpool.riders]}
                        carpools={[]}
                        previewCarpools={[preview.preview_carpool]}
                        photosById={previewPhotos}
                        avatarsById={previewAvatars}
                        selectedId={null}
                        onSelect={() => {}}
                        height={160}
                      />
                    </View>
                    <Timeline timeline={preview.preview_carpool.timeline} color={PREVIEW_ROUTE} />
                  </>
                ) : (
                  <>
                    <View style={styles.invitePreviewMap}>
                      <CarpoolMap
                        trips={[preview.trip]}
                        carpools={[]}
                        previewRoutes={[{ trip: preview.trip, geometry: preview.solo_route?.geometry ?? null }]}
                        photosById={previewPhotos}
                        avatarsById={previewAvatars}
                        selectedId={null}
                        onSelect={() => {}}
                        height={160}
                      />
                    </View>
                    {preview.solo_route?.duration_minutes != null && (
                      <Text style={styles.invitePreviewLine}>
                        🚗 ~{Math.round(preview.solo_route.duration_minutes)} min drive — the actual route once you
                        add your home comes next.
                      </Text>
                    )}
                  </>
                )}
                {preview.seats_available <= 0 ? (
                  <Text style={[styles.invitePreviewHint, { color: '#b91c1c' }]}>
                    🚫 This car is full — every seat is already taken, so there's no room to join
                    right now. Ask the driver, or find another ride.
                  </Text>
                ) : (
                  <Text style={styles.invitePreviewHint}>
                    {preview.seats_available} seat{preview.seats_available === 1 ? '' : 's'} left.
                    Continuing creates a new rider event matching this trip exactly — you'll just add
                    your home address. It's auto-confirmed, no waiting for an accept.
                  </Text>
                )}
              </View>
            );
          })()}
          {error && <Text style={styles.errorText}>{error}</Text>}
          <View style={styles.modalBtnRow}>
            <Pressable onPress={onClose} style={[styles.reqBtn, styles.reqDecline, { flex: 1 }]}>
              <Text style={styles.reqDeclineText}>Cancel</Text>
            </Pressable>
            <Pressable
              onPress={onContinue}
              disabled={!preview || preview.seats_available <= 0}
              style={[styles.reqBtn, styles.reqAccept, { flex: 1 }, (!preview || preview.seats_available <= 0) && { opacity: 0.5 }]}
            >
              <Text style={styles.reqAcceptText}>{preview && preview.seats_available <= 0 ? 'Car full' : 'Continue'}</Text>
            </Pressable>
          </View>
        </View>
      </View>
    </Modal>
  );
}

type Detail =
  | { kind: 'request'; request: RequestOut }
  | { kind: 'event'; event: EventOut };

/** Full-detail bottom sheet for a ride request or one of your events. */
function DetailModal({
  detail,
  meId,
  owner,
  pendingRequests,
  respondingId,
  onRespond,
  onFocus,
  onChoose,
  onCancel,
  onCancelAllRiders,
  onCancelRequest,
  onCancelMember,
  onChat,
  onInvite,
  onEdit,
  onOpenRequest,
  onRefresh,
  onClose,
  viewerHome = null,
  myPhoto = null,
  myAvatar = null,
}: {
  detail: Detail | null;
  meId: string | null;
  owner: string | null;
  pendingRequests: RequestOut[]; // all of mine, addressed to my driver events
  respondingId: string | null;
  onRespond: (requestId: string, decision: 'accept' | 'decline') => void;
  onFocus: (id: string) => void;
  onChoose: (event: EventOut) => void;
  onCancel: (event: EventOut) => void;
  // Driver's whole-ride cancel — symmetric to `onCancel`, which is rider-only.
  onCancelAllRiders: (event: EventOut) => void;
  onCancelRequest: (requestId: string) => void;
  onCancelMember: (requestId: string, riderName: string) => void;
  onChat: (counterpartOwner: string, title: string) => void;
  onInvite: (event: EventOut) => void;
  onEdit: (event: EventOut) => void;
  onOpenRequest: (request: RequestOut) => void; // driver: view a specific pending request's own detail
  onRefresh: () => void; // a reorder or a rating was saved — refresh events
  onClose: () => void;
  viewerHome?: { lat: number; lng: number; label?: string } | null;
  // Your own profile photo, for the map's "You" pin — already in hand
  // client-side (loaded once with the profile), no extra fetch.
  myPhoto?: string | null;
  myAvatar?: string | null;
}) {
  if (!detail) return null;

  const isReq = detail.kind === 'request';
  const trip = isReq ? detail.request.trip : detail.event.trip;
  const title = isReq
    ? detail.request.initiated_by === 'driver'
      ? `Ride offer from ${detail.request.counterpart_username ?? 'a driver'}`
      : `Request from ${detail.request.counterpart_username ?? 'a rider'}`
    : `${trip.role === 'driver' ? ICON_DRIVER : ICON_RIDER} ${tripTitle(trip)}`;
  // For the standalone request-detail view: `detail.request.trip` is the
  // COUNTERPART's trip (see RequestOut's doc comment), so `trip.id` already
  // keys THEM — this derives the other one (mine) from whichever of
  // rider/driver event id isn't theirs. Used both for the preview map's
  // `meId` (highlighting MY pin as "You") and to key each side's photo/avatar.
  const myEventIdInRequest = isReq
    ? (detail.request.rider_event_id === trip.id ? detail.request.driver_event_id : detail.request.rider_event_id)
    : null;
  const reqPhotosById: Record<string, string | undefined> = isReq
    ? {
        ...(myEventIdInRequest && myPhoto ? { [myEventIdInRequest]: myPhoto } : {}),
        ...(detail.request.contact?.photo_base64 ? { [trip.id]: detail.request.contact.photo_base64 } : {}),
      }
    : {};
  const reqAvatarsById: Record<string, string | undefined> = isReq
    ? {
        ...(myEventIdInRequest && myAvatar ? { [myEventIdInRequest]: myAvatar } : {}),
        ...(detail.request.contact?.avatar_emoji ? { [trip.id]: detail.request.contact.avatar_emoji } : {}),
      }
    : {};

  return (
    <Modal visible animationType="slide" transparent onRequestClose={onClose}>
      <View style={styles.modalBackdrop}>
        <Pressable style={{ flex: 1 }} onPress={onClose} />
        <View style={styles.modalSheet}>
          <View style={styles.handleRow}>
            <Text style={styles.modalTitle} numberOfLines={1}>{title}</Text>
            <Pressable onPress={onClose} hitSlop={10}>
              <Text style={styles.close}>Close</Text>
            </Pressable>
          </View>
          <ScrollView contentContainerStyle={{ paddingBottom: 24 }}>
            {/* Shared trip facts — same compact-card language as the
                Confirm/invite-preview screens, instead of a long list of
                individual label/value rows. */}
            <View style={styles.tripSummaryCard}>
              {!isReq && <Text style={styles.tripSummaryLine}>🏠 From: {viewerHome?.label ?? 'Home'}</Text>}
              <Text style={styles.tripSummaryLine}>{ICON_DEST} {trip.destination.label ?? '—'}</Text>
              {!isReq && (
                <Text style={styles.tripSummaryLine}>
                  📅 {detail.event.days.length === 0
                    ? dateLabel(trip.pickup.earliest)
                    : nextOccurrenceLabel(detail.event.days)}
                  {' · '}{recurrenceLabel(detail.event.days)}
                </Text>
              )}
              <Text style={styles.tripSummaryLine}>
                {trip.role === 'driver' ? 'Departs' : 'Pickup'} {windowStr(trip.pickup)} · Arrive by {hhmm(trip.arrival.latest)}
              </Text>
              <Text style={styles.tripSummaryLine}>
                {trip.role === 'driver' ? 'Seats for others' : 'Party size'}: {trip.seats}
              </Text>
            </View>

            {isReq ? (
              <>
                {detail.request.contact &&
                (detail.request.contact.phone || detail.request.contact.email || fullName(detail.request.contact)) ? (
                  <DetailRow
                    label="Contact"
                    value={[
                      fullName(detail.request.contact), detail.request.contact.phone, detail.request.contact.email,
                      trip.role === 'driver' ? carLine(detail.request.contact) : null,
                      trip.role === 'driver' ? ratingLine(detail.request.contact) : null,
                    ]
                      .filter(Boolean)
                      .join(' · ')}
                  />
                ) : null}
                {detail.request.message ? (
                  <View style={styles.msgBox}>
                    <Text style={styles.msgFrom}>Note from {detail.request.rider_username ?? 'rider'}</Text>
                    <Text style={styles.msgText}>“{detail.request.message}”</Text>
                  </View>
                ) : null}
                {detail.request.added_minutes != null && (
                  <View style={styles.addedBox}>
                    <Text style={styles.addedText}>
                      Accepting adds +{Math.round(detail.request.added_minutes)} min to your route
                    </Text>
                  </View>
                )}
                {detail.request.preview_carpool && (
                  <>
                    <Text style={styles.sectionTitle}>Your route if you accept</Text>
                    {detail.request.preview_carpool.estimated_arrival && (
                      <Text style={styles.previewEta}>
                        New ETA {hhmmRange(
                          detail.request.preview_carpool.estimated_arrival,
                          detail.request.preview_carpool.estimated_arrival_latest,
                        )}
                      </Text>
                    )}
                    <View style={styles.previewMap}>
                      <CarpoolMap
                        trips={[detail.request.preview_carpool.driver, ...detail.request.preview_carpool.riders]}
                        carpools={[detail.request.preview_carpool]}
                        meId={myEventIdInRequest}
                        selectedId={null}
                        onSelect={() => {}}
                        photosById={reqPhotosById}
                        avatarsById={reqAvatarsById}
                        height={180}
                      />
                    </View>
                    <Timeline timeline={detail.request.preview_carpool.timeline} />
                  </>
                )}
                <Pressable
                  onPress={() => detail.request.counterpart_owner
                    && onChat(detail.request.counterpart_owner, detail.request.counterpart_username ?? 'Them')}
                  style={[styles.chatBtn, { marginTop: 12 }]}
                >
                  <Text style={styles.chatBtnText}>
                    💬 Message {detail.request.counterpart_username ?? 'them'}
                  </Text>
                </Pressable>
                {detail.request.preview_carpool === null && (
                  <Text style={styles.reqDoesntFit}>⚠ No longer fits your current car</Text>
                )}
                <View style={styles.modalBtnRow}>
                  <Pressable
                    onPress={() => onRespond(detail.request.id, 'decline')}
                    disabled={respondingId === detail.request.id}
                    style={[styles.reqBtn, styles.reqDecline, { flex: 1 }]}
                  >
                    <Text style={styles.reqDeclineText}>Decline</Text>
                  </Pressable>
                  {detail.request.preview_carpool !== null && (
                    <Pressable
                      onPress={() => onRespond(detail.request.id, 'accept')}
                      disabled={respondingId === detail.request.id}
                      style={[styles.reqBtn, styles.reqAccept, { flex: 1 }]}
                    >
                      <Text style={styles.reqAcceptText}>Accept</Text>
                    </Pressable>
                  )}
                </View>
              </>
            ) : (
              <EventDetailBody
                event={detail.event}
                meId={meId}
                owner={owner}
                pendingRequests={pendingRequests.filter((r) => r.driver_event_id === detail.event.id)}
                onFocus={onFocus}
                onChoose={() => onChoose(detail.event)}
                onCancel={() => onCancel(detail.event)}
                onCancelAllRiders={() => onCancelAllRiders(detail.event)}
                onCancelRequest={onCancelRequest}
                onCancelMember={onCancelMember}
                onChat={onChat}
                onRefresh={onRefresh}
                onDone={onClose}
                onInvite={() => onInvite(detail.event)}
                onEdit={() => onEdit(detail.event)}
                onOpenRequest={onOpenRequest}
                onRespondInvite={onRespond}
                respondingId={respondingId}
                viewerHome={viewerHome}
                myPhoto={myPhoto}
                myAvatar={myAvatar}
              />
            )}
          </ScrollView>
        </View>
      </View>
    </Modal>
  );
}

function DetailRow({ label, value }: { label: string; value: string }) {
  return (
    <View style={styles.detailRow}>
      <Text style={styles.detailLabel}>{label}</Text>
      <Text style={styles.detailValue} numberOfLines={2}>{value}</Text>
    </View>
  );
}

/** The body of an event's detail: its status, timeline and who's in the car. */
/** A DRIVER event's shareable invite code, with a one-tap share sheet (text/
 * email/etc.) — only drivers share codes (a rider has nothing to "join").
 * Whoever receives it redeems it via "Have an invite code?" on the main
 * screen to send a normal ride request straight to this event. Shows a
 * "✓ Redeemed by X" line once someone has actually used it. */
function InviteCodeShare({
  code,
  isPrivate,
  redeemedBy,
}: {
  code: string;
  isPrivate: boolean;
  redeemedBy: string[];
}) {
  const [copied, setCopied] = useState(false);
  async function share() {
    try {
      await Share.share({
        message: `Join my carpool on Carpool! Open the app, tap "Have an invite code?", and enter: ${code}\n\n(I'll be driving.)`,
      });
    } catch {
      /* user dismissed the share sheet — nothing to do */
    }
  }
  async function copy() {
    await Clipboard.setStringAsync(code);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  }
  return (
    <View style={styles.inviteBox}>
      <Text style={styles.inviteBoxLabel}>{isPrivate ? '🔒 Private — invite code' : '🌐 Invite code'}</Text>
      <View style={styles.inviteBoxRow}>
        <Text style={styles.inviteBoxCode}>{code}</Text>
        <View style={{ flexDirection: 'row', gap: 8 }}>
          <Pressable onPress={copy} style={styles.inviteBoxCopyBtn}>
            <Text style={styles.inviteBoxCopyText}>{copied ? 'Copied ✓' : 'Copy'}</Text>
          </Pressable>
          <Pressable onPress={share} style={styles.inviteBoxShareBtn}>
            <Text style={styles.inviteBoxShareText}>Share</Text>
          </Pressable>
        </View>
      </View>
      {redeemedBy.length > 0 && (
        <Text style={styles.inviteRedeemed}>
          ✓ Redeemed by {redeemedBy.join(', ')}
        </Text>
      )}
    </View>
  );
}

function EventDetailBody({
  event,
  meId,
  owner,
  pendingRequests,
  onFocus,
  onChoose,
  onCancel,
  onCancelAllRiders,
  onCancelRequest,
  onCancelMember,
  onChat,
  onInvite,
  onEdit,
  onOpenRequest,
  onRespondInvite,
  respondingId = null,
  onRefresh,
  onDone,
  viewerHome = null,
  myPhoto = null,
  myAvatar = null,
}: {
  event: EventOut;
  meId: string | null;
  owner: string | null;
  pendingRequests: RequestOut[]; // pending requests addressed to THIS driver event
  onFocus: (id: string) => void;
  onChoose: () => void;
  onCancel: () => void;
  onCancelAllRiders: () => void; // driver: whole-ride cancel, every accepted rider at once
  onCancelRequest: (requestId: string) => void;
  onCancelMember: (requestId: string, riderName: string) => void; // driver: drop ONE accepted rider
  onChat: (counterpartOwner: string, title: string) => void;
  onInvite: () => void;
  onEdit: () => void;
  onOpenRequest: (request: RequestOut) => void; // driver: view a specific pending request's own detail
  // Decide ANY request touching this event — a rider deciding a driver's
  // invite, or a driver deciding a rider's ask (both go through the same
  // respond endpoint; the name predates the second use).
  onRespondInvite: (requestId: string, decision: 'accept' | 'decline') => void;
  respondingId?: string | null;
  onRefresh: () => void;
  onDone: () => void; // a save+confirm action finished — close out of this event
  viewerHome?: { lat: number; lng: number; label?: string } | null;
  myPhoto?: string | null;
  myAvatar?: string | null;
}) {
  const cp = event.your_carpool;
  // Real photos for the map's people pins, where we already have them client-
  // side — your own (just loaded with the profile), confirmed car-mates'
  // (already fetched as part of this event's contacts), and anyone with a
  // pending request to/from THIS driver event (their contact card is sent
  // along with the request itself — see `_contact_for_trip` — even before
  // either side has accepted). No extra network cost either way.
  const photosById: Record<string, string | undefined> = {
    ...(meId && myPhoto ? { [meId]: myPhoto } : {}),
    ...Object.fromEntries(event.contacts.filter((c) => c.photo_base64).map((c) => [c.id, c.photo_base64 as string])),
    ...Object.fromEntries(
      pendingRequests.filter((r) => r.contact?.photo_base64).map((r) => [r.rider_event_id, r.contact!.photo_base64 as string]),
    ),
  };
  // Same idea, one tier down — a chosen avatar emoji for anyone with no real
  // photo on hand (a real photo always wins; see CarpoolMap's personBadge).
  const avatarsById: Record<string, string | undefined> = {
    ...(meId && myAvatar ? { [meId]: myAvatar } : {}),
    ...Object.fromEntries(event.contacts.filter((c) => c.avatar_emoji).map((c) => [c.id, c.avatar_emoji as string])),
    ...Object.fromEntries(
      pendingRequests.filter((r) => r.contact?.avatar_emoji).map((r) => [r.rider_event_id, r.contact!.avatar_emoji as string]),
    ),
  };
  const status = statusOf(event);
  const isRider = event.trip.role === 'rider';
  const isDriver = event.trip.role === 'driver';
  // Once every seat is taken, inviting more riders isn't just unhelpful —
  // it's misleading (the code would just fail to fit anyone new). Hide the
  // invite code and "find riders" link in that case instead of showing
  // actions that don't actually lead anywhere.
  const seatsFull = isDriver && (cp?.riders.length ?? 0) >= event.trip.seats;
  const confirmed = !!cp && (!isRider || event.request_status === 'accepted');
  // A rider may pick a driver any time before one accepts (so they can ask more).
  const canChoose = isRider && event.request_status !== 'accepted';
  // The note-based "cancel ride" applies to a confirmed ride; pending asks each
  // get their own quick cancel in the list below.
  const canCancel = isRider && event.request_status === 'accepted';
  // Driver's symmetric whole-ride cancel — every accepted rider at once
  // (per-rider removal already exists in the members list below; this is
  // for "I need to cancel driving entirely," not "drop just one person").
  // A driver's own ride is real and cancellable regardless of riders — don't
  // require an accepted rider to exist just to let the driver back out of
  // driving at all (see `cancelAllRiders`, which handles the 0-rider case by
  // removing the event outright instead of dropping riders that don't exist).
  const canCancelAllRiders = isDriver;
  // "Mark ride as done" — only for a ONE-TIME ride (a recurring event has no
  // single ride to be "done" with; it repeats). A driver's own drive is real
  // and can be marked done regardless of riders OR any still-undecided
  // pending request — "did I actually drive today" has nothing to do with
  // whether someone else's ask is still awaiting a decision. (That's a
  // DIFFERENT question, which is what `isConfirmedEvent`/the status badge
  // above is for — don't reuse it here, it's too strict for this purpose.)
  const canMarkDone = (isDriver || event.request_status === 'accepted')
    && event.days.length === 0 && !event.completed_early;
  const [markingDone, setMarkingDone] = useState(false);
  async function doMarkDone() {
    if (!owner) return;
    setMarkingDone(true);
    try {
      await markEventCompleted(owner, event.id);
      onRefresh();
      onDone();
    } catch (e) {
      setMarkingDone(false);
    }
  }
  function markDone() {
    Alert.alert(
      'Mark this ride as done?',
      "This moves it into your own History. It doesn't cancel anything or affect anyone else in the car.",
      [
        { text: 'Not yet', style: 'cancel' },
        { text: 'Mark as done', onPress: doMarkDone },
      ],
    );
  }
  const pendingAsks = event.outgoing_requests.filter((o) => o.status === 'pending');
  // Driver's reorder/preview list: riders already in the car PLUS anyone still
  // pending a decision — so they can compare orders before (or instead of)
  // accepting, not just among the undecided.
  //
  // `cp.riders` and `pendingRequests` come from two separately-refreshed
  // pieces of state (this event's own snapshot vs. the shared `incoming`
  // list) — right after accepting someone, a stale in-flight poll that
  // started before the accept can resolve afterward and briefly re-add the
  // same rider event id to `pendingRequests` even though `cp.riders` already
  // shows them accepted. Filtering pendingRequests down to ids NOT already
  // accepted (rather than trusting both lists are mutually exclusive) avoids
  // handing a duplicate riderEventId to React as a list key, which crashed
  // this section right after an accept.
  const acceptedRiderIds = new Set(cp?.riders.map((r) => r.id) ?? []);
  const previewMembers: PreviewMember[] = isDriver
    ? [
        ...(cp?.riders.map((r) => ({
          riderEventId: r.id, username: r.family, status: 'accepted' as const, requestId: null,
        })) ?? []),
        ...pendingRequests
          .filter((r) => !acceptedRiderIds.has(r.rider_event_id))
          .map((r) => ({
            riderEventId: r.rider_event_id,
            username: r.counterpart_username ?? 'A rider',
            status: 'pending' as const,
            requestId: r.id,
          })),
      ]
    : [];
  // The reorder/preview section needs 2+ members — the backend's
  // multi-preview endpoint 422s on a single id, since "compare pickup
  // orders" is meaningless with nobody to reorder against. A single
  // ALREADY-ACCEPTED member needs it even less — the confirmed carpool
  // block above already shows their real route/itinerary/member card.
  const showMultiPreview = previewMembers.length >= 2;
  // When someone's still pending, the multi-preview below IS the route to
  // look at (the combined one, amber, "if you accept") — also drawing the
  // current confirmed route above it put two different maps on one screen
  // with nothing saying which was real.
  const pendingPreviewShowing = showMultiPreview && previewMembers.some((m) => m.status === 'pending');
  // Exactly one still-undecided request and nobody accepted yet: no
  // confirmed itinerary to show, and multi-preview won't take a single id —
  // but the request itself already carries a computed preview (see
  // `_accept_preview` server-side), so use that directly instead of an API
  // call the backend would just reject.
  const singlePendingPreview = !cp && pendingRequests.length === 1 ? pendingRequests[0] : null;
  // A rider with no active request yet just gets the big "Find a driver"
  // button below — a status box reading "Find driver" right above it would
  // only repeat that same instruction.
  const showStatusBox = !(isRider && !event.request_status);
  return (
    <>
      {/* Riders can no longer edit at all — an edit that broke an already-
          accepted rider's fit had no validation on that side, and this app
          has no way to renegotiate a live carpool from the rider's end
          anyway. A rider who needs something different cancels and starts
          fresh; the driver's own edits are now checked against every
          accepted rider before saving (see PUT /events/{id}). */}
      {isDriver && (
        <Pressable onPress={onEdit} style={styles.editEventBtn}>
          <Text style={styles.editEventBtnText}>✎ Edit this event</Text>
        </Pressable>
      )}
      {showStatusBox && (
        <Pressable
          onPress={
            isDriver && pendingRequests.length > 0 ? () => onOpenRequest(pendingRequests[0]) : undefined
          }
          style={[styles.detailStatus, { borderColor: status.color }]}
        >
          <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' }}>
            <Text style={[styles.detailStatusText, { color: status.color }]}>{status.text}</Text>
            <Text style={styles.detailStatusVisibility}>
              {event.is_private ? '🔒 Private' : '🌐 Public'}
            </Text>
          </View>
          {isRider && event.request_status === 'pending' && (
            <Text style={styles.detailStatusSub}>
              {pendingAsks.length > 1
                ? `Waiting on ${pendingAsks.length} drivers — whoever accepts first gets you (the rest are dropped).`
                : `Waiting for ${event.driver_username ?? 'the driver'} to accept your request.`}
            </Text>
          )}
          {isDriver && pendingRequests.length > 0 && (
            <Text style={styles.detailStatusSub}>
              {pendingRequests.length > 1
                ? `${pendingRequests.length} riders are waiting on you to decide — tap for more details.`
                : `${pendingRequests[0].counterpart_username ?? 'A rider'} is waiting on you to decide — tap for more details.`}
            </Text>
          )}
        </Pressable>
      )}
      {/* Solo route only when there's no carpool preview at all AND (for a
          driver) no one waiting on a decision either — once there's a
          pending request, the MultiRiderPreview section below shows the
          REAL projected route/itinerary for accepting them, which is both
          more useful and less confusing than this plain solo commute (that
          used to render here even with a request pending, reading as if it
          might be the new route when it was really just "you, alone"). For
          a rider, once a pending ask has a preview `cp`, the Pending card
          above already shows the real (and more accurate) route, so showing
          both was redundant and, once `cp` exists, the solo route
          degenerates to a meaningless straight line (its geometry is only
          computed server-side when there's no preview to show instead). */}
      {!confirmed && !cp && !(isDriver && (showMultiPreview || singlePendingPreview)) && (
        <>
          <Text style={styles.sectionTitle}>Route</Text>
          {isDriver && (
            <Text style={styles.detailStatusSub}>Your own route — no one's riding along yet.</Text>
          )}
          <View style={styles.previewMap}>
            <CarpoolMap
              trips={[event.trip]}
              carpools={[]}
              // A driver's own trip is real/confirmed regardless of riders —
              // green, not the amber "uncertain" a rider without a driver
              // gets (that one genuinely has no ride arranged yet).
              soloRoutes={isDriver ? [] : [{ trip: event.trip, geometry: event.solo_route?.geometry ?? null }]}
              previewRoutes={isDriver ? [{ trip: event.trip, geometry: event.solo_route?.geometry ?? null }] : []}
              meId={meId}
              selectedId={null}
              onSelect={() => {}}
              photosById={photosById}
              avatarsById={avatarsById}
              height={180}
            />
          </View>
          {event.solo_route?.duration_minutes != null && (
            <Text style={styles.soloRouteEta}>
              🚗 ~{Math.round(event.solo_route.duration_minutes)} min drive{isDriver ? '' : ' on your own, with no one else in the car'}
            </Text>
          )}
          {/* Just your own two stops (leave, arrive) — no engine-computed
              carpool exists yet to pull a real multi-stop timeline from, but
              "no itinerary at all until someone else joins" read as if solo
              trips were second-class, so this synthesizes the same
              depart/arrive shape from the trip's own window fields. */}
          <Text style={styles.sectionTitle}>Itinerary</Text>
          <Timeline
            timeline={[
              { kind: 'depart', label: isDriver ? 'You depart' : 'You leave', time: event.trip.pickup.earliest, time_latest: null },
              {
                kind: 'arrive', label: event.trip.destination.label || 'Arrive',
                time: event.trip.arrival.earliest, time_latest: event.trip.arrival.latest,
              },
            ]}
          />
        </>
      )}
      {isRider && event.incoming_invites.length > 0 && (
        <View style={{ marginTop: 12 }}>
          <Text style={styles.sectionTitle}>
            {event.incoming_invites.length > 1 ? 'Ride offers' : 'Ride offer'}
          </Text>
          {event.incoming_invites.map((inv) => (
            <IncomingInviteCard
              key={inv.request_id}
              invite={inv}
              meId={event.trip.id}
              myPhoto={myPhoto}
              myAvatar={myAvatar}
              onAccept={() => onRespondInvite(inv.request_id, 'accept')}
              onDecline={() => onRespondInvite(inv.request_id, 'decline')}
              onChat={() => inv.counterpart_owner && onChat(inv.counterpart_owner, inv.driver_username ?? 'Driver')}
            />
          ))}
        </View>
      )}
      {isRider && pendingAsks.length > 0 && (
        <View style={{ marginTop: 12 }}>
          <Text style={styles.sectionTitle}>Pending</Text>
          {pendingAsks.map((o) => (
            <PendingAskCard
              key={o.request_id}
              ask={o}
              meId={event.trip.id}
              myPhoto={myPhoto}
              myAvatar={myAvatar}
              onCancel={() => onCancelRequest(o.request_id)}
              onChat={() => o.counterpart_owner && onChat(o.counterpart_owner, o.driver_username ?? 'Driver')}
            />
          ))}
        </View>
      )}
      {cp && confirmed && (
        <>
          {cp.estimated_arrival && (
            <Text style={styles.previewEta}>
              Planned ETA {hhmmRange(cp.estimated_arrival, cp.estimated_arrival_latest)}
              {cp.total_detour_minutes != null ? ` · +${Math.round(cp.total_detour_minutes)} min detour` : ''}
            </Text>
          )}
          {isRider && event.driver_location && (
            <Text style={styles.liveLocation}>
              🚗 Driver location updated {timeAgo(event.driver_location.updated_at)} — tap the map to see them move.
            </Text>
          )}
          <CarMembers
            carpool={cp}
            meId={meId}
            contacts={event.contacts}
            acceptedRequestIds={event.accepted_request_ids}
            viewerHome={viewerHome}
            onFocus={onFocus}
            onCancelRider={onCancelMember}
          />
          {/* When someone's pending, MultiRiderPreview below shows THE map
              (the combined "if you accept" one) — a second, different map of
              just the current car above it read as two competing routes. */}
          {!pendingPreviewShowing && (
            <>
              <Text style={styles.sectionTitle}>Route</Text>
              <View style={styles.previewMap}>
                <CarpoolMap
                  trips={[cp.driver, ...cp.riders]}
                  carpools={[cp]}
                  meId={meId}
                  selectedId={null}
                  onSelect={() => {}}
                  photosById={photosById}
                  avatarsById={avatarsById}
                  height={180}
                />
              </View>
            </>
          )}
          {/* When the driver can still reorder (2+ members, isDriver),
              MultiRiderPreview below renders this same itinerary with
              reorder arrows on it — showing it again here, static, would
              just be a confusing duplicate. */}
          {!(isDriver && showMultiPreview) && (
            <>
              <Text style={styles.sectionTitle}>Itinerary</Text>
              <Timeline timeline={cp.timeline} />
            </>
          )}
          {isRider && confirmed && owner && event.request_id && (
            <RateDriver
              owner={owner}
              requestId={event.request_id}
              driverName={
                (cp && fullName(event.contacts.find((c) => c.id === cp.driver.id) ?? { first_name: null, last_name: null }))
                || event.driver_username
                || 'your driver'
              }
              current={event.my_rating}
              onRefresh={onRefresh}
            />
          )}
        </>
      )}
      {isDriver && (
        <>
          {owner && showMultiPreview && (
            <MultiRiderPreview
              owner={owner}
              driverEventId={event.id}
              meId={event.trip.id}
              members={previewMembers}
              // All-accepted case: the confirmed-carpool block above already
              // shows this exact car's real route/itinerary — don't repeat it.
              showRoutePreview={previewMembers.some((m) => m.status === 'pending')}
              photosById={photosById}
              avatarsById={avatarsById}
              onRefresh={onRefresh}
              onDone={onDone}
              onRespond={onRespondInvite}
              respondingId={respondingId}
            />
          )}
          {singlePendingPreview && singlePendingPreview.preview_carpool && (
            <View style={{ marginTop: 16 }}>
              <Text style={styles.sectionTitle}>Pending request</Text>
              <View style={styles.askRow}>
                <Text style={styles.askName} numberOfLines={1}>
                  ⏳ {singlePendingPreview.counterpart_username ?? 'A rider'} (pending)
                </Text>
                <Pressable
                  onPress={() => onRespondInvite(singlePendingPreview.id, 'decline')}
                  disabled={respondingId === singlePendingPreview.id}
                  style={[styles.reqBtn, styles.reqDecline, respondingId === singlePendingPreview.id && { opacity: 0.5 }]}
                >
                  <Text style={styles.reqDeclineText}>Decline</Text>
                </Pressable>
                <Pressable
                  onPress={() => onRespondInvite(singlePendingPreview.id, 'accept')}
                  disabled={respondingId === singlePendingPreview.id}
                  style={[styles.reqBtn, styles.reqAccept, respondingId === singlePendingPreview.id && { opacity: 0.5 }]}
                >
                  <Text style={styles.reqAcceptText}>Accept</Text>
                </Pressable>
              </View>
              {singlePendingPreview.preview_carpool.estimated_arrival && (
                <Text style={styles.previewHint}>
                  If accepted: ETA {hhmmRange(
                    singlePendingPreview.preview_carpool.estimated_arrival,
                    singlePendingPreview.preview_carpool.estimated_arrival_latest,
                  )}
                  {singlePendingPreview.added_minutes != null
                    ? ` · +${Math.round(singlePendingPreview.added_minutes)} min detour`
                    : ''}
                </Text>
              )}
              <View style={styles.previewMap}>
                <CarpoolMap
                  trips={[singlePendingPreview.preview_carpool.driver, ...singlePendingPreview.preview_carpool.riders]}
                  carpools={[]}
                  unconfirmedCarpools={[singlePendingPreview.preview_carpool]}
                  meId={meId}
                  selectedId={null}
                  onSelect={() => {}}
                  photosById={photosById}
                  avatarsById={avatarsById}
                  height={180}
                />
              </View>
              <Timeline timeline={singlePendingPreview.preview_carpool.timeline} color="#b45309" />
            </View>
          )}
        </>
      )}
      {canChoose && (
        <Pressable onPress={onChoose} style={[styles.button, { marginTop: 16 }]}>
          <Text style={styles.buttonText}>
            {event.request_status === 'pending' ? 'Ask another driver' : 'Find a driver'}
          </Text>
        </Pressable>
      )}
      {event.chat_targets.length > 0 && (
        <View style={{ marginTop: 16 }}>
          <Text style={styles.sectionTitle}>Chat</Text>
          {event.chat_targets.map((t) => (
            <Pressable
              key={t.request_id}
              onPress={() => t.counterpart_owner && onChat(t.counterpart_owner, t.username ?? 'Chat')}
              style={styles.chatRow}
            >
              <Text style={styles.chatRowName} numberOfLines={1}>
                💬 {t.username ?? 'Someone'}
                {t.status === 'pending' ? ' (pending)' : ''}
              </Text>
              {t.unread > 0 && (
                <View style={styles.chatRowBadge}>
                  <Text style={styles.chatRowBadgeText}>{t.unread}</Text>
                </View>
              )}
            </Pressable>
          ))}
        </View>
      )}
      {/* Secondary driver tools live at the bottom, below Chat — heading-out
          nudge, invite code, outstanding invites, and finding more riders
          are all "extras," not part of reading this event's actual state. */}
      {isDriver && cp && confirmed && owner && cp.riders.length > 0 && (
        <HeadingOutNudge
          owner={owner}
          riders={event.chat_targets.filter((t) => t.status === 'accepted')}
        />
      )}
      {isDriver && event.invite_code && !seatsFull && (
        <InviteCodeShare
          code={event.invite_code}
          isPrivate={event.is_private}
          redeemedBy={event.invite_redeemed_by}
        />
      )}
      {isDriver && event.pending_invite_requests.length > 0 && (
        <View style={{ marginTop: 12 }}>
          <Text style={styles.sectionTitle}>Invited, waiting on their reply</Text>
          {event.pending_invite_requests.map((inv) => (
            <View key={inv.request_id} style={styles.invitedRow}>
              <Text style={styles.invitedName} numberOfLines={1}>
                {inv.username ?? 'A rider'}
              </Text>
              <Pressable onPress={() => onCancelRequest(inv.request_id)}>
                <Text style={styles.invitedCancel}>Cancel</Text>
              </Pressable>
            </View>
          ))}
        </View>
      )}
      {isDriver && !event.is_private && !seatsFull && (
        <Pressable onPress={onInvite} style={styles.subtleLinkBtn} hitSlop={6}>
          <Text style={styles.subtleLinkText}>+ Find riders to invite</Text>
        </Pressable>
      )}
      {(canCancel || canCancelAllRiders || canMarkDone) && (
        <View style={styles.bottomActionRow}>
          {canCancel && (
            <Pressable onPress={onCancel} style={[styles.cancelBtn, styles.bottomActionBtn]}>
              <Text style={styles.cancelBtnText}>Cancel this ride</Text>
            </Pressable>
          )}
          {canCancelAllRiders && (
            <Pressable onPress={onCancelAllRiders} style={[styles.cancelBtn, styles.bottomActionBtn]}>
              <Text style={styles.cancelBtnText}>Cancel this ride</Text>
            </Pressable>
          )}
          {canMarkDone && (
            <Pressable
              onPress={markDone}
              disabled={markingDone}
              style={[styles.markDoneBtn, styles.bottomActionBtn, markingDone && { opacity: 0.7 }]}
            >
              <Text style={styles.markDoneBtnText}>{markingDone ? 'Marking done…' : '✓ Mark ride as done'}</Text>
            </Pressable>
          )}
        </View>
      )}
    </>
  );
}

export default function App() {
  // A friendlier, rounder typeface (Life360-inspired) than the system
  // default — loaded once at the root so every screen picks it up.
  const [fontsLoaded] = useFonts({
    Nunito_400Regular, Nunito_600SemiBold, Nunito_700Bold, Nunito_800ExtraBold,
  });
  const [token, setToken] = useState<string | null>(null); // logged-in user id
  const [username, setUsername] = useState<string>('');
  const [authChecked, setAuthChecked] = useState(false);

  const [events, setEvents] = useState<EventOut[]>([]);
  // An event id this device just deleted, whose backend deletion may not
  // have been reflected yet in a POLL that was already in flight when the
  // delete happened — without this, that stale response's `setEvents(evs)`
  // would silently put the just-deleted row back on screen for up to one
  // more 8s poll cycle (it looked like the delete "didn't take" for ~5-6s).
  // Cleared once a poll genuinely no longer contains the id.
  const recentlyDeletedIds = useRef<Set<string>>(new Set());
  const [incoming, setIncoming] = useState<RequestOut[]>([]);
  const [respondingId, setRespondingId] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [initLoading, setInitLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [detail, setDetail] = useState<Detail | null>(null);
  const [focusToken, setFocusToken] = useState<string | null>(null);
  // Bottom tab: the main Events list/map, the Calendar month view, Friends, or Groups.
  const [activeTab, setActiveTab] = useState<'events' | 'calendar' | 'friends' | 'groups'>('events');
  const [friends, setFriends] = useState<Friend[]>([]);
  const [friendsLoading, setFriendsLoading] = useState(false);
  const [groups, setGroups] = useState<Group[]>([]);
  const [groupsLoading, setGroupsLoading] = useState(false);
  const [groupEvents, setGroupEvents] = useState<GroupEvent[]>([]);
  const [groupEventsLoading, setGroupEventsLoading] = useState(false);

  // The people picker — a rider choosing a driver, or a driver inviting a rider.
  const [picking, setPicking] = useState<EventOut | null>(null);
  const [pickerMode, setPickerMode] = useState<'choose' | 'invite'>('choose');
  const [candidates, setCandidates] = useState<CandidateDriver[]>([]);
  const [candLoading, setCandLoading] = useState(false);
  const [sendingTo, setSendingTo] = useState<string | null>(null);
  const [pickMessage, setPickMessage] = useState('');

  // Open chat thread — a persistent conversation keyed by the OTHER ACCOUNT,
  // not by any single ride request.
  const [chat, setChat] = useState<{ counterpartOwner: string; title: string } | null>(null);
  // Chat inbox (header icon) + its unread total for the badge.
  const [chats, setChats] = useState<ChatSummary[]>([]);
  const [totalUnread, setTotalUnread] = useState(0);
  const [chatListOpen, setChatListOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);

  // Cancelling an accepted ride — a rider backing out of their own ride, OR
  // (now symmetric) a driver dropping one specific accepted rider — plus
  // cancellation notices for whichever side didn't do the cancelling.
  const [cancelling, setCancelling] = useState<CancelTarget | null>(null);
  const [cancelMsg, setCancelMsg] = useState('');
  const [cancelBusy, setCancelBusy] = useState(false);
  const [notices, setNotices] = useState<RequestOut[]>([]);
  // "They marked it done — you too?" prompts, one per linked ride.
  const [doneConfirmations, setDoneConfirmations] = useState<DoneConfirmation[]>([]);
  // "This ride's details changed" prompts (the counterpart edited their
  // linked event), one per linked ride.
  const [editNotices, setEditNotices] = useState<EditNotice[]>([]);
  // A one-line centered confirmation (e.g. "Ride accepted!") — see InfoModal.
  const [successMessage, setSuccessMessage] = useState<string | null>(null);

  // Redeeming a driver's invite code (only drivers share codes). Always
  // creates a FRESH rider event prefilled from the driver's trip — see
  // EventPrefill in AddTripForm.tsx — instead of guessing which of the
  // redeemer's existing events applies, which could easily be for a
  // different destination/time entirely.
  const [redeemOpen, setRedeemOpen] = useState(false);
  const [redeemCode, setRedeemCode] = useState('');
  const [redeemPreview, setRedeemPreview] = useState<InvitePreview | null>(null);
  const [redeemLoading, setRedeemLoading] = useState(false);
  const [redeemError, setRedeemError] = useState<string | null>(null);
  // The prefill for the AddTripForm currently open, and the code it's for —
  // set once the user taps "Continue" on a looked-up code; `addEvent`
  // finishes the redemption automatically once that new event is saved.
  const [eventPrefill, setEventPrefill] = useState<EventPrefill | null>(null);
  // Set when the form is open to EDIT one of the account's own existing
  // events (as opposed to creating a new one, or redeeming a code).
  const [editingEvent, setEditingEvent] = useState<EventOut | null>(null);
  const [pendingRedeemCode, setPendingRedeemCode] = useState<string | null>(null);

  // Debounced code lookup: once it looks like a complete code, fetch what
  // it's for (without redeeming) so the user can see destination/time/
  // visibility before committing to anything.
  useEffect(() => {
    const code = redeemCode.trim();
    setRedeemPreview(null);
    setRedeemError(null);
    if (code.length !== 6 || !token) return;
    setRedeemLoading(true);
    let alive = true;
    previewInvite(code, token)
      .then((p) => { if (alive) setRedeemPreview(p); })
      .catch((e) => { if (alive) setRedeemError(e instanceof Error ? e.message : String(e)); })
      .finally(() => { if (alive) setRedeemLoading(false); });
    return () => { alive = false; };
  }, [redeemCode]);

  // A full-screen fade + spinner for actions that can lag (delete/cancel),
  // ending on a brief "✓ Done" before it clears, so the user isn't left
  // staring at an unresponsive screen during the round trip.
  const [busyOverlay, setBusyOverlay] = useState<'idle' | 'working' | 'done'>('idle');
  async function withBusyOverlay(action: () => Promise<void>) {
    setBusyOverlay('working');
    try {
      await action();
      setBusyOverlay('done');
      await new Promise((r) => setTimeout(r, 600));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusyOverlay('idle');
    }
  }

  // Client-side "car changed" detection: co-rider ids last seen per event.
  const seenCoriders = useRef<Record<string, string[]>>({});
  const [changedEvents, setChangedEvents] = useState<Record<string, number>>({});

  const [home, setHome] = useState<Home>(null);
  const [profile, setProfile] = useState<Profile | null>(null);
  const [profileVisible, setProfileVisible] = useState(false);
  // Tapping your own username (header) shows the same read-only card others
  // see when they tap YOUR name — distinct from the gear icon's editable
  // settings screen.
  const [viewingOwnProfile, setViewingOwnProfile] = useState(false);
  const [formVisible, setFormVisible] = useState(false);
  // AddTripForm derives a lot of its own state (role, destination, home,
  // times, ...) from its props via `useState(propValue)` — which only runs
  // on the component's FIRST mount. If the form is already open (e.g. from
  // a previous "+ Add event") and something calls openForm/openEditForm
  // again WITHOUT it ever having closed in between, React reuses the same
  // mounted instance (formVisible was already true, so nothing forces it to
  // unmount) and every one of those fields silently keeps its OLD value
  // instead of picking up the new prefill/editing state — e.g. redeeming an
  // invite code right after glancing at a blank "New event" form left
  // `role` stuck at null (triggering a bogus "pick a role" error even
  // though redeeming should force rider) and `dest` stuck at null (a blank
  // destination line). Bumping this key on every open forces a real
  // remount every time, so the form's props-derived state is always freshly
  // (re)initialized, regardless of whatever was mounted before.
  const [formInstanceKey, setFormInstanceKey] = useState(0);
  const [placing, setPlacing] = useState(false);
  const [pendingHome, setPendingHome] = useState<{ lat: number; lng: number; label?: string } | null>(null);

  const ownerId = token; // events are owned by the logged-in user

  // Restore session (token, username, saved home) on launch. The cached
  // home is read AFTER (not alongside) the token, and keyed BY that token —
  // reading it unconditionally from a global key used to show whichever
  // account most recently called `saveHome` on this device, not necessarily
  // the one actually being restored, for the brief window before the
  // `getProfile` effect's server round-trip corrects it (or indefinitely, if
  // that fetch happened to fail).
  useEffect(() => {
    (async () => {
      const [t, u] = await Promise.all([
        AsyncStorage.getItem('token'),
        AsyncStorage.getItem('username'),
      ]);
      if (t) setToken(t);
      if (u) setUsername(u);
      if (t) {
        const h = await AsyncStorage.getItem(`home:${t}`);
        if (h) {
          try {
            setHome(JSON.parse(h));
          } catch {
            /* ignore */
          }
        }
      }
      setAuthChecked(true);
    })();
  }, []);

  // Pull my events AND any ride requests addressed to me. Used on login and by
  // the background poll, so both rider and driver see lifecycle changes appear
  // without a manual refresh (Expo Go has no easy push, so we poll).
  async function refresh(uid: string, opts: { initial?: boolean } = {}) {
    try {
      const [evs, reqs, cancels, inbox, doneConfirms, editNotifs] = await Promise.all([
        listEvents(uid),
        incomingRequests(uid),
        incomingRequests(uid, 'cancelled'),
        getChats(uid),
        getDoneConfirmations(uid),
        getEditNotices(uid),
      ]);
      // Drop anything this device JUST deleted locally but a stale in-flight
      // poll (started before the delete) still thinks exists — and forget
      // any id a poll has now genuinely stopped returning, so the guard
      // doesn't linger forever.
      const stillPending = new Set<string>();
      const filteredEvs = evs.filter((e) => {
        if (!recentlyDeletedIds.current.has(e.id)) return true;
        stillPending.add(e.id);
        return false;
      });
      recentlyDeletedIds.current = stillPending;
      setEvents(filteredEvs);
      // If an event's detail sheet is open, keep it showing live data instead
      // of the snapshot taken when it was opened — otherwise actions taken
      // from inside the sheet (e.g. a driver removing one rider) only show up
      // after closing and reopening it, since `detail` is its own state, not
      // derived from `events` on every render.
      setDetail((d) => {
        if (!d || d.kind !== 'event') return d;
        const fresh = filteredEvs.find((e) => e.id === d.event.id);
        return fresh ? { kind: 'event', event: fresh } : d;
      });
      setIncoming(reqs);
      setNotices(cancels);
      setDoneConfirmations(doneConfirms);
      setEditNotices(editNotifs);
      setChats(inbox.chats);
      setTotalUnread(inbox.total_unread);
      // Default to whichever event actually shows FIRST on screen (soonest
      // Confirmed, else soonest Unconfirmed — see groupEventsByConfirmation),
      // not just the first one the backend happens to return. Raw fetch
      // order rarely matches the visual list order, so the shared map at
      // the top used to default to some unrelated (or no) event's route
      // while the card you were actually looking at sat first in the list.
      //
      // Also RE-default when the current selection no longer resolves to a
      // live event (it was deleted elsewhere, or its window passed and it
      // aged into History) — `cur ?? default` used to keep the stale id
      // forever, and since the map only draws the SELECTED event's route,
      // the whole map went permanently blank even with a confirmed event
      // sitting right there in the list.
      const activeEvs = filteredEvs.filter((e) => !isPastEvent(e));
      const defaultEvent = groupEventsByConfirmation(activeEvs)[0]?.events[0];
      setSelectedId((cur) =>
        cur && activeEvs.some((e) => e.id === cur) ? cur : defaultEvent?.id ?? null,
      );
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (opts.initial) setInitLoading(false);
    }
  }

  // Load on login.
  useEffect(() => {
    if (!token) {
      setEvents([]);
      setIncoming([]);
      setInitLoading(false);
      return;
    }
    setInitLoading(true);
    refresh(token, { initial: true });
  }, [token]);

  // Poll every 8s while logged in so accept/decline and "waiting" update live.
  useEffect(() => {
    if (!token) return;
    const id = setInterval(() => refresh(token), 8000);
    return () => clearInterval(id);
  }, [token]);

  // Load the account profile (follows you across devices) — also prefills home
  // and tells us whether the required fields (phone) are filled in yet.
  useEffect(() => {
    if (!token) return;
    getProfile(token)
      .then((p) => {
        setProfile(p);
        if (p.home_lat != null && p.home_lng != null) {
          setHome({ lat: p.home_lat, lng: p.home_lng, label: p.home_label ?? undefined });
        }
        // The mandatory-profile gate previously only triggered when tapping
        // "Add event" — so reloading the app mid-setup (signed up, got
        // prompted, force-closed before saving) dropped you on the main
        // screen with an incomplete profile and no obvious way back in
        // short of trying to add an event. Re-show it on EVERY load while
        // it's still incomplete, not just right after signup.
        if (!p.phone?.trim()) setProfileVisible(true);
      })
      .catch(() => {/* offline / no profile yet — fall back to local home */});
  }, [token]);

  // Friends: loaded once at login (like the profile) and refreshed whenever
  // the Friends tab is opened, so invites/removals made elsewhere (or on
  // another device) show up without a manual pull-to-refresh.
  async function loadFriends(owner: string) {
    setFriendsLoading(true);
    try {
      setFriends(await listFriends(owner));
    } catch {
      /* offline — keep showing whatever we already had */
    } finally {
      setFriendsLoading(false);
    }
  }
  useEffect(() => {
    if (token) loadFriends(token);
  }, [token]);
  async function doInviteFriend(): Promise<string> {
    if (!ownerId) throw new Error('Still starting up — try again in a moment');
    return inviteFriend(ownerId);
  }
  async function doRedeemFriend(code: string): Promise<void> {
    if (!ownerId) return;
    await redeemFriend(ownerId, code);
    await loadFriends(ownerId);
  }
  async function doRemoveFriend(friendOwner: string): Promise<void> {
    if (!ownerId) return;
    await removeFriend(ownerId, friendOwner);
    await loadFriends(ownerId);
  }

  // Groups: same load-at-login + refresh-on-action pattern as Friends above.
  async function loadGroups(owner: string) {
    setGroupsLoading(true);
    try {
      setGroups(await listGroups(owner));
    } catch {
      /* offline — keep showing whatever we already had */
    } finally {
      setGroupsLoading(false);
    }
  }
  useEffect(() => {
    if (token) loadGroups(token);
  }, [token]);
  async function doCreateGroup(name: string): Promise<void> {
    if (!ownerId) throw new Error('Still starting up — try again in a moment');
    await createGroup(ownerId, name);
    await loadGroups(ownerId);
  }
  async function doRedeemGroup(code: string): Promise<void> {
    if (!ownerId) return;
    await redeemGroup(ownerId, code);
    await loadGroups(ownerId);
  }
  async function doLeaveOrRemoveGroupMember(groupId: string, memberOwner: string): Promise<void> {
    if (!ownerId) return;
    await removeGroupMember(ownerId, groupId, memberOwner);
    await loadGroups(ownerId);
  }

  // Group events: same load-at-login pattern as Groups/Friends. Create/join/
  // edit calls already return the full up-to-date event, so those just splice
  // it into local state directly instead of a full reload.
  async function loadGroupEvents(owner: string) {
    setGroupEventsLoading(true);
    try {
      setGroupEvents(await listGroupEvents(owner));
    } catch {
      /* offline — keep showing whatever we already had */
    } finally {
      setGroupEventsLoading(false);
    }
  }
  useEffect(() => {
    if (token) loadGroupEvents(token);
  }, [token]);
  function upsertGroupEvent(ge: GroupEvent) {
    setGroupEvents((cur) => {
      const idx = cur.findIndex((g) => g.id === ge.id);
      if (idx === -1) return [ge, ...cur];
      const next = [...cur];
      next[idx] = ge;
      return next;
    });
  }
  async function doLeaveGroupEvent(groupEventId: string): Promise<void> {
    if (!ownerId) return;
    await leaveGroupEvent(ownerId, groupEventId);
    setGroupEvents((cur) => cur.filter((g) => g.id !== groupEventId));
  }

  // A phone number is the one REQUIRED field — carpool partners need a way to
  // reach you. `null` while we haven't loaded the profile yet (don't block).
  const profileComplete = profile ? !!profile.phone?.trim() : null;
  // Whether the profile has everything each role needs — gates picking that
  // role in the new-event form (see `riderReady`/`driverReady` there).
  const riderReady = !!(
    profile?.first_name?.trim() && profile?.last_name?.trim() && profile?.age != null
    && profile?.phone?.trim() && profile?.email?.trim() && profile?.home_lat != null && profile?.bio?.trim()
  );
  const driverReady = !!(
    profile?.license?.trim() && profile?.car_make?.trim() && profile?.car_model?.trim()
    && profile?.car_color?.trim() && profile?.car_plate?.trim()
  );

  async function onAuth(t: string, u: string, isSignup: boolean) {
    await AsyncStorage.multiSet([['token', t], ['username', u]]);
    setUsername(u);
    setToken(t);
    // New accounts: open profile setup right away — required before their
    // first event, so they can't skip past it (see `profileComplete`).
    if (isSignup) setProfileVisible(true);
  }

  async function logout() {
    await AsyncStorage.multiRemove(['token', 'username']);
    setToken(null);
    setUsername('');
    setEvents([]);
    setSelectedId(null);
    // Everything else below is per-account state that used to survive a
    // logout — since this component doesn't unmount just because `token`
    // changed, any of it left set would still be showing (or would bleed
    // into) whichever account logs in next in the SAME app session. `home`
    // was the concrete bug report: account B's home stayed in memory after
    // logging out of B, then leaked onto the main map for account A (via
    // `pendingHome`, itself now also cleared on form close) until A's own
    // profile fetch happened to overwrite it.
    setHome(null);
    setProfile(null);
    setIncoming([]);
    setNotices([]);
    setDoneConfirmations([]);
    setChats([]);
    setTotalUnread(0);
    setChangedEvents({});
    setDetail(null);
    setChat(null);
    setPicking(null);
    setCandidates([]);
    setPendingHome(null);
    setFormVisible(false);
    setPlacing(false);
    setFriends([]);
    setGroups([]);
    setGroupEvents([]);
  }

  /** Permanently delete the account (already confirmed in ProfileScreen),
   * then log out — there's nothing left to show. */
  async function deleteAccountAndLogout() {
    if (!ownerId) return;
    try {
      await deleteAccount(ownerId);
      setProfileVisible(false);
      await logout();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  // Excludes a past event — once its window passes, the main map should
  // reset (no stale route lingering) rather than keep showing whatever was
  // selected before the deadline quietly slipped by.
  const selected = events.find((e) => e.id === selectedId && !isPastEvent(e)) ?? null;
  const selCarpool = selected?.your_carpool ?? null;
  const others = selected?.others_to_destination ?? [];

  // Matched: show ONLY your carpool (you + driver + co-riders) for a clean,
  // zoomed-in view. Unmatched: show your pin plus others heading your way.
  // For a selected DRIVER event, the pending requests' preview routes (drawn
  // dashed on the map) and the pending riders' pins.
  const pendingForSelected: Carpool[] =
    selected && selected.trip.role === 'driver'
      ? incoming
          .filter((r) => r.driver_event_id === selected.trip.id && r.preview_carpool)
          .map((r) => r.preview_carpool as Carpool)
      : [];

  // Privacy: the map shows only YOU, your confirmed carpool, and (as a driver)
  // people who have explicitly requested YOU. We do NOT plot strangers' homes —
  // "others heading your way" is surfaced as a count, not pins.
  const mapTrips: Trip[] = (() => {
    const byId = new Map<string, Trip>();
    if (selCarpool) {
      byId.set(selCarpool.driver.id, selCarpool.driver);
      selCarpool.riders.forEach((r) => byId.set(r.id, r));
    } else if (selected) {
      byId.set(selected.trip.id, selected.trip);
    }
    // Pending requesters consented to share with you by asking — show their pins.
    pendingForSelected.forEach((cp) =>
      cp.riders.forEach((r) => (byId.has(r.id) ? null : byId.set(r.id, r))),
    );
    return [...byId.values()];
  })();
  // A `your_carpool` is only the real (green) confirmed route once the event
  // itself is confirmed — the SAME object is also populated for a still-
  // pending ask (a tentative preview), which must render amber, not green.
  const selConfirmed = selected ? isConfirmedEvent(selected) : false;
  const mapCarpools = selCarpool && selConfirmed ? [selCarpool] : [];
  const unconfirmedCarpools = selCarpool && !selConfirmed ? [selCarpool] : [];
  // A rider with no driver yet has genuinely uncertain transportation — amber.
  // A driver with no riders yet is still driving their own real trip — green,
  // consistent with their event now reading "Confirmed" in the list too.
  const mapSoloRoutes = !selCarpool && selected && selected.trip.role === 'rider'
    ? [{ trip: selected.trip, geometry: selected.solo_route?.geometry ?? null }]
    : [];
  const mapPreviewRoutes = !selCarpool && selected && selected.trip.role === 'driver'
    ? [{ trip: selected.trip, geometry: selected.solo_route?.geometry ?? null }]
    : [];
  const meId = selected?.trip.id ?? null;
  // Real photos for the map's people pins, where already in hand client-side
  // — your own (loaded with the profile), confirmed car-mates' (already
  // fetched as part of the selected event's contacts), and pending
  // requesters' (their contact card rides along with the request itself).
  // The map plots pending riders' pins (see pendingForSelected above), so
  // without that third source those pins fell back to the generic icon.
  const pendingContactsForSelected = selected
    ? incoming.filter((r) => r.driver_event_id === selected.trip.id && r.contact)
    : [];
  const mapPhotos: Record<string, string | undefined> = {
    ...(meId && profile?.photo_base64 ? { [meId]: profile.photo_base64 } : {}),
    ...Object.fromEntries(
      (selected?.contacts ?? []).filter((c) => c.photo_base64).map((c) => [c.id, c.photo_base64 as string]),
    ),
    ...Object.fromEntries(
      pendingContactsForSelected
        .filter((r) => r.contact!.photo_base64)
        .map((r) => [r.rider_event_id, r.contact!.photo_base64 as string]),
    ),
  };
  // Same idea, one tier down — a chosen avatar emoji for anyone with no real
  // photo on hand (a real photo always wins; see CarpoolMap's personBadge).
  const mapAvatars: Record<string, string | undefined> = {
    ...(meId && profile?.avatar_emoji ? { [meId]: profile.avatar_emoji } : {}),
    ...Object.fromEntries(
      (selected?.contacts ?? []).filter((c) => c.avatar_emoji).map((c) => [c.id, c.avatar_emoji as string]),
    ),
    ...Object.fromEntries(
      pendingContactsForSelected
        .filter((r) => r.contact!.avatar_emoji)
        .map((r) => [r.rider_event_id, r.contact!.avatar_emoji as string]),
    ),
  };
  // One-time events whose window has already passed move out of the main
  // list into History — recurring events have no end date, so they're
  // never "past" and always stay in the active list.
  const pastEvents = events.filter(isPastEvent);
  const activeEvents = events.filter((e) => !isPastEvent(e));

  function openForm(prefill: EventPrefill | null = null) {
    // A phone number is required before your first event, so co-riders/drivers
    // can always reach you — send them to fill it in instead of the form.
    if (profileComplete === false) {
      setProfileVisible(true);
      return;
    }
    setEventPrefill(prefill);
    setEditingEvent(null);
    setPendingHome(home);
    setFormVisible(true);
    setFormInstanceKey((k) => k + 1);
  }
  // Edit one of the account's own existing events — already passed the
  // profile-completeness gate the first time they created it, so that check
  // doesn't repeat here. Home starts from the event's own origin coordinates
  // (not necessarily the account's CURRENT saved home, if that's changed
  // since), but reuses the account's saved label since the server only ever
  // stores the generic placeholder "Home" on the trip itself.
  function openEditForm(event: EventOut) {
    setEventPrefill(null);
    setEditingEvent(event);
    setPendingHome({ lat: event.trip.origin.lat, lng: event.trip.origin.lng, label: home?.label });
    setFormVisible(true);
    setFormInstanceKey((k) => k + 1);
  }
  function closeForm() {
    Keyboard.dismiss();
    setFormVisible(false);
    setPlacing(false);
    // `pendingHome` drives the red "New home" pin the main dashboard map
    // shows during place-mode — this was never cleared on close, so it kept
    // showing wherever it was last set (e.g. the account's home at the time
    // the form was opened) indefinitely on the main map after the form
    // closed, including — since this is in-memory state that outlives a
    // login/logout on the same app session — a DIFFERENT account's home if
    // the form had been opened under that other account earlier.
    setPendingHome(null);
    setEventPrefill(null);
    setEditingEvent(null);
    setPendingRedeemCode(null);
  }
  function togglePlacing() {
    Keyboard.dismiss();
    setPlacing((p) => !p);
  }
  function onPlace(lat: number, lng: number, label?: string) {
    Keyboard.dismiss();
    setPendingHome({ lat, lng, label });
    setPlacing(false);
  }

  async function saveHome(h: { lat: number; lng: number; label?: string }) {
    setHome(h);
    // Namespaced per account (like recentHomes/recentDestinations already
    // are) — a global key here was the root cause of one account's home
    // bleeding onto another's map: this cache is read back in on a COLD app
    // boot before the server round-trip to `getProfile` resolves, so an
    // un-namespaced key would show whichever account last called `saveHome`
    // on this device, not necessarily the one now logging back in.
    if (!ownerId) return;
    try {
      await AsyncStorage.setItem(`home:${ownerId}`, JSON.stringify(h));
    } catch {
      /* ignore */
    }
  }

  /** Validate, persist to the server, and show it. Returns an error or null. */
  async function addEvent(trip: Trip, days: Recurrence, isPrivate: boolean): Promise<string | null> {
    if (!ownerId) return 'Still starting up — try again in a moment';
    // A past or manually-completed event is done — it shouldn't block a new
    // event from being created at the same time.
    const clash = events.find((e) => !isPastEvent(e) && eventsConflict(trip, days, e.trip, e.days));
    if (clash) {
      return `That overlaps your “${tripTitle(clash.trip)}” event (${recurrenceLabel(clash.days)}).`;
    }
    try {
      // Remember the REAL address text too (trip.origin.label is always the
      // generic "Home" server-side), so future form opens prefill something
      // better than "Pinned on map."
      await saveHome({ lat: trip.origin.lat, lng: trip.origin.lng, label: pendingHome?.label });
      const created = await createEvent(ownerId, trip, days, isPrivate);
      // A background poll may have already fetched this event — append only if
      // it's not present, so we never render two rows with the same key.
      setEvents((cur) => (cur.some((e) => e.id === created.id) ? cur : [...cur, created]));
      setSelectedId(created.id);
      setPendingHome(null);
      // Capture before closeForm() clears it (closeForm also resets the
      // prefill/pending-code state for the NEXT time the form opens blank).
      const redeemCodeToUse = pendingRedeemCode;
      closeForm();
      // If this event was created specifically to redeem someone's invite
      // code, finish that instead of pitching our own code — the user's
      // intent here was joining a driver's ride, not sharing their own.
      if (redeemCodeToUse && created.trip.role === 'rider') {
        const code = redeemCodeToUse;
        try {
          // Redeeming auto-accepts server-side, but the event we just created
          // (and appended) still reflects its PRE-redeem state — no carpool,
          // "unconfirmed"/amber — until the next poll. That left the map amber
          // for up to a full poll interval (~8-10s) even though the ride was
          // already confirmed. Refresh immediately (under the busy overlay, so
          // there's a visible "loading" beat instead of a stale amber map) so
          // it flips to the green confirmed route right away.
          await redeemInvite(ownerId, code, created.id);
          await withBusyOverlay(async () => { await refresh(ownerId); });
          setSuccessMessage('Ride accepted!');
        } catch (e) {
          // The rider event was created just to redeem this code (see the
          // pending-redeem flow) — if the redeem itself is refused (e.g. the
          // home/times don't fit the driver's car), that event is an orphan
          // the user never wanted on its own. Remove it so they aren't left
          // with a stray rider event, and say plainly why the join failed.
          try {
            await deleteEvent(ownerId, created.id);
            setEvents((cur) => cur.filter((ev) => ev.id !== created.id));
            setSelectedId((cur) => (cur === created.id ? null : cur));
          } catch { /* leave it if cleanup fails; not worse than before */ }
          Alert.alert("Couldn't join that ride", e instanceof Error ? e.message : String(e));
        }
      } else if (created.invite_code && created.trip.role === 'driver') {
        const code = created.invite_code;
        Alert.alert(
          'Event added',
          `Your invite code: ${code}\n\nShare it so a specific rider can request you directly, without them browsing candidates.`,
          [
            { text: 'Copy', onPress: () => { Clipboard.setStringAsync(code); } },
            { text: 'Share', onPress: () => { Share.share({ message: `Join my carpool — enter this code in the app: ${code}` }); } },
            { text: 'OK' },
          ],
        );
      }
      return null;
    } catch (e) {
      return e instanceof Error ? e.message : String(e);
    }
  }

  /** Save edits to one of the account's own existing events — same id and
   * invite code, new trip/days/visibility. */
  async function updateEventAction(
    eventId: string, trip: Trip, days: Recurrence, isPrivate: boolean,
  ): Promise<string | null> {
    if (!ownerId) return 'Still starting up — try again in a moment';
    const clash = events.find((e) => e.id !== eventId && !isPastEvent(e) && eventsConflict(trip, days, e.trip, e.days));
    if (clash) {
      return `That overlaps your “${tripTitle(clash.trip)}” event (${recurrenceLabel(clash.days)}).`;
    }
    try {
      await saveHome({ lat: trip.origin.lat, lng: trip.origin.lng, label: pendingHome?.label });
      const updated = await updateEvent(ownerId, eventId, trip, days, isPrivate);
      setEvents((cur) => cur.map((e) => (e.id === updated.id ? updated : e)));
      setSelectedId(updated.id);
      setPendingHome(null);
      closeForm();
      return null;
    } catch (e) {
      return e instanceof Error ? e.message : String(e);
    }
  }

  function openRedeem() {
    setRedeemCode('');
    setRedeemPreview(null);
    setRedeemError(null);
    setRedeemOpen(true);
  }

  /** The code checks out — close the lookup modal, remember it, and open the
   * add-event form prefilled from the driver's trip (destination/time/
   * recurrence/visibility); `addEvent` finishes the redemption automatically
   * once that new event is saved, with no separate "pick an event" step that
   * could mismatch destination/time. */
  function continueRedeem() {
    if (!redeemPreview) return;
    const code = redeemCode.trim().toUpperCase();
    const prefill = prefillFromDriverTrip(
      redeemPreview.trip, redeemPreview.days, redeemPreview.is_private, redeemPreview.driver_username, code,
    );
    setPendingRedeemCode(code);
    setRedeemOpen(false);
    openForm(prefill);
  }

  async function doRemoveEvent(id: string) {
    if (!ownerId) return;
    await withBusyOverlay(async () => {
      await deleteEvent(ownerId, id);
      recentlyDeletedIds.current.add(id);
      setEvents((cur) => {
        const next = cur.filter((e) => e.id !== id);
        if (selectedId === id) setSelectedId(next[0]?.id ?? null);
        return next;
      });
    });
  }

  function removeEvent(id: string) {
    const e = events.find((ev) => ev.id === id);
    const active = e && (e.request_status === 'pending' || e.request_status === 'accepted'
      || (e.trip.role === 'driver' && (e.your_carpool?.riders.length ?? 0) > 0));
    Alert.alert(
      'Cancel this ride?',
      active
        ? 'This removes the event and cancels any active request. This cannot be undone.'
        : 'Are you sure you want to remove this event? This cannot be undone.',
      [
        { text: 'Keep it', style: 'cancel' },
        { text: 'Cancel ride', style: 'destructive', onPress: () => doRemoveEvent(id) },
      ],
    );
  }

  // History-specific delete: the ride is already over (past or manually
  // marked done), so there's no "active request" to alarm about cancelling
  // — just plain "delete this from your history" wording, not `removeEvent`'s
  // "Cancel this ride?" copy (written for a still-active event).
  function removePastEvent(id: string) {
    Alert.alert(
      'Delete this event?',
      'This removes it from your history. This cannot be undone.',
      [
        { text: 'Keep it', style: 'cancel' },
        { text: 'Delete', style: 'destructive', onPress: () => doRemoveEvent(id) },
      ],
    );
  }

  /** Clear every past event at once — same per-event delete as `doRemoveEvent`,
   * just run over the whole history list, so someone with a long history
   * isn't stuck deleting one at a time. */
  function removeAllPastEvents() {
    if (pastEvents.length === 0) return;
    Alert.alert(
      'Delete all past events?',
      `This removes all ${pastEvents.length} event${pastEvents.length === 1 ? '' : 's'} from your history. This cannot be undone.`,
      [
        { text: 'Keep them', style: 'cancel' },
        {
          text: 'Delete all',
          style: 'destructive',
          onPress: () => {
            if (!ownerId) return;
            const ids = pastEvents.map((e) => e.id);
            withBusyOverlay(async () => {
              await Promise.all(ids.map((id) => deleteEvent(ownerId, id)));
              ids.forEach((id) => recentlyDeletedIds.current.add(id));
              setEvents((cur) => cur.filter((e) => !ids.includes(e.id)));
            });
          },
        },
      ],
    );
  }

  // Detect an itinerary change: your confirmed car's OTHER riders (added or
  // removed) since we last saw it — either direction means your actual
  // route/timing may have shifted, not just a new addition. Covers both
  // roles: a rider whose driver picked up (or dropped) another passenger,
  // and a driver whose own car gained or lost a rider.
  useEffect(() => {
    const next = { ...changedEvents };
    let dirty = false;
    for (const e of events) {
      const isConfirmedRider = e.trip.role === 'rider' && e.request_status === 'accepted' && e.your_carpool;
      const isConfirmedDriver = e.trip.role === 'driver' && e.your_carpool;
      if (isConfirmedRider || isConfirmedDriver) {
        const others = (e.your_carpool as NonNullable<typeof e.your_carpool>).riders
          .filter((r) => r.id !== e.trip.id)
          .map((r) => r.id)
          .sort();
        const prev = seenCoriders.current[e.id];
        if (prev !== undefined) {
          const added = others.filter((id) => !prev.includes(id));
          const removed = prev.filter((id) => !others.includes(id));
          if (added.length > 0 || removed.length > 0) {
            next[e.id] = (next[e.id] ?? 0) + added.length + removed.length;
            dirty = true;
          }
        }
        seenCoriders.current[e.id] = others;
      }
    }
    if (dirty) setChangedEvents(next);
  }, [events]); // eslint-disable-line react-hooks/exhaustive-deps

  async function openPickerWith(event: EventOut, mode: 'choose' | 'invite') {
    if (!ownerId) return;
    setPicking(event);
    setPickerMode(mode);
    setPickMessage('');
    setCandidates([]);
    setCandLoading(true);
    try {
      const result = mode === 'choose'
        ? await getCandidates(ownerId, event.id)
        : await getRiderCandidates(ownerId, event.id);
      setCandidates(result.candidates);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setCandLoading(false);
    }
  }
  const openPicker = (event: EventOut) => openPickerWith(event, 'choose');
  const openInvite = (event: EventOut) => openPickerWith(event, 'invite');

  // `targetId` is the OTHER person's event id (a driver event when choosing, a
  // rider event when inviting).
  async function sendPick(targetId: string) {
    if (!ownerId || !picking) return;
    setSendingTo(targetId);
    try {
      const note = pickMessage.trim() || undefined;
      if (pickerMode === 'choose') {
        await sendRequest(ownerId, picking.id, targetId, note, 'rider');
      } else {
        await sendRequest(ownerId, targetId, picking.id, note, 'driver');
      }
      setPicking(null);
      await refresh(ownerId);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSendingTo(null);
    }
  }

  function openDetails(e: EventOut) {
    setSelectedId(e.id);
    setChangedEvents((cur) => (cur[e.id] ? { ...cur, [e.id]: 0 } : cur)); // acknowledge
    setDetail({ kind: 'event', event: e });
  }

  function startCancel(e: EventOut) {
    if (!e.request_id) return;
    const who = e.driver_username ?? 'the driver';
    setDetail(null);
    setCancelMsg('');
    setCancelling({
      requestId: e.request_id,
      counterpartName: who,
      body: `Are you sure? This frees your seat and lets ${who} know. You can pick another driver afterward.`,
    });
  }

  /** Driver dropping ONE specific accepted rider, not their whole car —
   * reuses the same generic cancel-a-request plumbing as withdrawing a
   * pending ask (no note field, just a confirm). */
  function cancelAcceptedRider(requestId: string, riderName: string) {
    Alert.alert(
      'Remove this rider?',
      `This drops ${riderName} from your car and lets them know — they'll need to pick another driver.`,
      [
        { text: 'Keep them', style: 'cancel' },
        { text: 'Remove', style: 'destructive', onPress: () => doCancelOneAsk(requestId) },
      ],
    );
  }

  /** Driver's whole-ride cancel — gives up the drive entirely: drops every
   * currently accepted rider (each notified the same way a single removal
   * already is) AND removes the event itself, then closes the detail sheet.
   * The rider-side "Cancel this ride" only ever affects the ONE rider doing
   * it (their own event); this is the symmetric driver action. Previously it
   * only dropped the riders and left the now-empty event still sitting there,
   * which read as "it didn't actually cancel the ride." */
  function cancelAllRiders(event: EventOut) {
    const n = event.your_carpool?.riders.length ?? 0;
    const body = n === 0
      ? 'This removes the event. This cannot be undone.'
      : `This drops all ${n} rider${n === 1 ? '' : 's'} from your car and lets each of them know — they'll need to pick another driver — then removes the event. This cannot be undone.`;
    Alert.alert(
      'Cancel this ride?',
      body,
      [
        { text: 'Keep it', style: 'cancel' },
        { text: 'Cancel ride', style: 'destructive', onPress: () => doCancelAllRiders(event) },
      ],
    );
  }

  async function doCancelAllRiders(event: EventOut) {
    if (!ownerId) return;
    const requestIds = Object.values(event.accepted_request_ids);
    await withBusyOverlay(async () => {
      // Notify + drop every accepted rider first, THEN delete the event, so
      // each rider gets the "your ride was cancelled" notice (deleting the
      // event out from under a live request wouldn't reliably reach them).
      await Promise.all(requestIds.map((rid) => cancelRequest(ownerId, rid)));
      await deleteEvent(ownerId, event.id);
      setEvents((cur) => cur.filter((e) => e.id !== event.id));
      setSelectedId((cur) => (cur === event.id ? null : cur));
      setDetail(null);
      await refresh(ownerId);
    });
  }

  async function confirmCancel() {
    if (!ownerId || !cancelling) return;
    setCancelBusy(true);
    try {
      await cancelRequest(ownerId, cancelling.requestId, cancelMsg.trim() || undefined);
      setCancelling(null);
      // The modal's closed already; cover the refresh round-trip with the
      // overlay instead of leaving the user staring at a static screen.
      await withBusyOverlay(async () => { await refresh(ownerId); });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setCancelBusy(false);
    }
  }

  function openChat(counterpartOwner: string, title: string) {
    setDetail(null);
    setChat({ counterpartOwner, title });
  }

  // Jump from a chat message to the SPECIFIC request it was about (a
  // conversation can span several separate ride requests over time, so this
  // is fetched fresh rather than assumed to be "my current event").
  async function viewRequestFromChat(requestId: string) {
    if (!ownerId) return;
    try {
      const request = await getRequestDetail(ownerId, requestId);
      setChat(null);
      setDetail({ kind: 'request', request });
    } catch (e) {
      Alert.alert('Couldn’t open that request', e instanceof Error ? e.message : String(e));
    }
  }

  // Quick-cancel one of several pending asks (no note), e.g. the rider changed
  // their mind about one driver while still waiting on others.
  function cancelOneAsk(requestId: string) {
    Alert.alert('Cancel this request?', 'Are you sure you want to cancel this request?', [
      { text: 'Keep it', style: 'cancel' },
      { text: 'Cancel request', style: 'destructive', onPress: () => doCancelOneAsk(requestId) },
    ]);
  }

  async function doCancelOneAsk(requestId: string) {
    if (!ownerId) return;
    await withBusyOverlay(async () => {
      await cancelRequest(ownerId, requestId);
      // `refresh` re-syncs any open detail sheet from the fresh data itself —
      // no need to hand-patch the snapshot here too.
      await refresh(ownerId);
    });
  }

  async function dismissNotice(requestId: string) {
    if (!ownerId) return;
    setNotices((cur) => cur.filter((n) => n.id !== requestId));
    try {
      await dismissRequest(ownerId, requestId);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  // Confirm: mark MY OWN linked event done too — never touches anyone else's
  // event, even for a driver's car with several riders (see the endpoint's
  // docstring for why that matters).
  async function confirmRideDone(c: DoneConfirmation) {
    if (!ownerId) return;
    setDoneConfirmations((cur) => cur.filter((x) => x.request_id !== c.request_id));
    try {
      await markEventCompleted(ownerId, c.my_event_id);
      await refresh(ownerId);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  async function dismissDoneConfirmation(requestId: string) {
    if (!ownerId) return;
    setDoneConfirmations((cur) => cur.filter((c) => c.request_id !== requestId));
    try {
      await dismissDoneNotice(ownerId, requestId);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  // Purely informational — unlike done-confirmations there's no matching
  // action to take on my own side, just acknowledging I saw it.
  async function dismissEditNoticeHandler(requestId: string) {
    if (!ownerId) return;
    setEditNotices((cur) => cur.filter((n) => n.request_id !== requestId));
    try {
      await dismissEditNotice(ownerId, requestId);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  async function respondToRequest(requestId: string, decision: 'accept' | 'decline') {
    if (!ownerId) return;
    setRespondingId(requestId);
    // Optimistically drop it from the pending list; the poll reconciles.
    setIncoming((cur) => cur.filter((r) => r.id !== requestId));
    try {
      await respondRequest(ownerId, requestId, decision);
      await refresh(ownerId);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      await refresh(ownerId); // restore the true state on failure
    } finally {
      setRespondingId(null);
    }
  }

  // Center the map on a carpool member's pin (and open their info popup). We
  // also select that member's carpool so the route is shown, then close any
  // detail sheet so the map is visible.
  function focusMember(id: string) {
    const owning = events.find(
      (e) => e.your_carpool && (e.your_carpool.driver.id === id || e.your_carpool.riders.some((r) => r.id === id)),
    );
    if (owning) setSelectedId(owning.id);
    setFocusToken(`${id}:${Date.now()}`);
    setDetail(null);
  }

  // The global username -> photo/avatar registry (see src/people.ts): every
  // contact card the app has already fetched, from any screen's data, pooled
  // once — CarpoolMap resolves each pin's look from this by the trip's
  // `family` (username), so a person's avatar follows them onto EVERY map
  // instead of depending on which contacts this particular screen happened
  // to carry.
  const peopleLooks: PeopleLooks = useMemo(() => {
    const photos: Record<string, string> = {};
    const avatars: Record<string, string> = {};
    const add = (c: ContactOut | null | undefined) => {
      if (!c?.username) return;
      if (c.photo_base64) photos[c.username] = c.photo_base64;
      if (c.avatar_emoji) avatars[c.username] = c.avatar_emoji;
    };
    events.forEach((e) => {
      e.contacts.forEach(add);
      e.outgoing_requests.forEach((o) => o.contacts.forEach(add));
      e.incoming_invites.forEach((o) => o.contacts.forEach(add));
    });
    incoming.forEach((r) => add(r.contact));
    if (username) {
      if (profile?.photo_base64) photos[username] = profile.photo_base64;
      if (profile?.avatar_emoji) avatars[username] = profile.avatar_emoji;
    }
    return { photos, avatars };
  }, [events, incoming, profile, username]);

  if (!authChecked || !fontsLoaded) {
    return (
      <View style={styles.container}>
        <ActivityIndicator style={{ marginTop: 120 }} />
      </View>
    );
  }
  if (!token) {
    return <LoginScreen onAuth={onAuth} />;
  }

  return (
    <PeopleContext.Provider value={peopleLooks}>
    <View style={styles.container}>
      <StatusBar style="auto" />
      {activeTab === 'calendar' ? (
        <CalendarTab events={events} onSelectEvent={openDetails} />
      ) : activeTab === 'friends' ? (
        <FriendsTab
          friends={friends}
          loading={friendsLoading}
          onInvite={doInviteFriend}
          onRedeem={doRedeemFriend}
          onRemove={doRemoveFriend}
        />
      ) : activeTab === 'groups' ? (
        <GroupsTab
          groups={groups}
          loading={groupsLoading}
          meId={ownerId ?? ''}
          onCreate={doCreateGroup}
          onRedeem={doRedeemGroup}
          onLeaveOrRemove={doLeaveOrRemoveGroupMember}
          groupEvents={groupEvents}
          groupEventsLoading={groupEventsLoading}
          onGroupEventChanged={upsertGroupEvent}
          onLeaveGroupEvent={doLeaveGroupEvent}
        />
      ) : (
      <>
      <View style={styles.header}>
        <View style={{ flex: 1 }}>
          <Text style={styles.heading} numberOfLines={1}>My Carpools</Text>
          <View style={{ flexDirection: 'row', alignItems: 'center' }}>
            <Pressable onPress={() => setViewingOwnProfile(true)} hitSlop={6}>
              <Text style={styles.logout}>{username}</Text>
            </Pressable>
            <Text style={styles.logout}> · </Text>
            <Pressable onPress={logout} hitSlop={6}>
              <Text style={styles.logout}>Log out</Text>
            </Pressable>
          </View>
        </View>
        <Pressable onPress={() => setChatListOpen(true)} style={styles.gearBtn} hitSlop={6}>
          <Text style={styles.gearIcon}>💬</Text>
          {totalUnread > 0 && (
            <View style={styles.headerBadge}>
              <Text style={styles.headerBadgeText}>{totalUnread > 9 ? '9+' : totalUnread}</Text>
            </View>
          )}
        </Pressable>
        <Pressable onPress={openRedeem} style={styles.gearBtn} hitSlop={6}>
          <Text style={styles.gearIcon}>🔑</Text>
        </Pressable>
        <Pressable onPress={() => setProfileVisible(true)} style={styles.gearBtn} hitSlop={6}>
          <Text style={styles.gearIcon}>⚙</Text>
        </Pressable>
        <Pressable onPress={() => openForm()} style={styles.addChip}>
          <Text style={styles.addChipText}>+ Add event</Text>
        </Pressable>
      </View>

      <CarpoolMap
        trips={mapTrips}
        carpools={mapCarpools}
        unconfirmedCarpools={unconfirmedCarpools}
        soloRoutes={mapSoloRoutes}
        previewRoutes={mapPreviewRoutes}
        photosById={mapPhotos}
        avatarsById={mapAvatars}
        homeFallback={home}
        meId={meId}
        selectedId={null}
        onSelect={() => {}}
        placeMode={placing}
        pendingHome={pendingHome}
        onPlace={onPlace}
        focusToken={focusToken}
        pendingCarpools={pendingForSelected}
        liveDriver={selected?.driver_location ?? null}
      />
      <Legend />

      <ScrollView style={styles.results} contentContainerStyle={{ paddingBottom: 32 }}>
        {error && (
          <View style={styles.errorBox}>
            <Text style={styles.errorText}>{error}</Text>
            <Text style={styles.errorHint}>
              Is the backend running? (uvicorn app.main:app --reload)
            </Text>
          </View>
        )}

        {doneConfirmations.length > 0 && (
          <View style={{ marginBottom: 4 }}>
            <Text style={styles.sectionTitle}>Ride done?</Text>
            {doneConfirmations.map((c) => (
              <View key={c.request_id} style={styles.doneConfirmCard}>
                <Text style={styles.doneConfirmText} numberOfLines={2}>
                  {c.counterpart_username ?? 'Someone'} marked this ride as done — is it done for you too?
                </Text>
                <View style={{ flexDirection: 'row', gap: 10, marginTop: 10 }}>
                  <Pressable onPress={() => dismissDoneConfirmation(c.request_id)} style={styles.doneConfirmNo}>
                    <Text style={styles.doneConfirmNoText}>Not yet</Text>
                  </Pressable>
                  <Pressable onPress={() => confirmRideDone(c)} style={styles.doneConfirmYes}>
                    <Text style={styles.doneConfirmYesText}>✓ Yes, done</Text>
                  </Pressable>
                </View>
              </View>
            ))}
          </View>
        )}

        {notices.length > 0 && (
          <View style={{ marginBottom: 4 }}>
            <Text style={styles.sectionTitle}>Cancellations</Text>
            {notices.map((n) => (
              <View key={n.id} style={styles.noticeCard}>
                <View style={{ flex: 1 }}>
                  <Text style={styles.noticeText} numberOfLines={2}>
                    {n.cancelled_by_username ?? n.counterpart_username ?? 'Someone'}
                    {n.trip.role === 'driver' ? ' (your driver)' : ' (a rider)'} cancelled
                    {n.message ? `: “${n.message}”` : '.'}
                  </Text>
                </View>
                <Pressable onPress={() => dismissNotice(n.id)} hitSlop={8} style={styles.removeBtn}>
                  <Text style={styles.removeText}>✕</Text>
                </Pressable>
              </View>
            ))}
          </View>
        )}

        {incoming.length > 0 && (
          <View style={{ marginBottom: 4 }}>
            <Text style={styles.sectionTitle}>Ride requests ({incoming.length})</Text>
            {incoming.map((r) => (
              <RequestCard
                key={r.id}
                request={r}
                busy={respondingId === r.id}
                onRespond={(d) => respondToRequest(r.id, d)}
                onOpen={() => setDetail({ kind: 'request', request: r })}
              />
            ))}
          </View>
        )}

        {editNotices.length > 0 && (
          <View style={{ marginBottom: 4 }}>
            {editNotices.map((n) => (
              <View key={n.request_id} style={styles.editNoticeCard}>
                <View style={{ flex: 1 }}>
                  <Text style={styles.editNoticeText} numberOfLines={2}>
                    {n.counterpart_username ?? 'Someone'} changed their event — your ride's details may have moved.
                  </Text>
                </View>
                <Pressable onPress={() => dismissEditNoticeHandler(n.request_id)} hitSlop={8} style={styles.removeBtn}>
                  <Text style={styles.removeText}>✕</Text>
                </Pressable>
              </View>
            ))}
          </View>
        )}

        {initLoading ? (
          <ActivityIndicator style={{ marginTop: 24 }} />
        ) : events.length === 0 ? (
          <View style={styles.empty}>
            <Text style={styles.emptyTitle}>No events yet</Text>
            <Text style={styles.emptyBody}>
              Add an event (school, practice…) as a rider or driver, and it'll match automatically.
            </Text>
            <Pressable onPress={() => openForm()} style={styles.button}>
              <Text style={styles.buttonText}>+ Add your first event</Text>
            </Pressable>
          </View>
        ) : (
          <>
            <Text style={styles.sectionTitle}>Your events</Text>
            {groupEventsByConfirmation(activeEvents).map((group) => (
              <View key={group.label} style={{ marginBottom: 4 }}>
                <Text style={[styles.agendaDayLabel, { color: group.color }]}>{group.label}</Text>
                {group.events.map((e) => (
                  <View key={e.id}>
                    <EventRow
                      event={e}
                      selected={e.id === selectedId}
                      changed={changedEvents[e.id] ?? 0}
                      onSelect={() => setSelectedId(e.id)}
                      onDetails={() => openDetails(e)}
                      onChooseDriver={() => openPicker(e)}
                      onRemove={() => removeEvent(e.id)}
                    />
                    {isConfirmedEvent(e) && e.your_carpool && (
                      <ConfirmedSummary carpool={e.your_carpool} meId={e.trip.id} />
                    )}
                  </View>
                ))}
              </View>
            ))}

            {/* This "what's next" panel is about whether a full carpool
                exists yet (selCarpool), NOT whether the event itself reads
                as "Confirmed" — a driver's own event is confirmed the
                moment they create it (see isConfirmedEvent), but they still
                want this "waiting for riders" info until someone's actually
                accepted, so it's gated on the carpool directly. */}
            {selected && !selCarpool && (() => {
              const isRider = selected.trip.role === 'rider';
              const reqStatus = selected.request_status;
              const waiting = isRider && reqStatus === 'pending';
              const declined = isRider && reqStatus === 'declined';
              const choosing = isRider && !reqStatus;
              const driverName = selected.driver_username ?? 'the driver';
              return (
                <View style={{ marginTop: 8 }}>
                  {waiting ? (
                    (() => {
                      const pendingCount = selected.outgoing_requests.filter((o) => o.status === 'pending').length;
                      return (
                        <>
                          <View style={styles.waiting}>
                            <Text style={styles.waitingTitle}>
                              {pendingCount > 1
                                ? `⏳ Waiting on ${pendingCount} drivers`
                                : `⏳ Waiting for ${driverName} to accept`}
                            </Text>
                            <Text style={styles.waitingBody}>
                              {pendingCount > 1
                                ? "Whoever accepts first gives you the ride — the other requests are dropped automatically."
                                : `We sent your request to ${driverName}. You'll see the full carpool here once they accept.`}
                            </Text>
                          </View>
                          {/* Asking another driver, or choosing one for the first
                              time, is now an unambiguous action on THIS event's
                              OWN row above (and inside its detail sheet) — no
                              button duplicated here, since with several rider
                              events a shared button at the bottom of the screen
                              couldn't say which one it would act on. */}
                        </>
                      );
                    })()
                  ) : choosing || declined ? null : (
                    <View style={styles.noMatch}>
                      <Text style={styles.noMatchTitle}>
                        {isRider ? 'No match yet' : 'Waiting for riders'}
                      </Text>
                      <Text style={styles.noMatchBody}>
                        {!isRider
                          ? `Riders heading to ${selected.trip.destination.label} will ask you for a seat — their requests appear at the top of this screen.${
                              others.length > 0 ? ` (${others.length} heading your way.)` : ''
                            }`
                          : others.length > 0
                          ? `${others.length} other${others.length === 1 ? ' is' : 's are'} heading to ${
                              selected.trip.destination.label
                            }.`
                          : 'Nobody is heading to your destination yet.'}
                      </Text>
                      {/* Driver's "Find riders to invite" is now on the event's
                          OWN row above, for the same multi-event reason. */}
                    </View>
                  )}
                </View>
              );
            })()}
            {pastEvents.length > 0 && (
              <Pressable onPress={() => setHistoryOpen(true)} style={[styles.historyLink, { marginTop: 20 }]}>
                <Text style={styles.historyLinkText}>
                  📜 {pastEvents.length} past event{pastEvents.length > 1 ? 's' : ''} — view history ›
                </Text>
              </Pressable>
            )}
          </>
        )}
      </ScrollView>
      </>
      )}

      <View style={styles.bottomTabBar}>
        <Pressable
          onPress={() => setActiveTab('events')}
          style={styles.bottomTabBtn}
          hitSlop={4}
        >
          <Text style={[styles.bottomTabIcon, activeTab === 'events' && styles.bottomTabIconActive]}>📋</Text>
          <Text style={[styles.bottomTabLabel, activeTab === 'events' && styles.bottomTabLabelActive]}>Events</Text>
        </Pressable>
        <Pressable
          onPress={() => setActiveTab('calendar')}
          style={styles.bottomTabBtn}
          hitSlop={4}
        >
          <Text style={[styles.bottomTabIcon, activeTab === 'calendar' && styles.bottomTabIconActive]}>📅</Text>
          <Text style={[styles.bottomTabLabel, activeTab === 'calendar' && styles.bottomTabLabelActive]}>Calendar</Text>
        </Pressable>
        <Pressable
          onPress={() => setActiveTab('friends')}
          style={styles.bottomTabBtn}
          hitSlop={4}
        >
          <Text style={[styles.bottomTabIcon, activeTab === 'friends' && styles.bottomTabIconActive]}>🤝</Text>
          <Text style={[styles.bottomTabLabel, activeTab === 'friends' && styles.bottomTabLabelActive]}>Friends</Text>
        </Pressable>
        <Pressable
          onPress={() => setActiveTab('groups')}
          style={styles.bottomTabBtn}
          hitSlop={4}
        >
          <Text style={[styles.bottomTabIcon, activeTab === 'groups' && styles.bottomTabIconActive]}>👪</Text>
          <Text style={[styles.bottomTabLabel, activeTab === 'groups' && styles.bottomTabLabelActive]}>Groups</Text>
        </Pressable>
      </View>

      <DetailModal
        detail={detail}
        meId={detail?.kind === 'event' ? detail.event.trip.id : null}
        owner={token}
        pendingRequests={incoming}
        respondingId={respondingId}
        onRespond={(id, d) => {
          // Only close the sheet for the dedicated request-detail view — for
          // an invite answered from inside its own EVENT's detail, leave the
          // sheet open; `refresh()`'s live-sync (see the cancel-member fix)
          // updates it in place to reflect the new accepted/declined state.
          if (detail?.kind === 'request') setDetail(null);
          respondToRequest(id, d);
        }}
        onFocus={focusMember}
        onChoose={(e) => { setDetail(null); openPicker(e); }}
        onCancel={startCancel}
        onCancelAllRiders={cancelAllRiders}
        onCancelRequest={cancelOneAsk}
        onCancelMember={cancelAcceptedRider}
        onChat={openChat}
        onInvite={(e) => { setDetail(null); openInvite(e); }}
        onEdit={(e) => { setDetail(null); openEditForm(e); }}
        onOpenRequest={(r) => setDetail({ kind: 'request', request: r })}
        onRefresh={() => { if (token) refresh(token); }}
        onClose={() => setDetail(null)}
        viewerHome={home}
        myPhoto={profile?.photo_base64 ?? null}
        myAvatar={profile?.avatar_emoji ?? null}
      />

      <CancelModal
        target={cancelling}
        busy={cancelBusy}
        message={cancelMsg}
        onMessage={setCancelMsg}
        onConfirm={confirmCancel}
        onClose={() => setCancelling(null)}
      />

      <RedeemInviteModal
        visible={redeemOpen}
        code={redeemCode}
        preview={redeemPreview}
        loading={redeemLoading}
        error={redeemError}
        onCode={setRedeemCode}
        onContinue={continueRedeem}
        onClose={() => setRedeemOpen(false)}
      />

      <InfoModal message={successMessage} onClose={() => setSuccessMessage(null)} />

      {profileVisible && token && (
        <ProfileScreen
          owner={token}
          username={username}
          required={profileComplete === false}
          onClose={() => setProfileVisible(false)}
          onDeleteAccount={deleteAccountAndLogout}
          onSaved={(p) => {
            setProfile(p);
            if (p.home_lat != null && p.home_lng != null) {
              setHome({ lat: p.home_lat, lng: p.home_lng, label: p.home_label ?? undefined });
            }
          }}
        />
      )}

      {viewingOwnProfile && profile && ownerId && (
        <ProfileViewModal
          contact={contactFromProfile(profile, ownerId)}
          displayName={username}
          isDriver={driverReady}
          viewerHome={home}
          onClose={() => setViewingOwnProfile(false)}
        />
      )}

      {ownerId && (
        <ChatModal
          owner={ownerId}
          counterpartOwner={chat?.counterpartOwner ?? null}
          title={chat?.title ?? ''}
          onViewRequest={viewRequestFromChat}
          onClose={() => { setChat(null); if (ownerId) refresh(ownerId); }}
        />
      )}

      <ChatListModal
        visible={chatListOpen}
        chats={chats}
        onOpen={(counterpartOwner, title) => { setChatListOpen(false); openChat(counterpartOwner, title); }}
        onClose={() => setChatListOpen(false)}
      />

      <PastEventsModal
        visible={historyOpen}
        events={pastEvents}
        onRemove={removePastEvent}
        onRemoveAll={removeAllPastEvents}
        onClose={() => setHistoryOpen(false)}
      />

      <DriverPicker
        event={picking}
        owner={ownerId}
        mode={pickerMode}
        candidates={candidates}
        loading={candLoading}
        sendingTo={sendingTo}
        message={pickMessage}
        onMessage={setPickMessage}
        onSend={sendPick}
        onClose={() => setPicking(null)}
        viewerHome={home}
        myPhoto={profile?.photo_base64 ?? null}
        myAvatar={profile?.avatar_emoji ?? null}
      />

      {formVisible && ownerId && (
        <AddTripForm
          key={formInstanceKey}
          owner={ownerId}
          myName={username}
          myPhoto={profile?.photo_base64 ?? null}
          myAvatar={profile?.avatar_emoji ?? null}
          placing={placing}
          pendingHome={pendingHome}
          savedHomeLabel={home?.label ?? null}
          prefill={eventPrefill}
          editing={editingEvent ? editInitFromEvent(editingEvent) : null}
          riderReady={riderReady}
          driverReady={driverReady}
          onTogglePlacing={togglePlacing}
          onPickLocation={onPlace}
          onAdd={addEvent}
          onUpdate={updateEventAction}
          onClose={closeForm}
        />
      )}

      {busyOverlay !== 'idle' && (
        <View style={styles.busyOverlay}>
          {busyOverlay === 'working' ? (
            <ActivityIndicator size="large" color="#fff" />
          ) : (
            <>
              <Text style={styles.busyOverlayCheck}>✓</Text>
              <Text style={styles.busyOverlayText}>Done</Text>
            </>
          )}
        </View>
      )}
    </View>
    </PeopleContext.Provider>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#f7f8fc' },
  bottomTabBar: {
    flexDirection: 'row', borderTopWidth: 1, borderTopColor: '#e5e7eb',
    backgroundColor: '#fff', paddingTop: 8, paddingBottom: 22,
  },
  bottomTabBtn: { flex: 1, alignItems: 'center', gap: 2 },
  bottomTabIcon: { fontSize: 20, opacity: 0.45 },
  bottomTabIconActive: { opacity: 1 },
  bottomTabLabel: { fontSize: 11, color: '#94a3b8', fontFamily: 'Nunito_600SemiBold', fontWeight: '600' },
  bottomTabLabelActive: { color: '#3B6FF0', fontFamily: 'Nunito_800ExtraBold', fontWeight: '800' },
  busyOverlay: {
    position: 'absolute', left: 0, right: 0, top: 0, bottom: 0,
    backgroundColor: 'rgba(15,23,42,0.55)', alignItems: 'center', justifyContent: 'center', gap: 8,
  },
  busyOverlayCheck: { fontSize: 48, color: '#4ade80', fontFamily: 'Nunito_800ExtraBold', fontWeight: '800' },
  busyOverlayText: { fontSize: 16, color: '#fff', fontFamily: 'Nunito_700Bold', fontWeight: '700' },
  header: {
    paddingTop: 20, paddingHorizontal: 20, paddingBottom: 14, backgroundColor: '#fff',
    flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center',
  },
  historyScreen: { flex: 1, backgroundColor: '#fff', paddingHorizontal: 16, paddingTop: 56, paddingBottom: 8 },
  historyTitle: { fontSize: 18, fontFamily: 'Nunito_800ExtraBold', fontWeight: '800', color: '#111' },
  historyLink: { paddingVertical: 8, marginBottom: 4 },
  historyLinkText: { fontSize: 13, color: '#64748b', fontFamily: 'Nunito_600SemiBold', fontWeight: '600' },
  subtleLinkBtn: { marginTop: 14, alignSelf: 'flex-start', paddingVertical: 4 },
  subtleLinkText: { fontSize: 13, color: '#3B6FF0', fontFamily: 'Nunito_600SemiBold', fontWeight: '600' },
  nudgeBtn: {
    alignSelf: 'flex-start', borderWidth: 1, borderColor: '#3B6FF0', borderRadius: 18,
    paddingHorizontal: 14, paddingVertical: 8,
  },
  nudgeBtnSent: { borderColor: '#16a34a', backgroundColor: '#f0fdf4' },
  nudgeBtnText: { fontSize: 13, color: '#3B6FF0', fontFamily: 'Nunito_700Bold', fontWeight: '700' },
  nudgeBtnTextSent: { color: '#15803d' },
  saveOrderBtnSubtle: { borderColor: '#16a34a' },
  saveOrderBtnSubtleText: { color: '#15803d' },
  pastEventRow: {
    flexDirection: 'row', alignItems: 'center', paddingVertical: 12,
    borderBottomWidth: 1, borderBottomColor: '#f1f5f9', gap: 12,
  },
  pastEventTitle: { fontSize: 15, fontFamily: 'Nunito_700Bold', fontWeight: '700', color: '#475569' },
  pastEventSub: { fontSize: 12, color: '#94a3b8', marginTop: 2 },
  pastEventDelete: { fontSize: 13, color: '#b91c1c', fontFamily: 'Nunito_700Bold', fontWeight: '700' },
  deleteAllBtn: { alignSelf: 'flex-end', paddingVertical: 8, marginBottom: 4 },
  heading: { fontSize: 20, fontFamily: 'Nunito_800ExtraBold', fontWeight: '800', color: '#181b34' },
  logout: { fontSize: 12, color: '#8b93a7', marginTop: 1, fontFamily: 'Nunito_600SemiBold', fontWeight: '600' },
  addChip: {
    paddingHorizontal: 14, paddingVertical: 9, backgroundColor: '#3B6FF0', borderRadius: 18,
    shadowColor: '#3B6FF0', shadowOpacity: 0.3, shadowRadius: 6, shadowOffset: { width: 0, height: 2 },
    elevation: 2,
  },
  addChipText: { color: '#fff', fontSize: 13, fontFamily: 'Nunito_700Bold', fontWeight: '700' },
  gearBtn: {
    width: 32, height: 32, borderRadius: 16, alignItems: 'center', justifyContent: 'center',
    backgroundColor: '#f1f3f9', marginRight: 6,
  },
  gearIcon: { fontSize: 15 },
  headerBadge: {
    position: 'absolute', top: -4, right: -4, minWidth: 18, height: 18, borderRadius: 9,
    backgroundColor: '#ef4444', alignItems: 'center', justifyContent: 'center', paddingHorizontal: 4,
  },
  headerBadgeText: { color: '#fff', fontSize: 11, fontFamily: 'Nunito_800ExtraBold', fontWeight: '800' },

  legend: {
    flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap',
    paddingHorizontal: 20, paddingVertical: 10, gap: 12,
    backgroundColor: '#fff',
  },
  legendItem: { fontSize: 12, color: '#6b7280', fontFamily: 'Nunito_600SemiBold', fontWeight: '600' },
  legendDivider: { width: 1, height: 14, backgroundColor: '#e2e5ee' },
  legendSwatchRow: { flexDirection: 'row', alignItems: 'center', gap: 5 },
  legendSwatch: { width: 12, height: 4, borderRadius: 2 },

  results: { flex: 1, paddingHorizontal: 20 },
  sectionTitle: {
    fontSize: 13, fontFamily: 'Nunito_700Bold', fontWeight: '700', color: '#888', textTransform: 'uppercase',
    letterSpacing: 0.5, marginTop: 14, marginBottom: 8,
  },
  agendaDayLabel: {
    fontSize: 12, fontFamily: 'Nunito_800ExtraBold', fontWeight: '800', color: '#4f46e5', marginTop: 10, marginBottom: 4,
  },

  empty: { marginTop: 24, alignItems: 'center', paddingHorizontal: 10 },
  emptyTitle: { fontSize: 18, fontFamily: 'Nunito_700Bold', fontWeight: '700', color: '#111' },
  emptyBody: { fontSize: 14, color: '#64748b', textAlign: 'center', marginTop: 6, marginBottom: 16 },
  button: {
    backgroundColor: '#3B6FF0', paddingVertical: 14, paddingHorizontal: 20, borderRadius: 14,
    alignItems: 'center',
  },
  buttonText: { color: '#fff', fontSize: 16, fontFamily: 'Nunito_600SemiBold', fontWeight: '600' },
  saveOrderBtn: { backgroundColor: '#16a34a' },

  eventRow: {
    flexDirection: 'row', alignItems: 'center', gap: 10,
    paddingVertical: 14, paddingHorizontal: 14, marginBottom: 10,
    borderRadius: 16, borderWidth: 1, borderColor: '#eef0f6', backgroundColor: '#fff',
    shadowColor: '#1e293b', shadowOpacity: 0.06, shadowRadius: 8, shadowOffset: { width: 0, height: 2 },
    elevation: 2,
  },
  eventRowOn: { borderColor: '#c7d6fb', backgroundColor: '#f5f8ff' },
  eventRowHover: { borderColor: '#c7d6fb', backgroundColor: '#f9fafe' },
  eventTitle: { fontSize: 15, fontFamily: 'Nunito_700Bold', fontWeight: '700', color: '#111' },
  eventSub: { fontSize: 12, color: '#64748b', marginTop: 2 },
  eventPendingInvite: { fontSize: 12, color: '#b45309', fontFamily: 'Nunito_700Bold', fontWeight: '700', marginTop: 2 },
  confirmedLine: { fontSize: 12, color: '#15803d', fontFamily: 'Nunito_700Bold', fontWeight: '700', marginTop: 3 },
  rowActionLine: { fontSize: 12, color: '#3B6FF0', fontFamily: 'Nunito_700Bold', fontWeight: '700', marginTop: 3 },
  rowActionBox: { borderRadius: 6, marginLeft: -4, marginTop: 1, paddingHorizontal: 4, paddingVertical: 1 },
  rowActionBoxHover: { backgroundColor: '#eff6ff' },
  askRow: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between',
    paddingVertical: 8, borderBottomWidth: 1, borderBottomColor: '#f1f5f9',
  },
  askName: { flex: 1, fontSize: 14, color: '#0f172a' },
  askCancel: { fontSize: 13, fontFamily: 'Nunito_700Bold', fontWeight: '700', color: '#b91c1c', paddingLeft: 12 },
  inviteAccept: { fontSize: 13, fontFamily: 'Nunito_700Bold', fontWeight: '700', color: '#15803d' },
  chatBtn: {
    backgroundColor: '#eff6ff', borderWidth: 1, borderColor: '#bfdbfe',
    borderRadius: 10, paddingVertical: 12, alignItems: 'center',
  },
  chatBtnText: { color: '#1d4ed8', fontSize: 15, fontFamily: 'Nunito_700Bold', fontWeight: '700' },
  chatRow: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between',
    backgroundColor: '#eff6ff', borderWidth: 1, borderColor: '#bfdbfe',
    borderRadius: 10, paddingVertical: 11, paddingHorizontal: 14, marginBottom: 8,
  },
  chatRowName: { color: '#1d4ed8', fontSize: 15, fontFamily: 'Nunito_700Bold', fontWeight: '700', flex: 1 },
  chatRowBadge: {
    minWidth: 20, height: 20, borderRadius: 10, backgroundColor: '#ef4444',
    alignItems: 'center', justifyContent: 'center', paddingHorizontal: 6,
  },
  chatRowBadgeText: { color: '#fff', fontSize: 12, fontFamily: 'Nunito_800ExtraBold', fontWeight: '800' },
  removeBtn: { paddingHorizontal: 4 },
  removeText: { fontSize: 16, color: '#94a3b8' },

  summary: {
    flexDirection: 'row', alignItems: 'center', backgroundColor: '#ecfdf5',
    borderRadius: 16, borderWidth: 1, borderColor: '#a7f3d0',
    paddingVertical: 14, marginTop: -2, marginBottom: 10, marginHorizontal: 2,
  },
  summaryItem: { flex: 1, alignItems: 'center' },
  summaryDivider: { width: 1, alignSelf: 'stretch', backgroundColor: '#a7f3d0' },
  summaryLabel: { fontSize: 12, color: '#047857', fontFamily: 'Nunito_600SemiBold', fontWeight: '600' },
  summaryTime: { fontSize: 24, color: '#065f46', fontFamily: 'Nunito_800ExtraBold', fontWeight: '800', marginTop: 2, fontVariant: ['tabular-nums'] },
  summaryGrace: { fontSize: 12, color: '#047857', fontFamily: 'Nunito_600SemiBold', fontWeight: '600', fontVariant: ['tabular-nums'] },
  itineraryToggle: { alignItems: 'center', paddingVertical: 6, marginBottom: 6 },
  itineraryToggleText: { fontSize: 12, color: '#3B6FF0', fontFamily: 'Nunito_700Bold', fontWeight: '700' },


  noMatch: {
    backgroundColor: '#fffbeb', borderRadius: 12, padding: 16,
    borderWidth: 1, borderColor: '#fde68a',
  },
  noMatchTitle: { fontSize: 16, fontFamily: 'Nunito_700Bold', fontWeight: '700', color: '#92400e' },
  noMatchBody: { fontSize: 14, color: '#a16207', marginTop: 6 },

  waiting: {
    backgroundColor: '#fff7ed', borderRadius: 12, padding: 16,
    borderWidth: 1, borderColor: '#fed7aa',
  },
  waitingTitle: { fontSize: 16, fontFamily: 'Nunito_700Bold', fontWeight: '700', color: '#9a3412' },
  waitingBody: { fontSize: 14, color: '#c2410c', marginTop: 6 },

  reqCard: {
    flexDirection: 'row', alignItems: 'center', gap: 8,
    backgroundColor: '#eff6ff', borderRadius: 12, padding: 12, marginBottom: 8,
    borderWidth: 1, borderColor: '#bfdbfe',
  },
  reqWho: { fontSize: 14, fontFamily: 'Nunito_700Bold', fontWeight: '700', color: '#1e3a8a' },
  reqMeta: { fontSize: 12, color: '#3b6fb5', marginTop: 2 },
  reqBtn: { paddingHorizontal: 12, paddingVertical: 8, borderRadius: 8 },
  reqAccept: { backgroundColor: '#16a34a' },
  reqAcceptText: { color: '#fff', fontSize: 13, fontFamily: 'Nunito_700Bold', fontWeight: '700', textAlign: 'center' },
  reqDecline: { backgroundColor: '#fff', borderWidth: 1, borderColor: '#cbd5e1' },
  reqDeclineText: { color: '#475569', fontSize: 13, fontFamily: 'Nunito_700Bold', fontWeight: '700', textAlign: 'center' },
  reqDetails: { fontSize: 11, color: '#3B6FF0', fontFamily: 'Nunito_600SemiBold', fontWeight: '600', marginTop: 3 },
  reqDoesntFit: { fontSize: 11, color: '#b45309', fontFamily: 'Nunito_700Bold', fontWeight: '700', marginTop: 3 },

  handleRow: {
    flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8,
  },
  close: { fontSize: 15, color: '#3B6FF0', fontFamily: 'Nunito_600SemiBold', fontWeight: '600' },

  modalBackdrop: { flex: 1, backgroundColor: 'rgba(0,0,0,0.35)' },
  modalSheet: {
    maxHeight: '82%', backgroundColor: '#fff', borderTopLeftRadius: 18, borderTopRightRadius: 18,
    paddingHorizontal: 20, paddingTop: 12, paddingBottom: 8,
  },
  modalTitle: { fontSize: 18, fontFamily: 'Nunito_800ExtraBold', fontWeight: '800', color: '#111', flex: 1, marginRight: 12 },
  modalBtnRow: { flexDirection: 'row', gap: 10, marginTop: 18 },

  detailRow: {
    flexDirection: 'row', justifyContent: 'space-between', alignItems: 'flex-start',
    paddingVertical: 10, borderBottomWidth: 1, borderBottomColor: '#f1f5f9',
  },
  detailLabel: { fontSize: 13, color: '#64748b', fontFamily: 'Nunito_600SemiBold', fontWeight: '600' },
  detailValue: { fontSize: 14, color: '#111', fontFamily: 'Nunito_700Bold', fontWeight: '700', flexShrink: 1, textAlign: 'right', marginLeft: 12 },

  addedBox: {
    marginTop: 14, backgroundColor: '#fff7ed', borderRadius: 10, padding: 12,
    borderWidth: 1, borderColor: '#fed7aa',
  },
  addedText: { fontSize: 14, color: '#9a3412', fontFamily: 'Nunito_700Bold', fontWeight: '700' },
  previewEta: { fontSize: 14, color: '#065f46', fontFamily: 'Nunito_700Bold', fontWeight: '700', marginTop: 4 },
  liveLocation: { fontSize: 13, color: '#1f2937', fontFamily: 'Nunito_600SemiBold', fontWeight: '600', marginTop: 6 },
  star: { fontSize: 28, color: '#f59e0b' },

  tripSummaryCard: {
    backgroundColor: '#eef2ff', borderRadius: 14, padding: 18,
    borderWidth: 1, borderColor: '#c7d2fe', marginBottom: 4,
  },
  tripSummaryTitle: { fontSize: 17, fontFamily: 'Nunito_700Bold', fontWeight: '700', color: '#3730a3' },
  tripSummaryLine: { fontSize: 15, color: '#4338ca', marginTop: 4, lineHeight: 21 },
  tripSummaryAvatar: { width: 40, height: 40, borderRadius: 20 },
  editEventBtn: { alignSelf: 'flex-end', marginTop: 10 },
  editEventBtnText: { fontSize: 13, color: '#3B6FF0', fontFamily: 'Nunito_700Bold', fontWeight: '700' },
  detailStatus: { marginTop: 14, borderWidth: 1, borderRadius: 10, padding: 12 },
  detailStatusText: { fontSize: 15, fontFamily: 'Nunito_800ExtraBold', fontWeight: '800' },
  detailStatusVisibility: { fontSize: 12, fontFamily: 'Nunito_700Bold', fontWeight: '700', color: '#64748b' },
  detailStatusSub: { fontSize: 13, color: '#64748b', marginTop: 4 },

  memberRow: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between',
    paddingVertical: 11, borderBottomWidth: 1, borderBottomColor: '#f1f5f9',
  },
  memberAvatar: { width: 36, height: 36, borderRadius: 18, marginRight: 10 },
  memberAvatarEmojiWrap: { backgroundColor: '#f1f5f9', alignItems: 'center', justifyContent: 'center' },
  memberAvatarEmoji: { fontSize: 18 },
  memberName: { fontSize: 14, color: '#111', fontFamily: 'Nunito_700Bold', fontWeight: '700' },
  memberHandle: { fontSize: 11, color: '#94a3b8', marginTop: 1 },
  memberContact: { fontSize: 12, color: '#3B6FF0', marginTop: 2 },
  memberMap: { fontSize: 12, color: '#3B6FF0', fontFamily: 'Nunito_600SemiBold', fontWeight: '600' },

  pviUsername: { fontSize: 13, color: '#94a3b8', textAlign: 'center', marginTop: 2 },
  pviLine: { fontSize: 14, color: '#334155', textAlign: 'center', marginTop: 8 },
  pviBio: { fontSize: 14, color: '#475569', textAlign: 'center', marginTop: 10, fontStyle: 'italic' },
  pviEmpty: { fontSize: 13, color: '#94a3b8', textAlign: 'center', marginTop: 10 },
  pviCloseBtn: { marginTop: 18, alignItems: 'center', paddingVertical: 10 },
  pviCloseText: { color: '#3B6FF0', fontSize: 15, fontFamily: 'Nunito_700Bold', fontWeight: '700' },

  previewMap: { borderRadius: 12, overflow: 'hidden', marginBottom: 8 },
  soloRouteEta: { fontSize: 12, color: '#64748b', marginBottom: 8 },
  previewLoading: { height: 200, alignItems: 'center', justifyContent: 'center', backgroundColor: '#f1f5f9', gap: 8 },
  previewHint: { fontSize: 12, color: '#64748b', marginBottom: 8 },
  pickerSub: { fontSize: 13, color: '#64748b', marginBottom: 10 },
  pickerEmpty: { fontSize: 14, color: '#64748b', marginTop: 20, textAlign: 'center' },
  msgInput: {
    borderWidth: 1, borderColor: '#d1d5db', borderRadius: 10, paddingHorizontal: 12,
    paddingVertical: 10, fontSize: 14, color: '#111', minHeight: 44, marginBottom: 10,
  },
  candRow: {
    flexDirection: 'row', alignItems: 'center', gap: 8,
    paddingVertical: 12, borderBottomWidth: 1, borderBottomColor: '#f1f5f9',
  },
  candAvatar: { width: 48, height: 48, borderRadius: 24, marginBottom: 6 },
  candName: { fontSize: 15, fontFamily: 'Nunito_700Bold', fontWeight: '700', color: '#111' },
  candMeta: { fontSize: 12, color: '#64748b', marginTop: 2 },

  msgBox: {
    marginTop: 14, backgroundColor: '#eff6ff', borderRadius: 10, padding: 12,
    borderWidth: 1, borderColor: '#bfdbfe',
  },
  msgFrom: { fontSize: 12, color: '#3b6fb5', fontFamily: 'Nunito_700Bold', fontWeight: '700' },
  msgText: { fontSize: 14, color: '#1e3a8a', marginTop: 3, fontStyle: 'italic' },

  changedBadge: { fontSize: 12, color: '#b45309', fontFamily: 'Nunito_700Bold', fontWeight: '700', marginTop: 3 },
  inviteBadge: { fontSize: 12, color: '#3B6FF0', fontFamily: 'Nunito_700Bold', fontWeight: '700', marginTop: 3 },
  unreadBadge: { fontSize: 12, color: '#dc2626', fontFamily: 'Nunito_800ExtraBold', fontWeight: '800', marginTop: 3 },
  newMatchBadge: { fontSize: 12, color: '#0d9488', fontFamily: 'Nunito_700Bold', fontWeight: '700', marginTop: 3 },
  invitedRow: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between',
    paddingVertical: 9, borderBottomWidth: 1, borderBottomColor: '#f1f5f9',
  },
  invitedName: { fontSize: 14, color: '#334155', fontFamily: 'Nunito_600SemiBold', fontWeight: '600', flex: 1, marginRight: 12 },
  invitedCancel: { fontSize: 13, color: '#b91c1c', fontFamily: 'Nunito_700Bold', fontWeight: '700' },

  inviteBox: {
    marginTop: 14, backgroundColor: '#f5f3ff', borderRadius: 10, padding: 12,
    borderWidth: 1, borderColor: '#ddd6fe',
  },
  inviteBoxLabel: { fontSize: 12, color: '#6d28d9', fontFamily: 'Nunito_700Bold', fontWeight: '700' },
  inviteBoxRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginTop: 6 },
  inviteBoxCode: { fontSize: 22, fontFamily: 'Nunito_800ExtraBold', fontWeight: '800', color: '#4c1d95', letterSpacing: 2 },
  inviteBoxShareBtn: {
    paddingHorizontal: 14, paddingVertical: 8, borderRadius: 8, backgroundColor: '#7c3aed',
  },
  inviteBoxShareText: { color: '#fff', fontSize: 13, fontFamily: 'Nunito_700Bold', fontWeight: '700' },
  inviteBoxCopyBtn: {
    paddingHorizontal: 14, paddingVertical: 8, borderRadius: 8,
    borderWidth: 1, borderColor: '#7c3aed', backgroundColor: '#fff',
  },
  inviteBoxCopyText: { color: '#7c3aed', fontSize: 13, fontFamily: 'Nunito_700Bold', fontWeight: '700' },
  inviteRedeemed: { fontSize: 12, color: '#15803d', fontFamily: 'Nunito_700Bold', fontWeight: '700', marginTop: 8 },

  invitePreviewCard: {
    marginTop: 4, backgroundColor: '#eef2ff', borderRadius: 10, padding: 10,
    borderWidth: 1, borderColor: '#c7d2fe',
  },
  invitePreviewLine: { fontSize: 13, color: '#3730a3', fontFamily: 'Nunito_600SemiBold', fontWeight: '600', marginTop: 2 },
  invitePreviewTitle: { fontSize: 15, color: '#3730a3', fontFamily: 'Nunito_700Bold', fontWeight: '700' },
  invitePreviewMap: { borderRadius: 10, overflow: 'hidden', marginTop: 8 },
  invitePreviewHint: { fontSize: 12, color: '#4338ca', marginTop: 6 },

  pendingCard: {
    marginTop: 8, backgroundColor: '#fffbeb', borderRadius: 16, padding: 14,
    borderWidth: 1, borderColor: '#fde68a',
  },
  pendingCardHeader: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  pendingCardName: { fontSize: 14, fontFamily: 'Nunito_700Bold', fontWeight: '700', color: '#92400e', flex: 1, marginRight: 8 },
  pendingCardBadge: { fontSize: 12, fontFamily: 'Nunito_700Bold', fontWeight: '700', color: '#b45309' },
  pendingCardEta: { fontSize: 12, color: '#b45309', fontFamily: 'Nunito_600SemiBold', fontWeight: '600', marginTop: 6, marginBottom: 4 },
  pendingCardActions: {
    flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginTop: 8,
  },
  pendingCardChat: { fontSize: 13, color: '#3B6FF0', fontFamily: 'Nunito_700Bold', fontWeight: '700' },

  cancelBtn: { backgroundColor: '#fee2e2', borderRadius: 10, paddingVertical: 13, alignItems: 'center' },
  cancelBtnText: { color: '#b91c1c', fontSize: 15, fontFamily: 'Nunito_700Bold', fontWeight: '700' },
  bottomActionRow: { flexDirection: 'row', gap: 10, marginTop: 12 },
  bottomActionBtn: { flex: 1 },
  markDoneBtn: { backgroundColor: '#16a34a', borderRadius: 10, paddingVertical: 13, alignItems: 'center' },
  markDoneBtnText: { color: '#fff', fontSize: 15, fontFamily: 'Nunito_700Bold', fontWeight: '700' },
  addBtnLike: {
    marginTop: 16, backgroundColor: '#3B6FF0', borderRadius: 10, paddingVertical: 14,
    alignItems: 'center',
  },

  centerBackdrop: {
    flex: 1, backgroundColor: 'rgba(0,0,0,0.4)', justifyContent: 'center', paddingHorizontal: 28,
  },
  confirmCard: { backgroundColor: '#fff', borderRadius: 16, padding: 20 },
  confirmTitle: { fontSize: 18, fontFamily: 'Nunito_800ExtraBold', fontWeight: '800', color: '#111' },
  confirmBody: { fontSize: 14, color: '#475569', marginTop: 8, marginBottom: 12 },

  noticeCard: {
    flexDirection: 'row', alignItems: 'center', gap: 8,
    backgroundColor: '#fff7ed', borderRadius: 16, padding: 14, marginBottom: 8,
    borderWidth: 1, borderColor: '#fed7aa',
  },
  noticeText: { fontSize: 13, color: '#9a3412', fontFamily: 'Nunito_600SemiBold', fontWeight: '600' },
  // Distinct blue (not the cancellation notice's amber) — "something
  // changed," not "something ended."
  editNoticeCard: {
    flexDirection: 'row', alignItems: 'center', gap: 8,
    backgroundColor: '#eef2ff', borderRadius: 16, padding: 14, marginBottom: 8,
    borderWidth: 1, borderColor: '#c7d2fe',
  },
  editNoticeText: { fontSize: 13, color: '#3730a3', fontFamily: 'Nunito_600SemiBold', fontWeight: '600' },

  // Deliberately neutral, not green — this is a plain question ("is it done
  // for you too?"), not good news to celebrate; the one green accent is the
  // affirmative button itself, not the whole card.
  doneConfirmCard: {
    backgroundColor: '#fff', borderRadius: 14, padding: 14, marginBottom: 8,
    borderWidth: 1, borderColor: '#e2e8f0',
  },
  doneConfirmText: { fontSize: 13, color: '#334155', fontFamily: 'Nunito_600SemiBold', fontWeight: '600' },
  doneConfirmNo: {
    flex: 1, paddingVertical: 9, borderRadius: 8, alignItems: 'center',
    backgroundColor: '#f8fafc', borderWidth: 1, borderColor: '#cbd5e1',
  },
  doneConfirmNoText: { color: '#475569', fontSize: 13, fontFamily: 'Nunito_700Bold', fontWeight: '700' },
  doneConfirmYes: { flex: 1, paddingVertical: 9, borderRadius: 8, alignItems: 'center', backgroundColor: '#16a34a' },
  doneConfirmYesText: { color: '#fff', fontSize: 13, fontFamily: 'Nunito_700Bold', fontWeight: '700' },

  errorBox: {
    marginTop: 12, backgroundColor: '#fef2f2', borderRadius: 10, padding: 12,
    borderWidth: 1, borderColor: '#fecaca',
  },
  errorText: { color: '#b91c1c', fontSize: 13 },
  errorHint: { color: '#9a3412', fontSize: 12, marginTop: 6 },
});
