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

import {
  deleteAccount,
  getChats,
  createGroup,
  getProfile,
  deleteGroupEvent,
  getGroupEventAssignments,
  inviteFriend,
  leaveGroupEvent,
  listEventInvites,
  respondEventInvite,
  listFriends,
  listGroupEvents,
  listGroups,
  redeemFriend,
  redeemGroup,
  removeFriend,
  removeGroupMember,
  sendChatMessage,
  setAvailability,
} from './src/api';
import { CalendarTab } from './src/CalendarTab';
import { CarpoolMap } from './src/CarpoolMap';
import { EditParticipationModal } from './src/EditParticipationModal';
import { GroupEventDetail } from './src/GroupEventDetail';
import { GroupEventDraft, GroupEventForm } from './src/GroupEventForm';
import { displayCarpool } from './src/ProposedAssignmentView';
import { ChatListModal } from './src/ChatListModal';
import { ChatModal } from './src/ChatModal';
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
  Carpool,
  ChatSummary,
  ChatThread,
  ContactOut,
  EventInvite,
  Friend,
  Group,
  GroupEvent,
  Profile,
  ProposeResult,
  Recurrence,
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
export default function App() {
  // A friendlier, rounder typeface (Life360-inspired) than the system
  // default — loaded once at the root so every screen picks it up.
  const [fontsLoaded] = useFonts({
    Nunito_400Regular, Nunito_600SemiBold, Nunito_700Bold, Nunito_800ExtraBold,
  });
  const [token, setToken] = useState<string | null>(null); // logged-in user id
  const [username, setUsername] = useState<string>('');
  const [authChecked, setAuthChecked] = useState(false);

  const [error, setError] = useState<string | null>(null);

  // Bottom tab: the main Events list/map, the Calendar month view, Friends, or Groups.
  const [activeTab, setActiveTab] = useState<'events' | 'calendar' | 'friends' | 'groups'>('events');
  const [friends, setFriends] = useState<Friend[]>([]);
  const [friendsLoading, setFriendsLoading] = useState(false);
  const [groups, setGroups] = useState<Group[]>([]);
  const [groupsLoading, setGroupsLoading] = useState(false);
  const [groupEvents, setGroupEvents] = useState<GroupEvent[]>([]);
  const [groupEventsLoading, setGroupEventsLoading] = useState(false);
  // The unified main screen: group events ARE the events now.
  const [eventInvites, setEventInvites] = useState<EventInvite[]>([]);
  const [createOpen, setCreateOpen] = useState(false);      // new-event flow (describe -> share -> review)
  // Local drafts: half-finished create forms saved on cancel ("finish later").
  const [drafts, setDrafts] = useState<GroupEventDraft[]>([]);
  const [draftsOpen, setDraftsOpen] = useState(false);
  // Which draft the open create form was seeded from — replaced on re-save,
  // removed on discard or successful create.
  const [openDraftIndex, setOpenDraftIndex] = useState<number | null>(null);
  const [joinOpen, setJoinOpen] = useState(false);          // join-with-code flow (the header key button)
  const [selectedGeId, setSelectedGeId] = useState<string | null>(null); // which event the map shows
  const [selLegs, setSelLegs] = useState<ProposeResult | null>(null);    // its latest proposed assignment
  const [geDetailId, setGeDetailId] = useState<string | null>(null);
  const [geEditing, setGeEditing] = useState<GroupEvent | null>(null);
  const [acceptingInvite, setAcceptingInvite] = useState<EventInvite | null>(null);
  // A group-posted event the user is joining from its invitation card.
  const [joiningBroadcast, setJoiningBroadcast] = useState<GroupEvent | null>(null);

  // Open chat thread — a persistent conversation keyed by the OTHER ACCOUNT,
  // not by any single ride request.
  const [chat, setChat] = useState<{ thread: ChatThread; title: string } | null>(null);
  // Chat inbox (header icon) + its unread total for the badge.
  const [chats, setChats] = useState<ChatSummary[]>([]);
  const [totalUnread, setTotalUnread] = useState(0);
  const [chatListOpen, setChatListOpen] = useState(false);

  const [home, setHome] = useState<Home>(null);
  const [profile, setProfile] = useState<Profile | null>(null);
  const [profileVisible, setProfileVisible] = useState(false);
  // Tapping your own username (header) shows the same read-only card others
  // see when they tap YOUR name — distinct from the gear icon's editable
  // settings screen.
  const [viewingOwnProfile, setViewingOwnProfile] = useState(false);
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

  // The chat inbox + unread badge — loaded on login and by the poll below.
  async function refresh(uid: string) {
    try {
      const inbox = await getChats(uid);
      setChats(inbox.chats);
      setTotalUnread(inbox.total_unread);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  // Load on login.
  useEffect(() => {
    if (!token) return;
    refresh(token);
  }, [token]);

  // Poll every 8s while logged in so accept/decline and "waiting" update live.
  // Group events + invites ride the same tick (they're the main screen now).
  useEffect(() => {
    if (!token) return;
    const id = setInterval(() => { refresh(token); loadGroupEvents(token); }, 8000);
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
      const [ges, invites] = await Promise.all([listGroupEvents(owner), listEventInvites(owner)]);
      setGroupEvents(ges);
      setEventInvites(invites);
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

  useEffect(() => {
    if (!ownerId) { setDrafts([]); return; }
    AsyncStorage.getItem(`drafts:ge:${ownerId}`)
      .then((raw) => setDrafts(raw ? JSON.parse(raw) : []))
      .catch(() => setDrafts([]));
  }, [ownerId]);
  function persistDrafts(next: GroupEventDraft[]) {
    setDrafts(next);
    if (ownerId) AsyncStorage.setItem(`drafts:ge:${ownerId}`, JSON.stringify(next)).catch(() => {});
  }
  function closeCreate(draft?: GroupEventDraft | null) {
    if (draft) {
      // Save (replacing the one this form was opened from, if any).
      const next = [...drafts];
      if (openDraftIndex != null) next[openDraftIndex] = draft;
      else next.unshift(draft);
      persistDrafts(next);
    } else if (openDraftIndex != null) {
      // Discarded a form that CAME from a draft — the draft goes too.
      persistDrafts(drafts.filter((_, i) => i !== openDraftIndex));
    }
    setCreateOpen(false);
    setOpenDraftIndex(null);
  }

  // The day-before "can you drive tomorrow?" prompt — computed entirely
  // client-side from data already fetched (the event payload carries every
  // per-date availability answer), no extra polling. Prompt when TOMORROW is
  // an occurrence of an event I'm joined to and my answer for tomorrow is
  // 'unsure' or missing — but only if driving is even plausibly mine to give
  // (static can_drive, or I explicitly said 'unsure' earlier). Answering
  // writes the row, which removes the prompt on the next recompute.
  const drivePrompts = useMemo(() => {
    if (!ownerId) return [] as { ge: GroupEvent; iso: string }[];
    const t = new Date();
    t.setDate(t.getDate() + 1);
    const iso = `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, '0')}-${String(t.getDate()).padStart(2, '0')}`;
    const dow = t.getDay(); // 0=Sun..6=Sat — same convention as GroupEvent.days
    return groupEvents.flatMap((ge) => {
      const mine = ge.participants.find((p) => p.owner === ownerId && p.status === 'joined');
      if (!mine) return [];
      const occursTomorrow = ge.days.length > 0
        ? ge.days.includes(dow)
        : ge.out_arrive_by.slice(0, 10) === iso;
      if (!occursTomorrow) return [];
      const ans = ge.availability.find((a) => a.owner === ownerId && a.occ_date === iso);
      if (ans && ans.state !== 'unsure') return []; // already answered firmly
      if (!mine.can_drive_out && !mine.can_drive_ret && ans?.state !== 'unsure') return [];
      return [{ ge, iso }];
    });
  }, [groupEvents, ownerId]);

  // The map shows the SELECTED event's latest proposed assignment (both
  // legs' cars). Viewing never triggers a solve — same stance as
  // GroupEventDetail's own section.
  useEffect(() => {
    if (!ownerId || !selectedGeId) { setSelLegs(null); return; }
    let alive = true;
    getGroupEventAssignments(ownerId, selectedGeId)
      .then((r) => { if (alive) setSelLegs(r); })
      .catch(() => { if (alive) setSelLegs(null); });
    return () => { alive = false; };
  }, [ownerId, selectedGeId, groupEvents]);

  const geMapCarpools = useMemo(() => {
    const cars = [...(selLegs?.outbound?.cars ?? []), ...(selLegs?.return_leg?.cars ?? [])];
    return cars.filter((c) => c.carpool != null).map((c) => displayCarpool(c.carpool!));
  }, [selLegs]);
  const geMapTrips = useMemo(
    () => geMapCarpools.flatMap((cp) => [cp.driver, ...cp.riders]),
    [geMapCarpools],
  );

  const liveGeDetail = geDetailId ? groupEvents.find((g) => g.id === geDetailId) ?? null : null;

  function openCreateEvent() {
    // Same gate the old form had: carpool partners need a way to reach you.
    if (profileComplete === false) {
      setProfileVisible(true);
      return;
    }
    setCreateOpen(true);
  }

  async function declineEventInvite(inv: EventInvite) {
    if (!ownerId) return;
    try {
      await respondEventInvite(ownerId, inv.group_event.id, 'decline');
      setEventInvites((cur) => cur.filter((i) => i.group_event.id !== inv.group_event.id));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  async function answerDrivePrompt(ge: GroupEvent, iso: string, state: 'yes' | 'no') {
    if (!ownerId) return;
    try {
      await setAvailability(ownerId, ge.id, iso, state);
      await loadGroupEvents(ownerId); // refresh: removes the prompt + carries the new answer
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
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
    // Everything below is per-account state that would otherwise survive a
    // logout — this component doesn't unmount just because `token` changed,
    // so anything left set would still be showing (or would bleed into)
    // whichever account logs in next in the SAME app session.
    setHome(null);
    setProfile(null);
    setChats([]);
    setTotalUnread(0);
    setChat(null);
    setFriends([]);
    setGroups([]);
    setGroupEvents([]);
    setEventInvites([]);
    setSelectedGeId(null);
    setGeDetailId(null);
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

  function openThread(thread: ChatThread, title: string) {
    setChat({ thread, title });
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
    if (username) {
      if (profile?.photo_base64) photos[username] = profile.photo_base64;
      if (profile?.avatar_emoji) avatars[username] = profile.avatar_emoji;
    }
    return { photos, avatars };
  }, [profile, username]);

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
        <CalendarTab events={groupEvents} meId={ownerId} onSelectEvent={(ge) => setGeDetailId(ge.id)} />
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
          friends={friends}
          groupEvents={groupEvents}
          groupEventsLoading={groupEventsLoading}
          onGroupEventChanged={upsertGroupEvent}
          onLeaveGroupEvent={doLeaveGroupEvent}
          onOpenChat={openThread}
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
        <Pressable onPress={() => setJoinOpen(true)} style={styles.gearBtn} hitSlop={6}>
          <Text style={styles.gearIcon}>🔑</Text>
        </Pressable>
        <Pressable onPress={() => setProfileVisible(true)} style={styles.gearBtn} hitSlop={6}>
          <Text style={styles.gearIcon}>⚙</Text>
        </Pressable>
        {drafts.length > 0 && (
          <Pressable onPress={() => setDraftsOpen(true)} style={styles.draftsChip} hitSlop={4}>
            <Text style={styles.draftsChipText}>Drafts ({drafts.length})</Text>
          </Pressable>
        )}
        <Pressable onPress={openCreateEvent} style={styles.addChip}>
          <Text style={styles.addChipText}>+ Add event</Text>
        </Pressable>
      </View>

      <CarpoolMap
        trips={geMapTrips}
        carpools={geMapCarpools}
        homeFallback={home}
        selectedId={null}
        onSelect={() => {}}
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

        {drivePrompts.length > 0 && (
          <View style={{ marginBottom: 4 }}>
            {drivePrompts.map(({ ge, iso }) => (
              <View key={ge.id} style={styles.drivePromptCard}>
                <Text style={styles.drivePromptText} numberOfLines={2}>
                  🚗 Can you drive to {ge.title || ge.destination.label || 'your event'} tomorrow?
                </Text>
                <View style={{ flexDirection: 'row', gap: 8, marginTop: 8 }}>
                  <Pressable onPress={() => answerDrivePrompt(ge, iso, 'yes')} style={styles.drivePromptYes}>
                    <Text style={styles.drivePromptYesText}>Yes, I can</Text>
                  </Pressable>
                  <Pressable onPress={() => answerDrivePrompt(ge, iso, 'no')} style={styles.drivePromptNo}>
                    <Text style={styles.drivePromptNoText}>No, not tomorrow</Text>
                  </Pressable>
                </View>
              </View>
            ))}
          </View>
        )}

        {eventInvites.length > 0 && (
          <View style={{ marginBottom: 4 }}>
            <Text style={styles.sectionTitle}>Invited by friends</Text>
            {eventInvites.map((inv) => (
              <View key={inv.group_event.id} style={styles.inviteCardGe}>
                <Text style={styles.inviteCardGeTitle} numberOfLines={1}>
                  {inv.group_event.title || inv.group_event.destination.label || 'An event'}
                </Text>
                <Text style={styles.inviteCardGeSub} numberOfLines={2}>
                  {inv.from_username ?? 'A friend'} invited you · 🏁 {inv.group_event.destination.label}
                </Text>
                <View style={{ flexDirection: 'row', gap: 8, marginTop: 10 }}>
                  <Pressable onPress={() => declineEventInvite(inv)} style={styles.drivePromptNo}>
                    <Text style={styles.drivePromptNoText}>Decline</Text>
                  </Pressable>
                  <Pressable onPress={() => setAcceptingInvite(inv)} style={styles.drivePromptYes}>
                    <Text style={styles.drivePromptYesText}>Join ›</Text>
                  </Pressable>
                </View>
              </View>
            ))}
          </View>
        )}

        {groupEventsLoading && groupEvents.length === 0 ? (
          <ActivityIndicator style={{ marginTop: 24 }} />
        ) : groupEvents.length === 0 ? (
          <View style={styles.empty}>
            <Text style={styles.emptyTitle}>No events yet</Text>
            <Text style={styles.emptyBody}>
              Create an event (school, practice…), share it to friends or a group, and the
              app decides who drives each day based on everyone's schedule.
            </Text>
            <Pressable onPress={openCreateEvent} style={styles.button}>
              <Text style={styles.buttonText}>+ Add your first event</Text>
            </Pressable>
          </View>
        ) : (
          <>
            {groupEvents.some((g) => !g.joined) && (
              <>
                <Text style={styles.sectionTitle}>From your groups</Text>
                {groupEvents.filter((g) => !g.joined).map((ge) => (
                  <View key={ge.id} style={styles.inviteCardGe}>
                    <Text style={styles.inviteCardGeTitle} numberOfLines={1}>
                      {ge.title || (ge.destination.label ?? '').split(',')[0] || 'An event'}
                    </Text>
                    <Text style={styles.inviteCardGeSub} numberOfLines={2}>
                      Posted to your group · {ge.participants.filter((p) => p.status === 'joined').length} famil
                      {ge.participants.filter((p) => p.status === 'joined').length === 1 ? 'y' : 'ies'} in so far
                    </Text>
                    <View style={{ flexDirection: 'row', gap: 8, marginTop: 10 }}>
                      <Pressable
                        onPress={() => setGroupEvents((cur) => cur.filter((g) => g.id !== ge.id))}
                        style={styles.drivePromptNo}
                      >
                        <Text style={styles.drivePromptNoText}>Not now</Text>
                      </Pressable>
                      <Pressable onPress={() => setJoiningBroadcast(ge)} style={styles.drivePromptYes}>
                        <Text style={styles.drivePromptYesText}>Join ›</Text>
                      </Pressable>
                    </View>
                  </View>
                ))}
              </>
            )}
            <Text style={styles.sectionTitle}>Your events</Text>
            {groupEvents.filter((g) => g.joined).map((ge) => {
              const joined = ge.participants.filter((p) => p.status === 'joined').length;
              const mine = ge.participants.find((p) => p.owner === ownerId && p.status === 'joined');
              const isSel = ge.id === selectedGeId;
              return (
                <Pressable
                  key={ge.id}
                  onPress={() => setSelectedGeId(ge.id)}
                  style={[styles.geRow, isSel && styles.geRowOn]}
                >
                  <View style={{ flex: 1 }}>
                    <Text style={styles.geName} numberOfLines={1}>
                      {ge.title || ge.destination.label || 'Group event'}
                    </Text>
                    <Text style={styles.geMeta} numberOfLines={1}>
                      {ge.days.length > 0 ? `Repeats ${ge.days.map((d) => DAY_NAMES[d]).join(', ')}` : 'One-time'}
                      {' · '}{joined} famil{joined === 1 ? 'y' : 'ies'}
                      {mine?.can_drive_out || mine?.can_drive_ret ? ' · you could drive' : ''}
                    </Text>
                  </View>
                  <Pressable onPress={() => setGeDetailId(ge.id)} hitSlop={8}>
                    <Text style={styles.geDetailsLink}>Details ›</Text>
                  </Pressable>
                </Pressable>
              );
            })}
            {selectedGeId && geMapCarpools.length === 0 && (
              <View style={styles.noMatch}>
                <Text style={styles.noMatchTitle}>No assignment yet</Text>
                <Text style={styles.noMatchBody}>
                  Open Details and tap "Propose who drives" once everyone's joined — the app
                  picks drivers from whoever marked they can drive.
                </Text>
              </View>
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
          onPress={() => setActiveTab('groups')}
          style={styles.bottomTabBtn}
          hitSlop={4}
        >
          <Text style={[styles.bottomTabIcon, activeTab === 'groups' && styles.bottomTabIconActive]}>👪</Text>
          <Text style={[styles.bottomTabLabel, activeTab === 'groups' && styles.bottomTabLabelActive]}>Groups</Text>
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
          onPress={() => setActiveTab('calendar')}
          style={styles.bottomTabBtn}
          hitSlop={4}
        >
          <Text style={[styles.bottomTabIcon, activeTab === 'calendar' && styles.bottomTabIconActive]}>📅</Text>
          <Text style={[styles.bottomTabLabel, activeTab === 'calendar' && styles.bottomTabLabelActive]}>Calendar</Text>
        </Pressable>
      </View>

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
          thread={chat?.thread ?? null}
          title={chat?.title ?? ''}
          onClose={() => { setChat(null); if (ownerId) refresh(ownerId); }}
        />
      )}

      <ChatListModal
        visible={chatListOpen}
        chats={chats}
        onOpen={(thread, title) => { setChatListOpen(false); openThread(thread, title); }}
        onClose={() => setChatListOpen(false)}
      />

      {createOpen && ownerId && (
        <GroupEventForm
          owner={ownerId}
          mode="create"
          friends={friends}
          groups={groups}
          prefillHome={home}
          initialDraft={openDraftIndex != null ? drafts[openDraftIndex] : null}
          onClose={closeCreate}
          onDone={(ge) => {
            upsertGroupEvent(ge);
            if (openDraftIndex != null) persistDrafts(drafts.filter((_, i) => i !== openDraftIndex));
            setCreateOpen(false);
            setOpenDraftIndex(null);
            setSelectedGeId(ge.id);
          }}
        />
      )}

      {draftsOpen && (
        <Modal visible transparent animationType="fade" onRequestClose={() => setDraftsOpen(false)}>
          <Pressable style={styles.centerBackdropDrafts} onPress={() => setDraftsOpen(false)}>
            <Pressable style={styles.draftsCard} onPress={() => {}}>
              <Text style={styles.draftsTitle}>Drafts</Text>
              {drafts.length === 0 ? (
                <Text style={styles.draftsEmpty}>No drafts — cancel out of a new event to save one.</Text>
              ) : (
                drafts.map((d, i) => (
                  <View key={`${d.savedAt}-${i}`} style={styles.draftRow}>
                    <Pressable
                      style={{ flex: 1 }}
                      onPress={() => { setDraftsOpen(false); setOpenDraftIndex(i); setCreateOpen(true); }}
                    >
                      <Text style={styles.draftName} numberOfLines={1}>
                        {d.title || d.dest?.label || 'Untitled event'}
                      </Text>
                      <Text style={styles.draftMeta}>
                        Saved {new Date(d.savedAt).toLocaleDateString()}
                      </Text>
                    </Pressable>
                    <Pressable onPress={() => persistDrafts(drafts.filter((_, j) => j !== i))} hitSlop={8}>
                      <Text style={styles.draftDelete}>✕</Text>
                    </Pressable>
                  </View>
                ))
              )}
            </Pressable>
          </Pressable>
        </Modal>
      )}
      {joinOpen && ownerId && (
        <GroupEventForm
          owner={ownerId}
          mode="join"
          onClose={() => setJoinOpen(false)}
          onDone={(ge) => { upsertGroupEvent(ge); setJoinOpen(false); setSelectedGeId(ge.id); }}
        />
      )}
      {joiningBroadcast && ownerId && (
        <GroupEventForm
          owner={ownerId}
          mode="broadcast"
          inviteEvent={joiningBroadcast}
          prefillHome={home}
          onClose={() => setJoiningBroadcast(null)}
          onDone={(ge) => {
            upsertGroupEvent(ge);
            setJoiningBroadcast(null);
            setSelectedGeId(ge.id);
          }}
        />
      )}
      {acceptingInvite && ownerId && (
        <GroupEventForm
          owner={ownerId}
          mode="invite"
          inviteEvent={acceptingInvite.group_event}
          onClose={() => setAcceptingInvite(null)}
          onDone={(ge) => {
            upsertGroupEvent(ge);
            setEventInvites((cur) => cur.filter((i) => i.group_event.id !== ge.id));
            setAcceptingInvite(null);
            setSelectedGeId(ge.id);
          }}
        />
      )}
      {liveGeDetail && ownerId && (
        <GroupEventDetail
          event={liveGeDetail}
          meId={ownerId}
          onClose={() => setGeDetailId(null)}
          onEditMine={() => setGeEditing(liveGeDetail)}
          onLeave={async () => { await doLeaveGroupEvent(liveGeDetail.id); setGeDetailId(null); }}
          onEventChanged={upsertGroupEvent}
          onDelete={liveGeDetail.owner === ownerId ? async () => {
            try {
              await deleteGroupEvent(ownerId, liveGeDetail.id);
              setGroupEvents((cur) => cur.filter((g) => g.id !== liveGeDetail.id));
              setGeDetailId(null);
              setSelectedGeId((cur) => (cur === liveGeDetail.id ? null : cur));
            } catch (e) {
              setError(e instanceof Error ? e.message : String(e));
            }
          } : null}
        />
      )}
      {geEditing && ownerId && (
        <EditParticipationModal
          owner={ownerId}
          event={geEditing}
          mine={geEditing.participants.find((p) => p.owner === ownerId)!}
          onClose={() => setGeEditing(null)}
          onSaved={(ge) => { upsertGroupEvent(ge); setGeEditing(null); }}
        />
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

  // The day-before "can you drive tomorrow?" ask — amber, like the other
  // needs-your-decision surfaces (pending asks), since it's a question the
  // rest of the carpool is waiting on, not an error or a celebration.
  drivePromptCard: {
    backgroundColor: '#fffbeb', borderRadius: 16, padding: 14, marginBottom: 8,
    borderWidth: 1, borderColor: '#fcd34d',
  },
  drivePromptText: { fontSize: 14, color: '#92400e', fontFamily: 'Nunito_700Bold', fontWeight: '700' },
  drivePromptYes: {
    flex: 1, backgroundColor: '#16a34a', borderRadius: 10, paddingVertical: 8, alignItems: 'center',
  },
  drivePromptYesText: { color: '#fff', fontSize: 13, fontFamily: 'Nunito_700Bold', fontWeight: '700' },
  drivePromptNo: {
    flex: 1, backgroundColor: '#fff', borderWidth: 1, borderColor: '#d1d5db',
    borderRadius: 10, paddingVertical: 8, alignItems: 'center',
  },
  drivePromptNoText: { color: '#334155', fontSize: 13, fontFamily: 'Nunito_700Bold', fontWeight: '700' },

  draftsChip: {
    borderWidth: 1, borderColor: '#c7d2fe', backgroundColor: '#eef2ff',
    borderRadius: 16, paddingHorizontal: 10, paddingVertical: 6, marginRight: 6,
  },
  draftsChipText: { fontSize: 12, color: '#4338ca', fontFamily: 'Nunito_700Bold', fontWeight: '700' },
  centerBackdropDrafts: {
    flex: 1, backgroundColor: 'rgba(15,23,42,0.45)', alignItems: 'center', justifyContent: 'center',
  },
  draftsCard: {
    width: '86%', backgroundColor: '#fff', borderRadius: 16, padding: 18, maxHeight: '70%',
  },
  draftsTitle: { fontSize: 17, fontFamily: 'Nunito_800ExtraBold', fontWeight: '800', color: '#111', marginBottom: 8 },
  draftsEmpty: { fontSize: 13, color: '#94a3b8', paddingVertical: 8 },
  draftRow: {
    flexDirection: 'row', alignItems: 'center', gap: 10, paddingVertical: 10,
    borderBottomWidth: 1, borderBottomColor: '#f1f5f9',
  },
  draftName: { fontSize: 14, fontFamily: 'Nunito_700Bold', fontWeight: '700', color: '#0f172a' },
  draftMeta: { fontSize: 12, color: '#94a3b8', marginTop: 1 },
  draftDelete: { fontSize: 15, color: '#94a3b8', paddingHorizontal: 4 },

  // Unified main-screen event rows (group events) + friend-invite cards.
  geRow: {
    flexDirection: 'row', alignItems: 'center', gap: 10,
    backgroundColor: '#fff', borderRadius: 14, padding: 14, marginBottom: 8,
    borderWidth: 1, borderColor: '#e2e8f0',
  },
  geRowOn: { borderColor: '#3B6FF0', backgroundColor: '#eff6ff' },
  geName: { fontSize: 15, fontFamily: 'Nunito_700Bold', fontWeight: '700', color: '#0f172a' },
  geMeta: { fontSize: 12, color: '#64748b', marginTop: 2 },
  geDetailsLink: { fontSize: 13, color: '#3B6FF0', fontFamily: 'Nunito_700Bold', fontWeight: '700' },
  inviteCardGe: {
    backgroundColor: '#eef2ff', borderRadius: 14, padding: 14, marginBottom: 8,
    borderWidth: 1, borderColor: '#c7d2fe',
  },
  inviteCardGeTitle: { fontSize: 15, fontFamily: 'Nunito_800ExtraBold', fontWeight: '800', color: '#3730a3' },
  inviteCardGeSub: { fontSize: 13, color: '#4338ca', marginTop: 2 },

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
