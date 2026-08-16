/**
 * Carpool app — single user, multiple events, PERSISTENT.
 *
 * Your events live on the server (SQLite), keyed by a device id we keep in
 * AsyncStorage, so they survive reloads. On launch we load them; adding/removing
 * saves to the server. Each event arrives with its match already computed (the
 * server is the thin-client's brain). Your home address is remembered locally.
 */

import AsyncStorage from '@react-native-async-storage/async-storage';
import * as Clipboard from 'expo-clipboard';
import * as Location from 'expo-location';
import { StatusBar } from 'expo-status-bar';
import { useEffect, useMemo, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Dimensions,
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
  getWeeklyPrompt,
  deleteGroup,
  deleteGroupEvent,
  getGroupEventAssignments,
  inviteFriend,
  leaveGroupEvent,
  myLegRoute,
  listEventInvites,
  respondEventInvite,
  listFriends,
  listGroupEvents,
  listGroups,
  redeemFriend,
  redeemGroup,
  removeFriend,
  removeGroupMember,
  respondDriveRequest,
  respondJoinRequest,
  sendChatMessage,
  setAvailability,
} from './src/api';
import { CalendarTab } from './src/CalendarTab';
import { CarpoolMap } from './src/CarpoolMap';
import { EditParticipationModal } from './src/EditParticipationModal';
import { eventEmoji, eventPlaceName, GroupEventDetail } from './src/GroupEventDetail';
import { GroupEventDraft, GroupEventForm } from './src/GroupEventForm';
import { myRiderIndexIn, truncateReturnAtViewer } from './src/ProposedAssignmentView';
import { ChatListModal } from './src/ChatListModal';
import { ChatModal } from './src/ChatModal';
import { DraggableSheet } from './src/DraggableSheet';
import { FriendsTab } from './src/FriendsTab';
import { GroupsTab } from './src/GroupsTab';
import { IncomingDriveCard, IncomingJoinCard } from './src/HomeRequestCards';
import { LoginScreen } from './src/LoginScreen';
import { PeopleContext, PeopleLooks } from './src/people';
import { ProfileScreen } from './src/ProfileScreen';
import { UpNextEventCard } from './src/UpNextCard';
import { WeeklyPromptSheet } from './src/WeeklyPromptSheet';
import {
  dateLabel,
  DAY_NAMES,
  hhmm,
  hhmmRange,
  nextOccurrence,
  nextOccurrenceLabel,
  recurrenceLabel,
  SUBHEAD,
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
  ProposedLeg,
  ProposeResult,
  Recurrence,
  Trip,
  WeeklyPromptEvent,
  WeeklyPromptResponse,
} from './src/types';

type Home = { lat: number; lng: number; label?: string } | null;

// The Life360-style shell geometry. The map fills the screen down to the
// collapsed sheet's top edge; the sheet floats over it and drags between a
// low "peek" (default — more map) and a high "expanded". WebView maps need a
// concrete pixel height, so these are computed once from the window.
const WIN_H = Dimensions.get('window').height;
const SHEET_EXPANDED_TOP = Math.round(WIN_H * 0.13);
const SHEET_COLLAPSED_TOP = Math.round(WIN_H * 0.60);
const MAP_HEIGHT = SHEET_COLLAPSED_TOP;
// How far above the collapsed sheet edge the floating map controls sit.
const MAP_CTRL_INSET = 18;

/** "First Last" from a contact card, or null if neither is set. */
function fullName(c: { first_name: string | null; last_name: string | null }): string | null {
  const name = [c.first_name, c.last_name].filter(Boolean).join(' ').trim();
  return name || null;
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
 * instead of immediately jumping into "send a request." This fix Shows whatever the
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
  // Typography: the platform's own system font (SF Pro on iOS, Roboto on
  // Android) — the same choice Life360 makes. No custom font to load.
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
  // Which occurrence the detail sheet should open on — set when opening from the
  // Calendar tab (the tapped day); null everywhere else, so the detail defaults
  // to today.
  const [geDetailDate, setGeDetailDate] = useState<Date | null>(null);
  // Which leg to scroll to when the detail opens (from a request card) — null =
  // don't auto-scroll.
  const [geDetailLeg, setGeDetailLeg] = useState<'outbound' | 'return' | null>(null);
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
    const id = setInterval(() => { refresh(token); loadGroupEvents(token, false); }, 8000);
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
  async function doDeleteGroup(groupId: string): Promise<void> {
    if (!ownerId) return;
    await deleteGroup(ownerId, groupId);
    await loadGroups(ownerId);
    // Events posted to the group survive but are now detached — refresh so
    // their group association updates in the list too.
    await loadGroupEvents(ownerId, false);
  }

  // The weekly prompt: which joined events still need this week's schedule.
  // Loaded at login and refreshed after each submission — the banner under
  // the header asks until every running event is answered for the week.
  const [weeklyPrompt, setWeeklyPrompt] = useState<WeeklyPromptResponse | null>(null);
  const [weeklyEvent, setWeeklyEvent] = useState<WeeklyPromptEvent | null>(null);
  async function loadWeeklyPrompt(owner: string) {
    try {
      setWeeklyPrompt(await getWeeklyPrompt(owner));
    } catch {
      /* offline — no prompt this session */
    }
  }
  useEffect(() => {
    if (token) loadWeeklyPrompt(token);
  }, [token]);
  const weeklyUnanswered = (weeklyPrompt?.events ?? []).filter((e) => !e.submitted);

  // Group events: same load-at-login pattern as Groups/Friends. Create/join/
  // edit calls already return the full up-to-date event, so those just splice
  // it into local state directly instead of a full reload.
  // `showSpinner` is only true for the initial/explicit load — the 8s
  // background poll below used to flip this on every tick too, which (since
  // an open event-detail sheet is a `.find()` derived from `groupEvents`)
  // made the sheet visibly re-render/flicker every 8s, and could even
  // "disappear" it for a frame if a transient poll raced ahead of state.
  async function loadGroupEvents(owner: string, showSpinner = true) {
    if (showSpinner) setGroupEventsLoading(true);
    try {
      const [ges, invites] = await Promise.all([listGroupEvents(owner), listEventInvites(owner)]);
      setGroupEvents(ges);
      setEventInvites(invites);
    } catch {
      /* offline — keep showing whatever we already had */
    } finally {
      if (showSpinner) setGroupEventsLoading(false);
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

  // The "can you drive today/tomorrow?" prompt — one card per (event, date,
  // LEG) where I explicitly answered 'unsure' for that leg. Only my own
  // 'unsure' triggers it (an unanswered day never nags), and it's suppressed
  // whenever that occurrence's leg already HAS a driver (checked against the
  // real per-date assignment below) — if the ride is covered, nobody needs
  // to be asked.
  const drivePromptCandidates = useMemo(() => {
    if (!ownerId) return [] as { ge: GroupEvent; iso: string; leg: 'outbound' | 'return'; when: 'today' | 'tomorrow' }[];
    const out: { ge: GroupEvent; iso: string; leg: 'outbound' | 'return'; when: 'today' | 'tomorrow' }[] = [];
    for (const dayOffset of [0, 1] as const) {
      const t = new Date();
      t.setDate(t.getDate() + dayOffset);
      const iso = `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, '0')}-${String(t.getDate()).padStart(2, '0')}`;
      const dow = t.getDay(); // 0=Sun..6=Sat — same convention as GroupEvent.days
      const when = dayOffset === 0 ? ('today' as const) : ('tomorrow' as const);
      for (const ge of groupEvents) {
        const mine = ge.participants.find((p) => p.owner === ownerId && p.status === 'joined');
        if (!mine) continue;
        const occurs = ge.days.length > 0 ? ge.days.includes(dow) : ge.out_arrive_by.slice(0, 10) === iso;
        if (!occurs) continue;
        const ans = ge.availability.find((a) => a.owner === ownerId && a.occ_date === iso);
        if (!ans) continue; // never marked this date — nothing to firm up
        const legs: ('outbound' | 'return')[] = [];
        if (ans.state === 'unsure' && mine.join_outbound) legs.push('outbound');
        if (ans.state_ret === 'unsure' && mine.join_return && ge.two_way) legs.push('return');
        for (const leg of legs) {
          // Asking "can you drive today" about a leg that already left is noise.
          const timeIso = leg === 'outbound' ? ge.out_arrive_by : (ge.ret_leave_at ?? ge.out_arrive_by);
          const legMs = new Date(
            t.getFullYear(), t.getMonth(), t.getDate(),
            Number(timeIso.slice(11, 13)), Number(timeIso.slice(14, 16)),
          ).getTime();
          if (legMs < Date.now()) continue;
          out.push({ ge, iso, leg, when });
        }
      }
    }
    return out;
  }, [groupEvents, ownerId]);
  // That date's actual assignment per candidate event — `undefined` while
  // loading, `null` when the fetch failed. Refreshed alongside the same poll
  // that refreshes `groupEvents`.
  const [promptAssignments, setPromptAssignments] = useState<Record<string, ProposeResult | null>>({});
  useEffect(() => {
    if (!ownerId) return;
    let alive = true;
    const keys = Array.from(new Set(drivePromptCandidates.map((c) => `${c.ge.id}|${c.iso}`)));
    for (const key of keys) {
      const [geId, iso] = key.split('|');
      getGroupEventAssignments(ownerId, geId, iso)
        .then((r) => { if (alive) setPromptAssignments((m) => ({ ...m, [key]: r })); })
        .catch(() => { if (alive) setPromptAssignments((m) => ({ ...m, [key]: null })); });
    }
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ownerId, JSON.stringify(drivePromptCandidates.map((c) => `${c.ge.id}|${c.iso}`))]);
  const drivePrompts = useMemo(
    () => drivePromptCandidates.filter((c) => {
      const r = promptAssignments[`${c.ge.id}|${c.iso}`];
      if (r === undefined) return false; // still checking — don't flash a maybe-wrong ask
      if (r === null) return true;       // couldn't check — better to ask than stay silent
      const leg = c.leg === 'outbound' ? r.outbound : r.return_leg;
      return !(leg && leg.cars.length > 0); // a driver is already set — nobody needs asking
    }),
    [drivePromptCandidates, promptAssignments],
  );

  // Join requests waiting on MY approval, across every event — I'm the affected
  // driver, or the event's creator. Surfaced on the main screen (not just
  // buried in the event detail) so a driver actually sees them.
  const incomingJoins = useMemo(() => {
    if (!ownerId) return [] as { ge: GroupEvent; req: GroupEvent['join_requests'][number] }[];
    return groupEvents.flatMap((ge) =>
      (ge.join_requests ?? [])
        .filter((j) => j.requester_owner !== ownerId && (j.approver_owner === ownerId || ge.owner === ownerId))
        .map((req) => ({ ge, req })),
    );
  }, [groupEvents, ownerId]);


  const [joinRespBusy, setJoinRespBusy] = useState(false);
  async function respondIncomingJoin(ge: GroupEvent, req: GroupEvent['join_requests'][number], decision: 'approve' | 'reject') {
    if (!ownerId) return;
    setJoinRespBusy(true);
    try {
      await respondJoinRequest(ge.id, req.id, ownerId, decision);
      // Stay on the main screen — the card clears and the map/up-next pick the
      // change up from this refresh. Approve always admits them now; if no car
      // can take them yet, that leg shows "Looking for a driver".
      await loadGroupEvents(ownerId, false);
    } catch (e) {
      // Loud, not a box that may be scrolled off — a failed Accept must be seen.
      Alert.alert("Couldn't respond", e instanceof Error ? e.message : String(e));
    } finally {
      setJoinRespBusy(false);
    }
  }

  // "Let me drive this leg" requests waiting on MY yes (I'm the current driver,
  // or the event creator) — shown at the top of the main screen, just like
  // join requests.
  const incomingDrives = useMemo(() => {
    if (!ownerId) return [] as { ge: GroupEvent; req: GroupEvent['drive_requests'][number] }[];
    return groupEvents.flatMap((ge) =>
      (ge.drive_requests ?? [])
        .filter((d) => d.requester_owner !== ownerId && (d.approver_owner === ownerId || ge.owner === ownerId))
        .map((req) => ({ ge, req })),
    );
  }, [groupEvents, ownerId]);
  async function respondIncomingDrive(geId: string, requestId: string, decision: 'approve' | 'reject') {
    if (!ownerId) return;
    setJoinRespBusy(true);
    try {
      await respondDriveRequest(geId, requestId, ownerId, decision);
      await loadGroupEvents(ownerId, false);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setJoinRespBusy(false);
    }
  }

  const isoDay = (d: Date) =>
    `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  // Occurrences the user explicitly closed out with "Done for today" — the
  // main screen then rolls straight to the next day instead of waiting out
  // the post-ride grace. Persisted per account; past entries are pruned on
  // load (a passed occurrence can never show again anyway).
  const [doneOccs, setDoneOccs] = useState<Set<string>>(new Set());
  useEffect(() => {
    if (!ownerId) { setDoneOccs(new Set()); return; }
    AsyncStorage.getItem(`doneOccs:${ownerId}`)
      .then((v) => {
        if (!v) return;
        const today = isoDay(new Date());
        setDoneOccs(new Set((JSON.parse(v) as string[]).filter((k) => k.slice(-10) >= today)));
      })
      .catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ownerId]);
  function markOccDone(geId: string, iso: string) {
    setDoneOccs((prev) => {
      const next = new Set(prev);
      next.add(`${geId}:${iso}`);
      if (ownerId) AsyncStorage.setItem(`doneOccs:${ownerId}`, JSON.stringify([...next])).catch(() => {});
      return next;
    });
  }
  function confirmDoneToday(ge: GroupEvent, iso: string) {
    // Confirmed, not instant — a mistap would silently hide today's whole plan.
    Alert.alert(
      'Done for today?',
      `This hides today's ${eventPlaceName(ge)} ride and shows the next one.`,
      [
        { text: 'Not yet', style: 'cancel' },
        { text: 'Yes, done', onPress: () => markOccDone(ge.id, iso) },
      ],
    );
  }

  // The ISO date of the occurrence the main screen is actually showing. The
  // plan must be fetched FOR THAT DATE, not for the series default — a
  // per-date change (a "just today" driver switch, a per-date availability
  // answer) only lands on that date's generation, so fetching the default
  // left the main screen showing the OLD driver while the event detail (which
  // does pass a date) showed the new one.
  const selectedOccIso = useMemo(() => {
    if (!selectedGeId) return null;
    const ge = groupEvents.find((g) => g.id === selectedGeId);
    const occ = ge ? nextLiveOccurrence(ge) : null;
    if (!occ) return null;
    const d = new Date(occ.start);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedGeId, groupEvents, doneOccs]);

  // The map shows the SELECTED event's latest proposed assignment (both
  // legs' cars). Viewing never triggers a solve — same stance as
  // GroupEventDetail's own section.
  useEffect(() => {
    if (!ownerId || !selectedGeId) { setSelLegs(null); return; }
    let alive = true;
    getGroupEventAssignments(ownerId, selectedGeId, selectedOccIso)
      .then((r) => { if (alive) setSelLegs(r); })
      .catch(() => { if (alive) setSelLegs(null); });
    return () => { alive = false; };
  }, [ownerId, selectedGeId, selectedOccIso, groupEvents]);

  const selectedGe = selectedGeId ? groupEvents.find((g) => g.id === selectedGeId) ?? null : null;
  // Is the selected event within a day (so it gets a live route/itinerary)?
  // A further-out event still shows in the list and on the map (as your house),
  // just without a route. (occurrenceMs/nextLiveOccurrence are hoisted.)
  const DAY_MS = 24 * 60 * 60 * 1000;
  const selectedOccStart = selectedGe ? nextLiveOccurrence(selectedGe)?.start ?? null : null;
  const selectedImminent = selectedOccStart != null && selectedOccStart <= Date.now() + DAY_MS;

  // The main screen shows the next leg YOU'RE actually in — your own car,
  // driving or riding — not just whichever leg happens to be next. A car I'm in
  // on the outbound leg (if it hasn't left yet) wins; otherwise my car on the
  // return leg. Showing a leg I'm not part of (an earlier bug) is never right.
  // "My car" = a car I'm listed in. (Was also excluding response==='declined',
  // but a stale 'declined' then hid my real ride — so the driver's own screen
  // fell back to the WRONG occurrence/leg. A genuine back-out drops me from the
  // car entirely, so plain membership is the correct test — same fix as the
  // detail's CarCard.)
  const myCarOn = (leg: ProposedLeg | null) =>
    leg?.cars.find((c) => c.members.some((m) => m.owner === ownerId)) ?? null;
  // Has the OUTBOUND already left for the occurrence we're showing? Compare
  // against that occurrence's OWN arrival moment (`selectedOccStart`), NOT
  // today's — a recurring event tomorrow morning must still read as "outbound
  // upcoming" even though today's same-time arrival is already in the past.
  const outboundPast = !!(selectedOccStart != null && Date.now() >= selectedOccStart);
  const myOutCar = selLegs ? myCarOn(selLegs.outbound) : null;
  const myRetCar = selLegs ? myCarOn(selLegs.return_leg) : null;
  // Prefer the outbound car while it's still upcoming; once the event's own
  // time has passed, prefer the return car. Fall back to whichever I'm in.
  const nextLegIsReturn = !!((outboundPast || !myOutCar) && myRetCar);
  const myNextCar = nextLegIsReturn ? myRetCar : (myOutCar ?? myRetCar);

  // The accurate "my view" route from the backend (real road geometry, trimmed
  // to my own drop-off on a return leg, no duplicate markers). Fetched for the
  // leg I'm in; while it loads we fall back to the client-side trim below so
  // the map never blanks.
  const [myRouteCp, setMyRouteCp] = useState<Carpool | null>(null);
  useEffect(() => {
    if (!selectedGeId || !ownerId || !myNextCar) { setMyRouteCp(null); return; }
    const leg = nextLegIsReturn ? 'return' : 'outbound';
    let alive = true;
    // Same date as the plan above — otherwise the drawn route is the series
    // default's while the roster is the occurrence's.
    myLegRoute(selectedGeId, ownerId, leg, selectedOccIso)
      .then((cp) => { if (alive) setMyRouteCp(cp); })
      .catch(() => { if (alive) setMyRouteCp(null); });
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedGeId, ownerId, nextLegIsReturn, selectedOccIso, JSON.stringify(myNextCar)]);

  // The carpool to draw for me — the backend's accurate route when we have it,
  // else the client-side trim of my car (see truncateReturnAtViewer).
  const myNextCarpool = useMemo(() => {
    if (myRouteCp) return myRouteCp;
    if (myNextCar?.carpool) {
      return truncateReturnAtViewer(myNextCar.carpool, myRiderIndexIn(myNextCar, ownerId ?? ''));
    }
    return null;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [myRouteCp, myNextCar, ownerId]);
  // Only draw a route when the selected event is within a day; otherwise the
  // map just shows your house (homeFallback) with no route.
  const geMapCarpools = useMemo(
    () => (selectedImminent && myNextCarpool ? [myNextCarpool] : []),
    [selectedImminent, myNextCarpool],
  );
  const geMapTrips = useMemo(
    () => geMapCarpools.flatMap((cp) => [cp.driver, ...cp.riders]),
    [geMapCarpools],
  );

  // Bottom-left map control: which JOINED event the map is showing — only
  // events YOU'RE a participant in, never someone else's (a car's OTHER
  // riders still show as part of your own carpool, which is expected).
  // Sorted soonest-first so the default (and first pick) is your actual
  // next event, not just whichever happens to be first in the list.
  // The occurrence's LAST relevant time (lets-out for two-way, else
  // arrive-by) — lets the "next occurrence" labels skip today once the
  // day's ride is already over.
  function geLastTime(ge: GroupEvent): string {
    return ge.two_way && ge.ret_leave_at ? ge.ret_leave_at : ge.out_arrive_by;
  }
  // The start/end wall-clock ms of an event's occurrence on a given date.
  // `end` is when the occurrence is COMPLETELY over (+5 min grace), NOT when a
  // leg departs — a two-way ride isn't finished the instant the return leg
  // leaves the event (3:20 departure shouldn't drop off the screen at 3:21);
  // it's over once everyone's home. We estimate that as my own be-home-by
  // (`ret_home_by`) when I gave one, else a fixed return-trip tail.
  function occurrenceMs(ge: GroupEvent, date: Date): { start: number; end: number } {
    const y = date.getFullYear();
    const mo = String(date.getMonth() + 1).padStart(2, '0');
    const da = String(date.getDate()).padStart(2, '0');
    const at = (iso: string) => new Date(`${y}-${mo}-${da}T${iso.slice(11)}`).getTime();
    // 15-minute grace past the last leg's finish: the finished (grayed-out)
    // itinerary lingers briefly, then the card rolls to the next day on its
    // own — "Done for today" skips the wait.
    const GRACE_MS = 15 * 60 * 1000;
    const start = at(ge.out_arrive_by);
    let end: number;
    if (ge.two_way && ge.ret_leave_at) {
      const departHome = at(ge.ret_leave_at);
      const mine = ge.participants.find((p) => p.owner === ownerId);
      // Home by my own deadline, or ~45 min after the return departs.
      end = (mine?.ret_home_by ? Math.max(departHome, at(mine.ret_home_by)) : departHome + 45 * 60 * 1000) + GRACE_MS;
    } else {
      end = at(ge.out_arrive_by) + GRACE_MS; // one-way: arrival + grace
    }
    return { start, end };
  }
  // The soonest occurrence of an event that hasn't fully finished yet (its end
  // time is still in the future) — scanning ahead for recurring events. Null if
  // a one-time event has already passed.
  function nextLiveOccurrence(ge: GroupEvent): { start: number; end: number } | null {
    const now = Date.now();
    if (ge.days.length === 0) {
      const d = new Date(ge.out_arrive_by);
      if (doneOccs.has(`${ge.id}:${isoDay(d)}`)) return null;
      const occ = occurrenceMs(ge, d);
      return occ.end > now ? occ : null;
    }
    const today = new Date();
    for (let i = 0; i < 60; i++) {
      const d = new Date(today.getFullYear(), today.getMonth(), today.getDate() + i);
      if (!ge.days.includes(d.getDay())) continue;
      // "Done for today" closed this occurrence out — roll to the next one.
      if (doneOccs.has(`${ge.id}:${isoDay(d)}`)) continue;
      const occ = occurrenceMs(ge, d);
      if (occ.end > now) return occ;
    }
    return null;
  }

  // Only events happening within the next day are shown on the main screen
  // (past ones are hidden, and anything further out lives in the Calendar tab).
  // "Imminent" = an occurrence that hasn't finished AND starts within 24h (or is
  // already under way).
  // Every joined event that hasn't fully finished, soonest-first — these are
  // all LISTED (clickable), past ones hidden. Only the ones within a day
  // actually populate a route/itinerary (see selectedImminent below).
  const futureEvents = useMemo(
    () => groupEvents
      .filter((g) => g.joined)
      .map((g) => ({ g, occ: nextLiveOccurrence(g) }))
      .filter((x): x is { g: GroupEvent; occ: { start: number; end: number } } => x.occ != null)
      .sort((a, b) => a.occ.start - b.occ.start),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [groupEvents, doneOccs],
  );
  // The events whose day is actually here (or under way) — each gets its own
  // two-leg itinerary card on the main screen.
  const imminentWithOcc = useMemo(
    () => futureEvents.filter((x) => x.occ.start <= Date.now() + DAY_MS),
    [futureEvents],
  );

  // Auto-select the soonest future event so the map/list reflect it; clear the
  // selection only if there are no future events at all.
  useEffect(() => {
    if (futureEvents.length === 0) { if (selectedGeId) setSelectedGeId(null); return; }
    if (!selectedGeId || !futureEvents.some((x) => x.g.id === selectedGeId)) {
      setSelectedGeId(futureEvents[0].g.id);
    }
  }, [futureEvents, selectedGeId]);
  // Tapping the switcher opens a picker (not a blind cycle) so you can jump
  // straight to the event you want instead of tapping through them one at a time.
  const [mapPickerOpen, setMapPickerOpen] = useState(false);

  const liveGeDetail = geDetailId ? groupEvents.find((g) => g.id === geDetailId) ?? null : null;

  // Open the event detail ON its next live occurrence (not today) — so it shows
  // the same upcoming plan the main screen does, including a rider who just
  // joined it. Opening on "today" showed a passed/frozen occurrence that hadn't
  // picked up the change. `leg`, when given (from a request card), auto-scrolls
  // the sheet to that leg's plan.
  function openGeDetail(ge: GroupEvent, leg: 'outbound' | 'return' | null = null) {
    const occ = nextLiveOccurrence(ge);
    setGeDetailDate(occ ? new Date(occ.start) : null);
    setGeDetailLeg(leg);
    setGeDetailId(ge.id);
  }
  // "today" / "tomorrow" / "Mon, Jul 13" for a request card's occurrence.
  function occDayLabel(ms: number): string {
    const startOfDay = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
    const diff = Math.round((startOfDay(new Date(ms)) - startOfDay(new Date())) / DAY_MS);
    if (diff === 0) return 'today';
    if (diff === 1) return 'tomorrow';
    if (diff === -1) return 'yesterday';
    return new Date(ms).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
  }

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

  async function answerDrivePrompt(ge: GroupEvent, iso: string, leg: 'outbound' | 'return', state: 'yes' | 'no') {
    if (!ownerId) return;
    try {
      await setAvailability(ownerId, ge.id, iso, leg, state);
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
    // Every OTHER participant's look comes back on `participants` for any
    // event we've already fetched — pool it here so a person's photo/avatar
    // shows up on every map, not just their own profile screen.
    groupEvents.forEach((ge) => {
      ge.participants.forEach((p) => {
        if (!p.username) return;
        if (p.photo_base64) photos[p.username] = p.photo_base64;
        else if (p.avatar_emoji) avatars[p.username] = p.avatar_emoji;
      });
    });
    return { photos, avatars };
  }, [profile, username, groupEvents]);

  if (!authChecked) {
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
        <CalendarTab events={groupEvents} meId={ownerId} onSelectEvent={(ge, date) => { setGeDetailDate(date); setGeDetailId(ge.id); }} />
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
          onDeleteGroup={doDeleteGroup}
          friends={friends}
          groupEvents={groupEvents}
          groupEventsLoading={groupEventsLoading}
          onGroupEventChanged={upsertGroupEvent}
          onLeaveGroupEvent={doLeaveGroupEvent}
          onOpenChat={openThread}
          onOpenJoinedEvent={(ge) => openGeDetail(ge)}
          prefillHome={home}
        />
      ) : (
      <View style={styles.eventsRegion}>
      {/* Life360-style shell: the map IS the screen, with floating circular
          controls over it; everything else lives in the draggable rounded
          sheet that peeks up from the bottom. */}
      <View style={styles.mapWrap}>
        <CarpoolMap
          trips={geMapTrips}
          carpools={geMapCarpools}
          homeFallback={home}
          selectedId={null}
          onSelect={() => {}}
          height={MAP_HEIGHT}
          // Lift the recenter button clear of the collapsed sheet and put it
          // on the LEFT so it never collides with the right-edge action stack.
          recenterInsetBottom={MAP_CTRL_INSET}
          recenterSide="left"
          // One notch tighter than the universal default fit, with slightly
          // bigger person pins — this is the hero map.
          zoomAdjust={1}
          pinScale={1.2}
          destEmoji={selectedGe ? eventEmoji(selectedGe) : undefined}
        />
        {/* Floating top bar: settings · the event pill (tap to switch) · inbox. */}
        <View style={styles.floatTopRow} pointerEvents="box-none">
          <Pressable onPress={() => setProfileVisible(true)} style={styles.floatCircle} hitSlop={6}>
            <Text style={styles.floatIcon}>⚙️</Text>
            {drafts.length > 0 && (
              <View style={styles.headerBadge}>
                <Text style={styles.headerBadgeText}>{drafts.length}</Text>
              </View>
            )}
          </Pressable>
          <Pressable
            onPress={() => (futureEvents.length > 0 ? setMapPickerOpen(true) : openCreateEvent())}
            style={styles.floatPill}
          >
            <Text style={styles.floatPillEmoji}>{selectedGe ? eventEmoji(selectedGe) : '🚗'}</Text>
            <Text style={styles.floatPillText} numberOfLines={1}>
              {selectedGe ? eventPlaceName(selectedGe) : 'SchlApp'}
            </Text>
          </Pressable>
          <Pressable onPress={() => setChatListOpen(true)} style={styles.floatCircle} hitSlop={6}>
            <Text style={styles.floatIcon}>💬</Text>
            {totalUnread > 0 && (
              <View style={styles.headerBadge}>
                <Text style={styles.headerBadgeText}>{totalUnread > 9 ? '9+' : totalUnread}</Text>
              </View>
            )}
          </Pressable>
        </View>
        {/* Floating right-edge actions: add an event, join by code, drafts. */}
        <View style={styles.floatRightCol} pointerEvents="box-none">
          <Pressable onPress={openCreateEvent} style={[styles.floatCircle, styles.floatCircleAccent]} hitSlop={6}>
            <Text style={styles.floatIconAccent}>＋</Text>
          </Pressable>
          <Pressable onPress={() => setJoinOpen(true)} style={styles.floatCircle} hitSlop={6}>
            <Text style={styles.floatIcon}>🔑</Text>
          </Pressable>
          {drafts.length > 0 && (
            <Pressable onPress={() => setDraftsOpen(true)} style={styles.floatCircle} hitSlop={6}>
              <Text style={styles.floatIcon}>📝</Text>
            </Pressable>
          )}
        </View>
      </View>

      <DraggableSheet expandedTop={SHEET_EXPANDED_TOP} collapsedTop={SHEET_COLLAPSED_TOP}>
        {error && (
          <View style={styles.errorBox}>
            <Text style={styles.errorText}>{error}</Text>
            <Text style={styles.errorHint}>
              Is the backend running? (uvicorn app.main:app --reload)
            </Text>
          </View>
        )}

        {incomingJoins.length > 0 && (
          <View style={{ marginBottom: 4 }}>
            {incomingJoins.map(({ ge, req }) => {
              const occ = nextLiveOccurrence(ge);
              return (
                <IncomingJoinCard
                  key={req.id}
                  ge={ge}
                  req={req}
                  occLabel={occ ? occDayLabel(occ.start) : null}
                  meId={ownerId ?? ''}
                  busy={joinRespBusy}
                  onRespond={(decision) => respondIncomingJoin(ge, req, decision)}
                />
              );
            })}
          </View>
        )}

        {incomingDrives.length > 0 && (
          <View style={{ marginBottom: 4 }}>
            {incomingDrives.map(({ ge, req }) => (
              <IncomingDriveCard
                key={req.id}
                ge={ge}
                req={req}
                meId={ownerId ?? ''}
                username={username}
                busy={joinRespBusy}
                onRespond={(decision) => respondIncomingDrive(ge.id, req.id, decision)}
              />
            ))}
          </View>
        )}

        {/* The weekly prompt — one friendly ask per event still missing this
            week's schedule. Answering it is what feeds the whole week's
            planning, so it sits above everything else. */}
        {/* "Can you drive …?" asks come BEFORE the itinerary — an unanswered
            question the carpool is waiting on outranks a plan you've seen. */}
        {drivePrompts.length > 0 && (
          <View style={{ marginBottom: 4 }}>
            {drivePrompts.map(({ ge, iso, leg, when }) => (
              <View key={`${ge.id}:${iso}:${leg}`} style={styles.drivePromptCard}>
                <Text style={styles.drivePromptText} numberOfLines={2}>
                  {leg === 'outbound'
                    ? `🚗 Can you drive to ${eventPlaceName(ge)} at ${hhmm(ge.out_arrive_by)} ${when}?`
                    : `🚗 Can you drive back from ${eventPlaceName(ge)} at ${hhmm(ge.ret_leave_at ?? ge.out_arrive_by)} ${when}?`}
                </Text>
                <View style={{ flexDirection: 'row', gap: 8, marginTop: 8 }}>
                  <Pressable onPress={() => answerDrivePrompt(ge, iso, leg, 'no')} style={styles.drivePromptNo}>
                    <Text style={styles.drivePromptNoText}>No</Text>
                  </Pressable>
                  <Pressable onPress={() => answerDrivePrompt(ge, iso, leg, 'yes')} style={styles.drivePromptYes}>
                    <Text style={styles.drivePromptYesText}>Yes, I can</Text>
                  </Pressable>
                </View>
              </View>
            ))}
          </View>
        )}

        {/* The up-next itineraries sit BELOW any pending requests, so a
            "someone wants a ride" ask is the first thing you see. One card
            per imminent event, each holding BOTH legs of that day (drop off +
            pick up, done legs grayed) — see UpNextCard.tsx. */}
        {ownerId && imminentWithOcc.map(({ g, occ }) => (
          <UpNextEventCard
            key={g.id}
            ge={g}
            occStart={occ.start}
            occLabel={occDayLabel(occ.start)}
            occIso={isoDay(new Date(occ.start))}
            ownerId={ownerId}
            username={username}
            onDoneToday={() => confirmDoneToday(g, isoDay(new Date(occ.start)))}
          />
        ))}
        {/* No imminent ride → nothing above; the plan section leads instead.
            (The old "No events for N days" banner read as noise.) */}

        {/* The week planner sits BELOW the live itinerary — today's ride is
            what a parent checks first; planning comes second. Life360-style
            boxless rows: icon in a soft circle, bold action, gray subline. */}
        {weeklyUnanswered.length > 0 && (
          <View style={{ marginBottom: 6 }}>
            <Text style={styles.sectionTitle}>Plan for the week ahead</Text>
            {weeklyUnanswered.map((e) => (
              <Pressable key={e.group_event_id} onPress={() => setWeeklyEvent(e)} style={styles.weeklyRow}>
                <View style={styles.weeklyLogo}>
                  <Text style={styles.weeklyLogoEmoji}>{e.emoji?.trim() || '📍'}</Text>
                </View>
                <View style={{ flex: 1 }}>
                  <Text style={styles.weeklyRowText} numberOfLines={1}>
                    Plan {e.title?.trim() || e.place.split(',')[0]}
                  </Text>
                  <Text style={styles.weeklyRowSub} numberOfLines={1}>Set your days and times</Text>
                </View>
                <Text style={styles.weeklyRowChevron}>›</Text>
              </Pressable>
            ))}
          </View>
        )}

        {eventInvites.length > 0 && (
          <View style={{ marginBottom: 4 }}>
            <Text style={styles.sectionTitle}>Invited by friends</Text>
            {eventInvites.map((inv) => (
              <View key={inv.group_event.id} style={styles.inviteCardGe}>
                <Text style={styles.inviteCardGeTitle} numberOfLines={1}>
                  {eventPlaceName(inv.group_event)}
                </Text>
                <Text style={styles.inviteCardGeSub} numberOfLines={2}>
                  {inv.from_username ?? 'A friend'} invited you · there by {hhmm(inv.group_event.out_arrive_by)}
                  {inv.group_event.two_way && inv.group_event.ret_leave_at
                    ? ` · departure at ${hhmm(inv.group_event.ret_leave_at)}` : ''}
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
                      {eventPlaceName(ge)}
                    </Text>
                    <Text style={styles.inviteCardGeSub} numberOfLines={2}>
                      Posted to your group · there by {hhmm(ge.out_arrive_by)}
                      {ge.two_way && ge.ret_leave_at ? ` · departure at ${hhmm(ge.ret_leave_at)}` : ''}
                      {' · '}{ge.participants.filter((p) => p.status === 'joined').length} famil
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
            {futureEvents.length > 0 && (<>
            <Text style={styles.sectionTitle}>Your events</Text>
            {futureEvents.map(({ g: ge }) => {
              const joined = ge.participants.filter((p) => p.status === 'joined').length;
              const isSel = ge.id === selectedGeId;
              // A pending request that concerns me on this event — one I sent, one
              // I approve (I'm the driver being asked), or any on an event I own.
              const hasPending =
                (ge.join_requests ?? []).some((j) => j.requester_owner === ownerId || j.approver_owner === ownerId || (ge.owner === ownerId && j.requester_owner !== ownerId))
                || (ge.drive_requests ?? []).some((r) => r.requester_owner === ownerId || r.approver_owner === ownerId || (ge.owner === ownerId && r.requester_owner !== ownerId));
              return (
                // Same boxless Life360 row as the plan section: emoji in a
                // soft circle, name + quiet sublines, chevron. Single tap
                // SELECTS (populates the map above); tapping the selected row
                // opens the detail page. Selection reads from the accent name
                // + slightly deeper circle, not a tinted box.
                <Pressable
                  key={ge.id}
                  onPress={() => (isSel ? openGeDetail(ge) : setSelectedGeId(ge.id))}
                  style={styles.geRow}
                >
                  <View style={[styles.geLogo, isSel && styles.geLogoOn]}>
                    <Text style={styles.geLogoEmoji}>{eventEmoji(ge)}</Text>
                  </View>
                  <View style={{ flex: 1 }}>
                    <Text style={[styles.geName, isSel && styles.geNameOn]} numberOfLines={1}>
                      {eventPlaceName(ge)}
                    </Text>
                    <Text style={styles.geMeta} numberOfLines={1}>
                      {recurrenceLabel(ge.days)}{' · '}{joined} famil{joined === 1 ? 'y' : 'ies'}
                    </Text>
                    <Text style={styles.geMeta} numberOfLines={1}>
                      Drop-off by {hhmm(ge.out_arrive_by)}
                    </Text>
                  </View>
                  {hasPending && <Text style={styles.pendingBadge}>⏳</Text>}
                  <Text style={styles.weeklyRowChevron}>›</Text>
                </Pressable>
              );
            })}
            </>)}
          </>
        )}
      </DraggableSheet>
      </View>
      )}

      <View style={styles.bottomTabBar}>
        <Pressable
          onPress={() => setActiveTab('events')}
          style={styles.bottomTabBtn}
          hitSlop={4}
        >
          <Text style={[styles.bottomTabIcon, activeTab === 'events' && styles.bottomTabIconActive]}>🏠</Text>
          <Text style={[styles.bottomTabLabel, activeTab === 'events' && styles.bottomTabLabelActive]}>Home</Text>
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
          onLogout={logout}
          onDeleteAccount={deleteAccountAndLogout}
          onSaved={(p) => {
            setProfile(p);
            if (p.home_lat != null && p.home_lng != null) {
              setHome({ lat: p.home_lat, lng: p.home_lng, label: p.home_label ?? undefined });
            }
          }}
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

      {weeklyEvent && ownerId && weeklyPrompt && (
        <WeeklyPromptSheet
          owner={ownerId}
          event={weeklyEvent}
          weekStart={weeklyPrompt.week_start}
          // Each day starts from my standing party size / offered seats.
          defaultRiders={groupEvents.find((g) => g.id === weeklyEvent.group_event_id)?.participants.find((p) => p.owner === ownerId)?.party_size ?? 1}
          defaultSeats={groupEvents.find((g) => g.id === weeklyEvent.group_event_id)?.participants.find((p) => p.owner === ownerId)?.seats ?? 1}
          onClose={() => setWeeklyEvent(null)}
          onSubmitted={(ge) => {
            upsertGroupEvent(ge);
            if (ownerId) void loadWeeklyPrompt(ownerId);
          }}
        />
      )}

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
      {mapPickerOpen && (
        <Modal visible transparent animationType="fade" onRequestClose={() => setMapPickerOpen(false)}>
          <Pressable style={styles.centerBackdropDrafts} onPress={() => setMapPickerOpen(false)}>
            <Pressable style={styles.draftsCard} onPress={() => {}}>
              <Text style={styles.draftsTitle}>Show on map</Text>
              {futureEvents.map(({ g: ge }) => (
                <Pressable
                  key={ge.id}
                  style={styles.draftRow}
                  onPress={() => { setSelectedGeId(ge.id); setMapPickerOpen(false); }}
                >
                  <View style={{ flex: 1 }}>
                    <Text style={styles.draftName} numberOfLines={1}>{eventPlaceName(ge)}</Text>
                    <Text style={styles.draftMeta}>
                      {ge.days.length > 0 ? nextOccurrenceLabel(ge.days, geLastTime(ge)) : dateLabel(ge.out_arrive_by)}
                    </Text>
                  </View>
                  {ge.id === selectedGeId && <Text style={styles.draftDelete}>✓</Text>}
                </Pressable>
              ))}
            </Pressable>
          </Pressable>
        </Modal>
      )}
      {joinOpen && ownerId && (
        <GroupEventForm
          owner={ownerId}
          mode="join"
          prefillHome={home}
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
          prefillHome={home}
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
          initialDate={geDetailDate}
          initialLeg={geDetailLeg}
          onClose={() => { setGeDetailId(null); setGeDetailDate(null); setGeDetailLeg(null); }}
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
  // Life360-style tab bar: a clean white bar floating over the content
  // (soft top shadow, no hairline), icons above labels, blue active tint.
  // High elevation + zIndex so the draggable sheet (which extends BELOW its
  // layout box when collapsed) can never paint over it — the tabs must always
  // be visible.
  bottomTabBar: {
    flexDirection: 'row', backgroundColor: '#fff', paddingTop: 10, paddingBottom: 24,
    shadowColor: '#1e293b', shadowOpacity: 0.1, shadowRadius: 10,
    shadowOffset: { width: 0, height: -3 }, elevation: 30, zIndex: 30,
  },
  bottomTabBtn: { flex: 1, alignItems: 'center', gap: 3 },
  bottomTabIcon: { fontSize: 22, opacity: 0.4 },
  bottomTabIconActive: { opacity: 1 },
  bottomTabLabel: { fontSize: 11.5, color: '#94a3b8', fontWeight: '600' },
  bottomTabLabelActive: { color: '#4A90E2', fontWeight: '800' },
  busyOverlay: {
    position: 'absolute', left: 0, right: 0, top: 0, bottom: 0,
    backgroundColor: 'rgba(15,23,42,0.55)', alignItems: 'center', justifyContent: 'center', gap: 8,
  },
  busyOverlayCheck: { fontSize: 48, color: '#8FBEF5', fontWeight: '800' },
  busyOverlayText: { fontSize: 16, color: '#fff', fontWeight: '700' },
  // --- the Life360-style shell -------------------------------------------
  // The events tab fills the space above the tab bar; the map sits at its top
  // and the draggable sheet floats over the lower part.
  eventsRegion: { flex: 1, position: 'relative' },
  mapWrap: { position: 'relative', height: MAP_HEIGHT },
  floatTopRow: {
    position: 'absolute', top: 44, left: 14, right: 14,
    flexDirection: 'row', alignItems: 'center', gap: 10,
  },
  floatCircle: {
    width: 46, height: 46, borderRadius: 23, backgroundColor: '#fff',
    alignItems: 'center', justifyContent: 'center',
    shadowColor: '#1e293b', shadowOpacity: 0.18, shadowRadius: 8,
    shadowOffset: { width: 0, height: 2 }, elevation: 4,
  },
  floatCircleAccent: { backgroundColor: '#4A90E2' },
  floatIcon: { fontSize: 19 },
  floatIconAccent: { fontSize: 26, color: '#fff', fontWeight: '800', marginTop: -2 },
  floatPill: {
    flex: 1, height: 46, borderRadius: 999, backgroundColor: '#fff',
    flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8,
    paddingHorizontal: 14,
    shadowColor: '#1e293b', shadowOpacity: 0.18, shadowRadius: 8,
    shadowOffset: { width: 0, height: 2 }, elevation: 4,
  },
  floatPillEmoji: { fontSize: 16 },
  floatPillText: { fontSize: 16, color: '#0f172a', fontWeight: '800', flexShrink: 1 },
  // The right-edge action stack floats just above the collapsed sheet's top
  // edge (bottom of the map). The map's own recenter button sits on the LEFT
  // at the same height, so the two never collide.
  floatRightCol: {
    position: 'absolute', right: 14, bottom: MAP_CTRL_INSET, alignItems: 'center', gap: 10,
  },
  historyScreen: { flex: 1, backgroundColor: '#fff', paddingHorizontal: 16, paddingTop: 56, paddingBottom: 8 },
  historyTitle: { fontSize: 18, fontWeight: '800', color: '#111' },
  historyLink: { paddingVertical: 8, marginBottom: 4 },
  historyLinkText: { fontSize: 13, color: '#64748b', fontWeight: '600' },
  nudgeBtn: {
    alignSelf: 'flex-start', borderWidth: 1, borderColor: '#4A90E2', borderRadius: 18,
    paddingHorizontal: 14, paddingVertical: 8,
  },
  nudgeBtnSent: { borderColor: '#4A90E2', backgroundColor: '#eff6ff' },
  nudgeBtnText: { fontSize: 13, color: '#4A90E2', fontWeight: '700' },
  nudgeBtnTextSent: { color: '#2F6FD6' },
  saveOrderBtnSubtle: { borderColor: '#4A90E2' },
  saveOrderBtnSubtleText: { color: '#2F6FD6' },
  pastEventRow: {
    flexDirection: 'row', alignItems: 'center', paddingVertical: 12,
    borderBottomWidth: 1, borderBottomColor: '#f1f5f9', gap: 12,
  },
  pastEventTitle: { fontSize: 15, fontWeight: '700', color: '#475569' },
  pastEventSub: { fontSize: 12, color: '#94a3b8', marginTop: 2 },
  pastEventDelete: { fontSize: 13, color: '#b91c1c', fontWeight: '700' },
  deleteAllBtn: { alignSelf: 'flex-end', paddingVertical: 8, marginBottom: 4 },
  headerBadge: {
    position: 'absolute', top: -4, right: -4, minWidth: 18, height: 18, borderRadius: 9,
    backgroundColor: '#ef4444', alignItems: 'center', justifyContent: 'center', paddingHorizontal: 4,
  },
  headerBadgeText: { color: '#fff', fontSize: 11, fontWeight: '800' },


  sectionTitle: { ...SUBHEAD, marginTop: 16, marginBottom: 8 },
  agendaDayLabel: {
    fontSize: 12, fontWeight: '800', color: '#2F6FD6', marginTop: 10, marginBottom: 4,
  },

  empty: { marginTop: 24, alignItems: 'center', paddingHorizontal: 10 },
  emptyTitle: { fontSize: 18, fontWeight: '700', color: '#111' },
  emptyBody: { fontSize: 14, color: '#64748b', textAlign: 'center', marginTop: 6, marginBottom: 16 },
  button: {
    backgroundColor: '#e6effc', paddingVertical: 14, paddingHorizontal: 20, borderRadius: 16,
    alignItems: 'center',
  },
  buttonText: { color: '#2F6FD6', fontSize: 15, fontWeight: '700' },
  saveOrderBtn: { backgroundColor: '#e6effc' },

  eventRow: {
    flexDirection: 'row', alignItems: 'center', gap: 10,
    paddingVertical: 14, paddingHorizontal: 14, marginBottom: 10,
    borderRadius: 16, borderWidth: 1, borderColor: '#eef0f6', backgroundColor: '#fff',
    shadowColor: '#1e293b', shadowOpacity: 0.06, shadowRadius: 8, shadowOffset: { width: 0, height: 2 },
    elevation: 2,
  },
  eventRowOn: { borderColor: '#c7d6fb', backgroundColor: '#f5f8ff' },
  eventRowHover: { borderColor: '#c7d6fb', backgroundColor: '#f9fafe' },
  eventTitle: { fontSize: 15, fontWeight: '700', color: '#111' },
  eventSub: { fontSize: 12, color: '#64748b', marginTop: 2 },
  eventPendingInvite: { fontSize: 12, color: '#2F6FD6', fontWeight: '700', marginTop: 2 },
  confirmedLine: { fontSize: 12, color: '#2F6FD6', fontWeight: '700', marginTop: 3 },
  rowActionLine: { fontSize: 12, color: '#4A90E2', fontWeight: '700', marginTop: 3 },
  rowActionBox: { borderRadius: 6, marginLeft: -4, marginTop: 1, paddingHorizontal: 4, paddingVertical: 1 },
  rowActionBoxHover: { backgroundColor: '#eff6ff' },
  askRow: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between',
    paddingVertical: 8, borderBottomWidth: 1, borderBottomColor: '#f1f5f9',
  },
  askName: { flex: 1, fontSize: 14, color: '#0f172a' },
  askCancel: { fontSize: 13, fontWeight: '700', color: '#b91c1c', paddingLeft: 12 },
  inviteAccept: { fontSize: 13, fontWeight: '700', color: '#2F6FD6' },
  chatBtn: {
    backgroundColor: '#eff6ff', borderWidth: 1, borderColor: '#bfdbfe',
    borderRadius: 10, paddingVertical: 12, alignItems: 'center',
  },
  chatBtnText: { color: '#2F6FD6', fontSize: 15, fontWeight: '700' },
  chatRow: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between',
    backgroundColor: '#eff6ff', borderWidth: 1, borderColor: '#bfdbfe',
    borderRadius: 10, paddingVertical: 11, paddingHorizontal: 14, marginBottom: 8,
  },
  chatRowName: { color: '#2F6FD6', fontSize: 15, fontWeight: '700', flex: 1 },
  chatRowBadge: {
    minWidth: 20, height: 20, borderRadius: 10, backgroundColor: '#ef4444',
    alignItems: 'center', justifyContent: 'center', paddingHorizontal: 6,
  },
  chatRowBadgeText: { color: '#fff', fontSize: 12, fontWeight: '800' },
  removeBtn: { paddingHorizontal: 4 },
  removeText: { fontSize: 16, color: '#94a3b8' },

  summary: {
    flexDirection: 'row', alignItems: 'center', backgroundColor: '#ecfdf5',
    borderRadius: 16, borderWidth: 1, borderColor: '#a7f3d0',
    paddingVertical: 14, marginTop: -2, marginBottom: 10, marginHorizontal: 2,
  },
  summaryItem: { flex: 1, alignItems: 'center' },
  summaryDivider: { width: 1, alignSelf: 'stretch', backgroundColor: '#a7f3d0' },
  summaryLabel: { fontSize: 12, color: '#047857', fontWeight: '600' },
  summaryTime: { fontSize: 24, color: '#2F6FD6', fontWeight: '800', marginTop: 2, fontVariant: ['tabular-nums'] },
  summaryGrace: { fontSize: 12, color: '#047857', fontWeight: '600', fontVariant: ['tabular-nums'] },
  itineraryToggle: { alignItems: 'center', paddingVertical: 6, marginBottom: 6 },
  itineraryToggleText: { fontSize: 12, color: '#4A90E2', fontWeight: '700' },


  noMatch: {
    backgroundColor: '#eaf2fe', borderRadius: 12, padding: 16,
    borderWidth: 1, borderColor: '#fde68a',
  },
  noMatchTitle: { fontSize: 16, fontWeight: '700', color: '#1e3a8a' },
  noMatchBody: { fontSize: 14, color: '#2F6FD6', marginTop: 6 },

  waiting: {
    backgroundColor: '#fff7ed', borderRadius: 12, padding: 16,
    borderWidth: 1, borderColor: '#fed7aa',
  },
  waitingTitle: { fontSize: 16, fontWeight: '700', color: '#1e3a8a' },
  waitingBody: { fontSize: 14, color: '#c2410c', marginTop: 6 },

  reqCard: {
    flexDirection: 'row', alignItems: 'center', gap: 8,
    backgroundColor: '#eff6ff', borderRadius: 12, padding: 12, marginBottom: 8,
    borderWidth: 1, borderColor: '#bfdbfe',
  },
  reqWho: { fontSize: 14, fontWeight: '700', color: '#1e3a8a' },
  reqMeta: { fontSize: 12, color: '#2F6FD6', marginTop: 2 },
  reqBtn: { paddingHorizontal: 12, paddingVertical: 8, borderRadius: 8 },
  reqAccept: { backgroundColor: '#e6effc' },
  reqAcceptText: { color: '#2F6FD6', fontSize: 13, fontWeight: '700', textAlign: 'center' },
  reqDecline: { backgroundColor: '#fff', borderWidth: 1, borderColor: '#cbd5e1' },
  reqDeclineText: { color: '#475569', fontSize: 13, fontWeight: '700', textAlign: 'center' },
  reqDetails: { fontSize: 11, color: '#4A90E2', fontWeight: '600', marginTop: 3 },
  reqDoesntFit: { fontSize: 11, color: '#2F6FD6', fontWeight: '700', marginTop: 3 },

  handleRow: {
    flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8,
  },
  close: { fontSize: 15, color: '#4A90E2', fontWeight: '600' },

  modalBackdrop: { flex: 1, backgroundColor: 'rgba(0,0,0,0.35)' },
  modalSheet: {
    maxHeight: '82%', backgroundColor: '#fff', borderTopLeftRadius: 18, borderTopRightRadius: 18,
    paddingHorizontal: 20, paddingTop: 12, paddingBottom: 8,
  },
  modalTitle: { fontSize: 18, fontWeight: '800', color: '#111', flex: 1, marginRight: 12 },
  modalBtnRow: { flexDirection: 'row', gap: 10, marginTop: 18 },

  detailRow: {
    flexDirection: 'row', justifyContent: 'space-between', alignItems: 'flex-start',
    paddingVertical: 10, borderBottomWidth: 1, borderBottomColor: '#f1f5f9',
  },
  detailLabel: { fontSize: 13, color: '#64748b', fontWeight: '600' },
  detailValue: { fontSize: 14, color: '#111', fontWeight: '700', flexShrink: 1, textAlign: 'right', marginLeft: 12 },

  addedBox: {
    marginTop: 14, backgroundColor: '#fff7ed', borderRadius: 10, padding: 12,
    borderWidth: 1, borderColor: '#fed7aa',
  },
  addedText: { fontSize: 14, color: '#1e3a8a', fontWeight: '700' },
  previewEta: { fontSize: 14, color: '#2F6FD6', fontWeight: '700', marginTop: 4 },
  liveLocation: { fontSize: 13, color: '#1f2937', fontWeight: '600', marginTop: 6 },
  star: { fontSize: 28, color: '#f59e0b' },

  tripSummaryCard: {
    backgroundColor: '#eff6ff', borderRadius: 14, padding: 18,
    borderWidth: 1, borderColor: '#bfdbfe', marginBottom: 4,
  },
  tripSummaryTitle: { fontSize: 17, fontWeight: '700', color: '#1e3a8a' },
  tripSummaryLine: { fontSize: 15, color: '#2F6FD6', marginTop: 4, lineHeight: 21 },
  tripSummaryAvatar: { width: 40, height: 40, borderRadius: 20 },
  editEventBtn: { alignSelf: 'flex-end', marginTop: 10 },
  editEventBtnText: { fontSize: 13, color: '#4A90E2', fontWeight: '700' },
  detailStatus: { marginTop: 14, borderWidth: 1, borderRadius: 10, padding: 12 },
  detailStatusText: { fontSize: 15, fontWeight: '800' },
  detailStatusSub: { fontSize: 13, color: '#64748b', marginTop: 4 },

  memberRow: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between',
    paddingVertical: 11, borderBottomWidth: 1, borderBottomColor: '#f1f5f9',
  },
  memberAvatar: { width: 36, height: 36, borderRadius: 18, marginRight: 10 },
  memberAvatarEmojiWrap: { backgroundColor: '#f1f5f9', alignItems: 'center', justifyContent: 'center' },
  memberAvatarEmoji: { fontSize: 18 },
  memberName: { fontSize: 14, color: '#111', fontWeight: '700' },
  memberHandle: { fontSize: 11, color: '#94a3b8', marginTop: 1 },
  memberContact: { fontSize: 12, color: '#4A90E2', marginTop: 2 },
  memberMap: { fontSize: 12, color: '#4A90E2', fontWeight: '600' },

  pviUsername: { fontSize: 13, color: '#94a3b8', textAlign: 'center', marginTop: 2 },
  pviLine: { fontSize: 14, color: '#334155', textAlign: 'center', marginTop: 8 },
  pviBio: { fontSize: 14, color: '#475569', textAlign: 'center', marginTop: 10, fontStyle: 'italic' },
  pviEmpty: { fontSize: 13, color: '#94a3b8', textAlign: 'center', marginTop: 10 },
  pviCloseBtn: { marginTop: 18, alignItems: 'center', paddingVertical: 10 },
  pviCloseText: { color: '#4A90E2', fontSize: 15, fontWeight: '700' },

  previewMap: { borderRadius: 12, overflow: 'hidden', marginBottom: 8 },
  soloRouteEta: { fontSize: 12, color: '#64748b', marginBottom: 8 },
  previewLoading: { height: 200, alignItems: 'center', justifyContent: 'center', backgroundColor: '#f1f5f9', gap: 8 },
  previewHint: { fontSize: 12, color: '#64748b', marginBottom: 8 },
  pickerSub: { fontSize: 13, color: '#64748b', marginBottom: 10 },
  pickerEmpty: { fontSize: 14, color: '#64748b', marginTop: 20, textAlign: 'center' },
  msgInput: {
    borderWidth: 1, borderColor: '#cbd5e1', borderRadius: 10, paddingHorizontal: 12,
    paddingVertical: 10, fontSize: 14, color: '#111', minHeight: 44, marginBottom: 10,
  },
  candRow: {
    flexDirection: 'row', alignItems: 'center', gap: 8,
    paddingVertical: 12, borderBottomWidth: 1, borderBottomColor: '#f1f5f9',
  },
  candAvatar: { width: 48, height: 48, borderRadius: 24, marginBottom: 6 },
  candName: { fontSize: 15, fontWeight: '700', color: '#111' },
  candMeta: { fontSize: 12, color: '#64748b', marginTop: 2 },

  msgBox: {
    marginTop: 14, backgroundColor: '#eff6ff', borderRadius: 10, padding: 12,
    borderWidth: 1, borderColor: '#bfdbfe',
  },
  msgFrom: { fontSize: 12, color: '#2F6FD6', fontWeight: '700' },
  msgText: { fontSize: 14, color: '#1e3a8a', marginTop: 3, fontStyle: 'italic' },

  changedBadge: { fontSize: 12, color: '#2F6FD6', fontWeight: '700', marginTop: 3 },
  inviteBadge: { fontSize: 12, color: '#4A90E2', fontWeight: '700', marginTop: 3 },
  unreadBadge: { fontSize: 12, color: '#dc2626', fontWeight: '800', marginTop: 3 },
  invitedRow: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between',
    paddingVertical: 9, borderBottomWidth: 1, borderBottomColor: '#f1f5f9',
  },
  invitedName: { fontSize: 14, color: '#334155', fontWeight: '600', flex: 1, marginRight: 12 },
  invitedCancel: { fontSize: 13, color: '#b91c1c', fontWeight: '700' },

  inviteBox: {
    marginTop: 14, backgroundColor: '#eff6ff', borderRadius: 10, padding: 12,
    borderWidth: 1, borderColor: '#c7dbf7',
  },
  inviteBoxLabel: { fontSize: 12, color: '#2F6FD6', fontWeight: '700' },
  inviteBoxRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginTop: 6 },
  inviteBoxCode: { fontSize: 22, fontWeight: '800', color: '#1e3a8a', letterSpacing: 2 },
  inviteBoxShareBtn: {
    paddingHorizontal: 14, paddingVertical: 8, borderRadius: 10, backgroundColor: '#e6effc',
  },
  inviteBoxShareText: { color: '#2F6FD6', fontSize: 13, fontWeight: '700' },
  inviteBoxCopyBtn: {
    paddingHorizontal: 14, paddingVertical: 8, borderRadius: 8,
    borderWidth: 1, borderColor: '#4A90E2', backgroundColor: '#fff',
  },
  inviteBoxCopyText: { color: '#4A90E2', fontSize: 13, fontWeight: '700' },
  inviteRedeemed: { fontSize: 12, color: '#2F6FD6', fontWeight: '700', marginTop: 8 },

  invitePreviewCard: {
    marginTop: 4, backgroundColor: '#eff6ff', borderRadius: 10, padding: 10,
    borderWidth: 1, borderColor: '#bfdbfe',
  },
  invitePreviewLine: { fontSize: 13, color: '#1e3a8a', fontWeight: '600', marginTop: 2 },
  invitePreviewTitle: { fontSize: 15, color: '#1e3a8a', fontWeight: '700' },
  invitePreviewMap: { borderRadius: 10, overflow: 'hidden', marginTop: 8 },
  invitePreviewHint: { fontSize: 12, color: '#2F6FD6', marginTop: 6 },

  pendingCard: {
    marginTop: 8, backgroundColor: '#fff', borderRadius: 16, padding: 14,
    borderWidth: 1, borderColor: '#e2e8f0',
  },
  pendingCardHeader: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  pendingCardName: { fontSize: 14, fontWeight: '700', color: '#1e3a8a', flex: 1, marginRight: 8 },
  pendingCardBadge: { fontSize: 12, fontWeight: '700', color: '#2F6FD6' },
  pendingCardEta: { fontSize: 12, color: '#2F6FD6', fontWeight: '600', marginTop: 6, marginBottom: 4 },
  pendingCardActions: {
    flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginTop: 8,
  },
  pendingCardChat: { fontSize: 13, color: '#4A90E2', fontWeight: '700' },

  cancelBtn: { backgroundColor: '#fee2e2', borderRadius: 10, paddingVertical: 13, alignItems: 'center' },
  cancelBtnText: { color: '#b91c1c', fontSize: 15, fontWeight: '700' },
  bottomActionRow: { flexDirection: 'row', gap: 10, marginTop: 12 },
  bottomActionBtn: { flex: 1 },
  markDoneBtn: { backgroundColor: '#e6effc', borderRadius: 12, paddingVertical: 13, alignItems: 'center' },
  markDoneBtnText: { color: '#2F6FD6', fontSize: 15, fontWeight: '700' },
  addBtnLike: {
    marginTop: 16, backgroundColor: '#e6effc', borderRadius: 14, paddingVertical: 14,
    alignItems: 'center',
  },

  centerBackdrop: {
    flex: 1, backgroundColor: 'rgba(0,0,0,0.4)', justifyContent: 'center', paddingHorizontal: 28,
  },
  confirmCard: { backgroundColor: '#fff', borderRadius: 16, padding: 20 },
  confirmTitle: { fontSize: 18, fontWeight: '800', color: '#111' },
  confirmBody: { fontSize: 14, color: '#475569', marginTop: 8, marginBottom: 12 },

  noticeCard: {
    flexDirection: 'row', alignItems: 'center', gap: 8,
    backgroundColor: '#fff7ed', borderRadius: 16, padding: 14, marginBottom: 8,
    borderWidth: 1, borderColor: '#fed7aa',
  },
  noticeText: { fontSize: 13, color: '#1e3a8a', fontWeight: '600' },
  // Distinct blue (not the cancellation notice's amber) — "something
  // changed," not "something ended."
  editNoticeCard: {
    flexDirection: 'row', alignItems: 'center', gap: 8,
    backgroundColor: '#eff6ff', borderRadius: 16, padding: 14, marginBottom: 8,
    borderWidth: 1, borderColor: '#bfdbfe',
  },
  editNoticeText: { fontSize: 13, color: '#1e3a8a', fontWeight: '600' },

  // The day-before "can you drive tomorrow?" ask — amber, like the other
  // needs-your-decision surfaces (pending asks), since it's a question the
  // rest of the carpool is waiting on, not an error or a celebration.
  drivePromptCard: {
    backgroundColor: '#fff', borderRadius: 16, padding: 14, marginBottom: 8,
    borderWidth: 1, borderColor: '#e2e8f0',
  },
  drivePromptText: { fontSize: 14, color: '#0f172a', fontWeight: '700' },
  // Soft green (matches the approval buttons), not a loud solid green.
  drivePromptYes: {
    flex: 1, backgroundColor: '#eaf2fe', borderRadius: 10, paddingVertical: 8, alignItems: 'center',
  },
  drivePromptYesText: { color: '#2F6FD6', fontSize: 13, fontWeight: '700' },
  // Light red for the "No" — a soft negative, not a dead gray.
  drivePromptNo: {
    flex: 1, backgroundColor: '#fef2f2', borderRadius: 10, paddingVertical: 8, alignItems: 'center',
  },
  drivePromptNoText: { color: '#ef4444', fontSize: 13, fontWeight: '700' },
  // "Plan for the week ahead" — boxless Life360-style rows under a plain
  // section heading: soft-circle icon, bold accent action, gray subline.
  weeklyRow: {
    marginTop: 4, paddingVertical: 8,
    flexDirection: 'row', alignItems: 'center', gap: 14,
  },
  weeklyLogo: {
    width: 46, height: 46, borderRadius: 23, backgroundColor: '#eaf2fe',
    alignItems: 'center', justifyContent: 'center',
  },
  weeklyLogoEmoji: { fontSize: 22 },
  weeklyRowText: { color: '#2F6FD6', fontSize: 16, fontWeight: '700' },
  weeklyRowSub: { color: '#64748b', fontSize: 13, marginTop: 1 },
  weeklyRowChevron: { color: '#94a3b8', fontSize: 20, fontWeight: '700', marginTop: -2 },

  centerBackdropDrafts: {
    flex: 1, backgroundColor: 'rgba(15,23,42,0.45)', alignItems: 'center', justifyContent: 'center',
  },
  draftsCard: {
    width: '86%', backgroundColor: '#fff', borderRadius: 16, padding: 18, maxHeight: '70%',
  },
  draftsTitle: { fontSize: 17, fontWeight: '800', color: '#111', marginBottom: 8 },
  draftsEmpty: { fontSize: 13, color: '#94a3b8', paddingVertical: 8 },
  draftRow: {
    flexDirection: 'row', alignItems: 'center', gap: 10, paddingVertical: 10,
    borderBottomWidth: 1, borderBottomColor: '#f1f5f9',
  },
  draftName: { fontSize: 14, fontWeight: '700', color: '#0f172a' },
  draftMeta: { fontSize: 12, color: '#94a3b8', marginTop: 1 },
  draftDelete: { fontSize: 15, color: '#94a3b8', paddingHorizontal: 4 },

  // Main-screen event rows — the same boxless Life360 row as the plan
  // section (icon circle · name + sublines · chevron); selection = accent
  // name + a slightly deeper circle, never a tinted box.
  geRow: {
    flexDirection: 'row', alignItems: 'center', gap: 14,
    paddingVertical: 8, marginBottom: 2,
  },
  geLogo: {
    width: 46, height: 46, borderRadius: 23, backgroundColor: '#eaf2fe',
    alignItems: 'center', justifyContent: 'center',
  },
  geLogoOn: { backgroundColor: '#d3e5fb' },
  geLogoEmoji: { fontSize: 22 },
  geName: { fontSize: 16, fontWeight: '800', color: '#0f172a' },
  geNameOn: { color: '#2F6FD6' },
  geMeta: { fontSize: 13, color: '#64748b', marginTop: 1 },
  pendingBadge: { fontSize: 14 },
  inviteCardGe: {
    backgroundColor: '#fff', borderRadius: 16, padding: 14, marginBottom: 8,
    borderWidth: 1, borderColor: '#e2e8f0',
  },
  inviteCardGeTitle: { fontSize: 15, fontWeight: '800', color: '#0f172a' },
  inviteCardGeSub: { fontSize: 13, color: '#64748b', marginTop: 2 },

  // Deliberately neutral, not green — this is a plain question ("is it done
  // for you too?"), not good news to celebrate; the one green accent is the
  // affirmative button itself, not the whole card.
  doneConfirmCard: {
    backgroundColor: '#fff', borderRadius: 14, padding: 14, marginBottom: 8,
    borderWidth: 1, borderColor: '#e2e8f0',
  },
  doneConfirmText: { fontSize: 13, color: '#334155', fontWeight: '600' },
  doneConfirmNo: {
    flex: 1, paddingVertical: 9, borderRadius: 8, alignItems: 'center',
    backgroundColor: '#f8fafc', borderWidth: 1, borderColor: '#cbd5e1',
  },
  doneConfirmNoText: { color: '#475569', fontSize: 13, fontWeight: '700' },
  doneConfirmYes: { flex: 1, paddingVertical: 9, borderRadius: 8, alignItems: 'center', backgroundColor: '#e6effc' },
  doneConfirmYesText: { color: '#2F6FD6', fontSize: 13, fontWeight: '700' },

  errorBox: {
    marginTop: 12, backgroundColor: '#fef2f2', borderRadius: 10, padding: 12,
    borderWidth: 1, borderColor: '#fecaca',
  },
  errorText: { color: '#b91c1c', fontSize: 13 },
  errorHint: { color: '#1e3a8a', fontSize: 12, marginTop: 6 },
});
