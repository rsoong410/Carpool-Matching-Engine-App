/**
 * Group event creation + join-by-code.
 *
 * Unlike the standalone AddTripForm, nobody picks "I am a driver/rider"
 * here — each person (including the creator) just submits their OWN
 * origin, preferred windows, and whether they COULD drive. An algorithm
 * (phase 4) later proposes who actually drives; this screen only collects
 * the raw participant data.
 *
 * Times/dates are plain text fields here (e.g. "7:30 AM", "7/10/2026") —
 * simpler than AddTripForm's scroll-picker/calendar widgets, which are
 * private to that file. Good enough to prove the join/leave/opt-in data
 * model end-to-end; a shared time-picker component is a reasonable follow-up
 * polish item, not required for this phase.
 */

import AsyncStorage from '@react-native-async-storage/async-storage';
import { useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Alert, Modal, Pressable, ScrollView, StyleSheet, Switch, Text, TextInput, View } from 'react-native';

import { createGroupEvent, CreateGroupEventInput, inviteFriendsToEvent, joinGroupEvent, redeemGroupEvent, respondEventInvite } from './api';
import { AddressField, ParticipantFields, ToggleRow } from './ParticipantFields';
import { DAY_NAMES, SUBHEAD, avatarColor, hhmm } from './theme';
import { EMPTY_TIME, isoToMinutes, minutesToTimeInput, TimeField, TimeInput, timeInputToIso, timeInputToMinutes } from './TimeField';
import { Friend, Group, GroupEvent, Location, ParticipantIn } from './types';

/** Everything a half-finished create form needs to be reopened later —
 * plain JSON so it round-trips through AsyncStorage untouched. */
// Preset icons a creator can pick for an event — school, sports, activities,
// work, etc. Shown in place of the 🏁 flag everywhere the destination appears.
export const EVENT_EMOJIS = [
  '🏫', '⚽', '🏀', '⚾', '🏈', '🏊', '🥋', '🎾', '🏐', '🏒',
  '🎓', '📚', '🎭', '🎨', '🎵', '💼', '🏢', '🏥', '⛪', '🎳',
] as const;

export interface GroupEventDraft {
  savedAt: string;
  title: string;
  emoji: string | null;
  dest: Location | null;
  days: number[];
  twoWay: boolean;
  dateStr: string;
  arriveBy: TimeInput;
  leaveThereAt: TimeInput;
  home: Location | null;
  earliestLeave: TimeInput;
  homeBy: TimeInput;
  earliestNoPref?: boolean;
  homeByNoPref?: boolean;
  canDriveOut: boolean;
  canDriveRet: boolean;
  seats: string;
  partySize: string;
  joinOutbound: boolean;
  joinReturn: boolean;
  retSame: boolean;
  retDest: Location | null;
  // Per-family return pickup time (optional so older saved drafts still load):
  // `retLeaveDefault` !== false means "when the event lets out".
  retLeaveAt?: TimeInput;
  retLeaveDefault?: boolean;
}

/** The short, human name of a place — the first comma-separated component
 * of a geocoded address ("McLean High School", not the whole five-level
 * jurisdiction string) — used anywhere a Location needs a one-line label. */
function shortLabel(loc: Location | null): string {
  const parts = (loc?.label ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  if (parts.length === 0) return '—';
  // A bare house NUMBER on its own ("6904") is meaningless — keep the street
  // with it. A named place ("McLean High School") already stands alone.
  if (/^\d+[a-z]?$/i.test(parts[0]) && parts[1]) return `${parts[0]} ${parts[1]}`;
  return parts[0];
}

export function todayPlus1(): string {
  const d = new Date();
  d.setDate(d.getDate() + 1);
  return `${d.getMonth() + 1}/${d.getDate()}/${d.getFullYear()}`;
}

export function GroupEventForm({
  owner,
  mode,
  groupId = null,
  friends = [],
  groups = [],
  inviteEvent = null,
  prefillHome = null,
  initialDraft = null,
  onDone,
  onClose,
}: {
  owner: string;
  // 'create' a new event, 'join' one by code, accept a friend's 'invite'
  // (the invite row is the authorization), or join a 'broadcast' — an event
  // posted to a group you belong to (membership is the authorization). The
  // last two reuse `inviteEvent` as the target event.
  mode: 'create' | 'join' | 'invite' | 'broadcast';
  groupId?: string | null;
  // For the Share step (create mode): the creator's friends (multi-select
  // direct invites) and groups (post the event to one). Empty lists just
  // leave "share the code later" as the only option.
  friends?: Friend[];
  groups?: Group[];
  inviteEvent?: GroupEvent | null;  // required when mode === 'invite'
  // The account's saved home — prefilled so most people never type it.
  prefillHome?: Location | null;
  // Reopen a saved draft (create mode) exactly where the user left off.
  initialDraft?: GroupEventDraft | null;
  // Called with a draft to save when the user cancels a dirty create form
  // and chooses "Save draft"; null = just close (nothing worth keeping, or
  // they chose Discard).
  onClose: (draft?: GroupEventDraft | null) => void;
  onDone: (ge: GroupEvent) => void;
}) {
  const d0 = initialDraft;
  const [code, setCode] = useState('');
  const [title, setTitle] = useState(d0?.title ?? '');
  const [emoji, setEmoji] = useState<string | null>(d0?.emoji ?? null);
  const [destQuery, setDestQuery] = useState('');
  const [dest, setDest] = useState<Location | null>(d0?.dest ?? null);
  const [days, setDays] = useState<number[]>(d0?.days ?? []);
  const [twoWay, setTwoWay] = useState(d0?.twoWay ?? false);
  const [dateStr, setDateStr] = useState(() => {
    if (inviteEvent) {
      // Times the invitee types must land on the EVENT's date, not tomorrow.
      const iso = inviteEvent.out_arrive_by;
      return `${Number(iso.slice(5, 7))}/${Number(iso.slice(8, 10))}/${iso.slice(0, 4)}`;
    }
    return d0?.dateStr ?? todayPlus1();
  });
  const [arriveBy, setArriveBy] = useState<TimeInput>(d0?.arriveBy ?? EMPTY_TIME);
  const [leaveThereAt, setLeaveThereAt] = useState<TimeInput>(d0?.leaveThereAt ?? { ...EMPTY_TIME, ap: 'PM' });

  const [homeQuery, setHomeQuery] = useState('');
  const [home, setHome] = useState<Location | null>(d0?.home ?? prefillHome);
  const [earliestLeave, setEarliestLeave] = useState<TimeInput>(d0?.earliestLeave ?? EMPTY_TIME);
  const [homeBy, setHomeBy] = useState<TimeInput>(d0?.homeBy ?? { ...EMPTY_TIME, ap: 'PM' });
  // Blank = "no preference" (fully unconstrained for the solver), not an
  // unfinished field — these flags are what actually communicate that
  // intent to buildParticipant, since a blank TimeInput alone would
  // otherwise just look like a field the person forgot to fill in.
  const [earliestNoPref, setEarliestNoPref] = useState(d0?.earliestNoPref ?? false);
  const [homeByNoPref, setHomeByNoPref] = useState(d0?.homeByNoPref ?? false);
  const [canDriveOut, setCanDriveOut] = useState(d0?.canDriveOut ?? false);
  const [canDriveRet, setCanDriveRet] = useState(d0?.canDriveRet ?? false);
  const [seats, setSeats] = useState(d0?.seats ?? '1');
  const [partySize, setPartySize] = useState(d0?.partySize ?? '1');
  const [joinOutbound, setJoinOutbound] = useState(d0?.joinOutbound ?? true);
  const [joinReturn, setJoinReturn] = useState(d0?.joinReturn ?? false);
  const [retSame, setRetSame] = useState(d0?.retSame ?? true);
  const [retDestQuery, setRetDestQuery] = useState('');
  const [retDest, setRetDest] = useState<Location | null>(d0?.retDest ?? null);
  // MY family's return pickup time — default "when the event lets out";
  // setting a custom one lets the solver put us in a later/earlier car.
  const [retLeaveAt, setRetLeaveAt] = useState<TimeInput>(d0?.retLeaveAt ?? { ...EMPTY_TIME, ap: 'PM' });
  const [retLeaveDefault, setRetLeaveDefault] = useState(d0?.retLeaveDefault ?? true);

  // Most families never need to touch "earliest I can leave" / "be home
  // by" — they default to an offset from the event's own arrive-by/leaves-
  // at time and only stop auto-updating once the person edits them by hand.
  const [earliestLeaveTouched, setEarliestLeaveTouched] = useState(!!d0?.earliestLeave.text);
  const [homeByTouched, setHomeByTouched] = useState(!!d0?.homeBy.text);
  const arriveByMinutes = mode === 'create'
    ? timeInputToMinutes(arriveBy)
    : inviteEvent ? isoToMinutes(inviteEvent.out_arrive_by) : null;
  const retLeaveMinutes = mode === 'create'
    ? (twoWay ? timeInputToMinutes(leaveThereAt) : null)
    : inviteEvent?.ret_leave_at ? isoToMinutes(inviteEvent.ret_leave_at) : null;
  useEffect(() => {
    if (!earliestLeaveTouched && !earliestNoPref && arriveByMinutes != null) {
      setEarliestLeave(minutesToTimeInput(arriveByMinutes - 45));
    }
  }, [arriveByMinutes, earliestLeaveTouched, earliestNoPref]);
  useEffect(() => {
    if (!homeByTouched && !homeByNoPref && retLeaveMinutes != null) {
      setHomeBy(minutesToTimeInput(retLeaveMinutes + 90));
    }
  }, [retLeaveMinutes, homeByTouched, homeByNoPref]);
  function onEarliestLeaveChange(t: TimeInput) {
    setEarliestLeaveTouched(true);
    setEarliestLeave(t);
  }
  function onHomeByChange(t: TimeInput) {
    setHomeByTouched(true);
    setHomeBy(t);
  }

  // Field-level validation: which field blocked the last submit (red border)
  // and where each field sits, so the screen can jump straight to it.
  const [errorField, setErrorField] = useState<string | null>(null);
  // Mirrors errorField but readable synchronously within the same function
  // call that set it (state updates aren't visible until the next render),
  // so advanceToShare can tell whether to bounce back to the event page.
  const lastInvalidField = useRef<string | null>(null);
  const fieldY = useRef<Record<string, number>>({});
  const scrollRef = useRef<ScrollView>(null);
  const onFieldLayout = (key: string) => (e: { nativeEvent: { layout: { y: number } } }) => {
    fieldY.current[key] = e.nativeEvent.layout.y;
  };
  function flagField(key: string, message: string) {
    lastInvalidField.current = key;
    setErrorField(key);
    setError(message);
    const y = fieldY.current[key];
    if (y != null) scrollRef.current?.scrollTo({ y: Math.max(0, y - 12), animated: true });
  }

  // Destination recents: places this account picked before, one tap to
  // re-pick. Loaded once; written through on every successful create.
  const [destRecents, setDestRecents] = useState<Location[]>([]);
  useEffect(() => {
    AsyncStorage.getItem(`recents:dest:${owner}`)
      .then((raw) => { if (raw) setDestRecents(JSON.parse(raw)); })
      .catch(() => { /* fine — no recents */ });
  }, [owner]);
  async function rememberDestination(loc: Location) {
    const next = [loc, ...destRecents.filter((r) => r.label !== loc.label)].slice(0, 8);
    setDestRecents(next);
    try { await AsyncStorage.setItem(`recents:dest:${owner}`, JSON.stringify(next)); } catch { /* fine */ }
  }

  function currentDraft(): GroupEventDraft {
    return {
      savedAt: new Date().toISOString(),
      title, emoji, dest, days, twoWay, dateStr, arriveBy, leaveThereAt,
      home, earliestLeave, homeBy, earliestNoPref, homeByNoPref, canDriveOut, canDriveRet, seats, partySize,
      joinOutbound, joinReturn, retSame, retDest, retLeaveAt, retLeaveDefault,
    };
  }

  const isDirty = mode === 'create' && (
    title.trim() !== '' || dest !== null || arriveBy.text !== '' || days.length > 0
    || twoWay || earliestLeave.text !== ''
  );

  function requestClose() {
    if (!isDirty) { onClose(null); return; }
    Alert.alert(
      'Save as draft?',
      'Keep what you\'ve entered so far to finish later?',
      [
        { text: 'Keep editing', style: 'cancel' },
        { text: 'Discard', style: 'destructive', onPress: () => onClose(null) },
        { text: 'Save draft', onPress: () => onClose(currentDraft()) },
      ],
    );
  }

  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Create mode is a 4-page flow: event -> participation -> share -> review.
  // Join/invite/broadcast modes stay a single page ('form') — there's
  // nothing to share when you're the joiner, and no separate event/
  // participation split since the event already exists.
  const [page, setPage] = useState<'form' | 'participation' | 'share' | 'review'>('form');
  const [inviteeOwners, setInviteeOwners] = useState<string[]>([]);
  const [shareGroupId, setShareGroupId] = useState<string | null>(groupId);
  // Which group card is expanded to show its members (peek before posting).
  const [expandedGroupId, setExpandedGroupId] = useState<string | null>(null);

  function toggleInvitee(owner_: string) {
    setInviteeOwners((cur) => (cur.includes(owner_) ? cur.filter((o) => o !== owner_) : [...cur, owner_]));
  }

  function toggleDay(d: number) {
    setDays((cur) => (cur.includes(d) ? cur.filter((x) => x !== d) : [...cur, d]));
  }

  function buildParticipant(): ParticipantIn | null {
    if (!home) { flagField('home', 'Set your home address'); return null; }
    const joiningReturn = mode === 'create' ? (twoWay && joinReturn)
      : (mode === 'invite' || mode === 'broadcast') ? (!!inviteEvent?.two_way && joinReturn)
      : joinReturn;
    const anyDriving = (joinOutbound && canDriveOut) || (joiningReturn && canDriveRet);
    const p: ParticipantIn = {
      origin: home,
      can_drive_out: joinOutbound && canDriveOut,
      can_drive_ret: joiningReturn && canDriveRet,
      seats: anyDriving ? Math.max(1, parseInt(seats, 10) || 1) : 1,
      party_size: Math.max(1, parseInt(partySize, 10) || 1),
      join_outbound: joinOutbound,
      join_return: joiningReturn,
    };
    if (p.join_outbound && !earliestNoPref) {
      const leave = timeInputToIso(dateStr, earliestLeave);
      if (!leave) { flagField('earliestLeave', 'Enter the earliest time you can leave, or choose "No preference"'); return null; }
      p.out_earliest_leave = leave;
    }
    if (p.join_return) {
      if (!retLeaveDefault) {
        const lv = timeInputToIso(dateStr, retLeaveAt);
        if (!lv) { flagField('retLeaveAt', 'Enter your pickup time, or use the event time'); return null; }
        p.ret_leave_at = lv;
      }
      if (!homeByNoPref) {
        const by = timeInputToIso(dateStr, homeBy);
        if (!by) { flagField('homeBy', 'Enter the time you need to be home by, or choose "No preference"'); return null; }
        p.ret_home_by = by;
      }
      if (!retSame) {
        if (!retDest) { flagField('retDest', 'Pick your drop-off address for the way back'); return null; }
        p.ret_destination = retDest;
      }
    }
    return p;
  }

  /** The event-level (not per-family) fields: home, destination, date,
   * repeats, arrive-by, and — when two-way — the departure time. Validated
   * on its own so the "event" page can advance to "participation" without
   * re-checking per-family fields that live on the next page. */
  function buildEventFields(): { dest: Location; arrive: string; leaveAt: string | null } | null {
    setError(null);
    setErrorField(null);
    if (!home) { flagField('home', 'Set your home address'); return null; }
    if (!dest) { flagField('dest', 'Search and choose a destination'); return null; }
    const arrive = timeInputToIso(dateStr, arriveBy);
    if (!arrive) { flagField('arriveBy', 'Enter the arrival time'); return null; }
    if (!twoWay) return { dest, arrive, leaveAt: null };
    const leaveAt = timeInputToIso(dateStr, leaveThereAt);
    if (!leaveAt) { flagField('leaveAt', 'Enter the departure time'); return null; }
    return { dest, arrive, leaveAt };
  }

  function advanceToParticipation() {
    if (buildEventFields() === null) return;
    setPage('participation');
  }

  /** Everything the create call needs, validated — or null (with the error
   * already set) if a field isn't usable yet. Shared by the participation->
   * share advance (validate early, before the user leaves the page with the
   * fields on it) and the final submit. */
  function buildCreateBody(): CreateGroupEventInput | null {
    const ev = buildEventFields();
    if (!ev) return null;
    const participant = buildParticipant();
    if (!participant) return null;
    const body: CreateGroupEventInput = {
      owner, group_id: shareGroupId, title: title.trim() || null, emoji, destination: ev.dest, days,
      two_way: twoWay, out_arrive_by: ev.arrive, participant,
    };
    if (ev.leaveAt) body.ret_leave_at = ev.leaveAt;
    return body;
  }

  const EVENT_FIELDS = new Set(['home', 'dest', 'arriveBy', 'leaveAt']);
  function advanceToShare() {
    if (buildCreateBody() === null) {
      // A stale event-level field (rare — e.g. cleared after going back)
      // needs the event page, not this one, to fix it.
      if (lastInvalidField.current && EVENT_FIELDS.has(lastInvalidField.current)) setPage('form');
      return;
    }
    setPage('share');
  }

  async function submitCreate() {
    const body = buildCreateBody();
    if (body === null) {
      setPage(lastInvalidField.current && EVENT_FIELDS.has(lastInvalidField.current) ? 'form' : 'participation');
      return;
    }
    setSubmitting(true);
    try {
      const ge = await createGroupEvent(body);
      if (body.destination) rememberDestination(body.destination);
      if (inviteeOwners.length > 0) {
        // Best-effort: the event exists either way; a failed invite batch
        // shouldn't look like a failed create.
        try { await inviteFriendsToEvent(owner, ge.id, inviteeOwners); } catch { /* shown as no invite */ }
      }
      onDone(ge);
    } catch (e) {
      // A server rejection must be SEEN: back to the participation page
      // (local checks already passed, so a 422 here is almost always about
      // the per-family fields), banner on top, scrolled into view.
      setError(e instanceof Error ? e.message : String(e));
      setPage('participation');
      scrollRef.current?.scrollTo({ y: 0, animated: true });
    } finally {
      setSubmitting(false);
    }
  }

  async function submitJoin() {
    setError(null);
    if (!code.trim()) { setError('Enter the invite code'); return; }
    const participant = buildParticipant();
    if (!participant) return;
    setSubmitting(true);
    try {
      onDone(await redeemGroupEvent(owner, code.trim(), participant));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSubmitting(false);
    }
  }

  async function submitInvite() {
    setError(null);
    if (!inviteEvent) return;
    const participant = buildParticipant();
    if (!participant) return;
    setSubmitting(true);
    try {
      if (mode === 'broadcast') {
        onDone(await joinGroupEvent(owner, inviteEvent.id, participant));
      } else {
        const ge = await respondEventInvite(owner, inviteEvent.id, 'accept', participant);
        if (ge) onDone(ge);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Modal visible animationType="slide" onRequestClose={requestClose}>
      <View style={styles.screen}>
        <View style={styles.handleRow}>
          <Text style={styles.title}>
            {mode === 'join' ? 'Join with a code'
              : mode === 'invite' || mode === 'broadcast' ? 'Join this event'
              : page === 'form' ? 'New event'
              : page === 'participation' ? 'Your participation'
              : page === 'share' ? 'Share it'
              : 'Review'}
          </Text>
          <Pressable onPress={requestClose} hitSlop={10}><Text style={styles.close}>Cancel</Text></Pressable>
        </View>
        <ScrollView ref={scrollRef} contentContainerStyle={{ paddingBottom: 32 }}>
          {error && (page === 'form' || page === 'participation') && (
            <View style={styles.errorBanner}>
              <Text style={styles.errorBannerText}>{error}</Text>
            </View>
          )}
          {mode === 'create' && page === 'share' && (
            <>
              <Text style={styles.shareIntro}>
                Who should see this event? Pick friends to invite directly, post it to one
                of your groups, or just share the invite code afterward.
              </Text>
              {groups.length > 0 && (
                <>
                  <Text style={styles.sectionLabel}>Post to a group</Text>
                  <Text style={styles.shareHint}>
                    Everyone in the group sees the event and can join. Tap a card to select
                    it; tap "members" to peek at who's inside.
                  </Text>
                  {groups.map((g) => {
                    const selected = shareGroupId === g.id;
                    const expanded = expandedGroupId === g.id;
                    return (
                      <Pressable
                        key={g.id}
                        style={[styles.groupPickCard, selected && styles.groupPickCardOn]}
                        onPress={() => setShareGroupId(selected ? null : g.id)}
                      >
                        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}>
                          <View style={[styles.pickAvatar, { backgroundColor: avatarColor(g.name) }]}>
                            <Text style={styles.pickAvatarText}>{(g.name[0] ?? '?').toUpperCase()}</Text>
                          </View>
                          <View style={{ flex: 1 }}>
                            <Text style={styles.groupPickName} numberOfLines={1}>{g.name}</Text>
                            <Pressable onPress={() => setExpandedGroupId(expanded ? null : g.id)} hitSlop={6}>
                              <Text style={styles.groupPickMembersLink}>
                                {g.members.length} member{g.members.length === 1 ? '' : 's'} {expanded ? '▴' : '▾'}
                              </Text>
                            </Pressable>
                          </View>
                          {selected && <Text style={styles.groupPickCheck}>✓</Text>}
                        </View>
                        {expanded && (
                          <Text style={styles.groupPickMemberList}>
                            {g.members.map((m) => m.username ?? 'Someone').join(', ')}
                          </Text>
                        )}
                      </Pressable>
                    );
                  })}
                </>
              )}
              {friends.length > 0 && (
                <>
                  <Text style={styles.sectionLabel}>Invite friends directly</Text>
                  <View style={styles.chipWrap}>
                    {friends.map((f) => {
                      const on = inviteeOwners.includes(f.owner);
                      const name = f.username ?? 'Someone';
                      return (
                        <Pressable
                          key={f.owner}
                          style={[styles.friendChip, on && styles.friendChipOn]}
                          onPress={() => toggleInvitee(f.owner)}
                        >
                          <Text style={[styles.friendChipText, on && styles.friendChipTextOn]}>
                            {on ? '✓ ' : ''}{name}
                          </Text>
                        </Pressable>
                      );
                    })}
                  </View>
                </>
              )}
              {friends.length === 0 && groups.length === 0 && (
                <Text style={styles.shareIntro}>
                  No friends or groups yet — the event still gets an invite code you can
                  share any way you like.
                </Text>
              )}
              <View style={{ flexDirection: 'row', gap: 10, marginTop: 20 }}>
                <Pressable onPress={() => setPage('form')} style={[styles.backBtn, { flex: 1 }]}>
                  <Text style={styles.backBtnText}>‹ Back</Text>
                </Pressable>
                <Pressable onPress={() => setPage('review')} style={[styles.submitBtn, { flex: 2, marginTop: 0 }]}>
                  <Text style={styles.submitBtnText}>Review ›</Text>
                </Pressable>
              </View>
            </>
          )}
          {mode === 'create' && page === 'review' && (
            <>
              <View style={styles.reviewCard}>
                <Text style={styles.reviewTitle}>{title.trim() || shortLabel(dest)}</Text>
                <Text style={styles.reviewLine}>
                  <Text style={styles.reviewLineLabel}>🏠 Home  </Text>{shortLabel(home)}
                </Text>
                <Text style={styles.reviewLine}>
                  <Text style={styles.reviewLineLabel}>{emoji ?? '🏁'} Going to  </Text>{shortLabel(dest)}
                </Text>
                <Text style={styles.reviewLine}>
                  <Text style={styles.reviewLineLabel}>📅 When  </Text>
                  {dateStr}{days.length > 0 ? ` · repeats ${days.map((d) => DAY_NAMES[d]).join(', ')}` : ' · one-time'}
                </Text>
                <Text style={styles.reviewLine}>
                  <Text style={styles.reviewLineLabel}>Arrival  </Text>
                  {arriveBy.text ? `${arriveBy.text} ${arriveBy.ap}` : '—'}
                </Text>
                {twoWay && (
                  <Text style={styles.reviewLine}>
                    <Text style={styles.reviewLineLabel}>Departure from Event  </Text>
                    {leaveThereAt.text ? `${leaveThereAt.text} ${leaveThereAt.ap}` : '—'}
                  </Text>
                )}
                <Text style={styles.reviewLine}>
                  <Text style={styles.reviewLineLabel}>Your family  </Text>
                  {canDriveOut || canDriveRet
                    ? `can drive ${canDriveOut && canDriveRet ? 'both ways' : canDriveOut ? 'there' : 'back'} (${seats} seats)`
                    : "can't drive"}
                </Text>
                {twoWay && joinReturn && !retSame && retDest && (
                  <Text style={styles.reviewLine}>
                    <Text style={styles.reviewLineLabel}>↩ Dropped at  </Text>{shortLabel(retDest)}
                  </Text>
                )}
                <Text style={styles.reviewLine}>
                  <Text style={styles.reviewLineLabel}>👪 Sharing  </Text>
                  {shareGroupId
                    ? `Posted to ${groups.find((g) => g.id === shareGroupId)?.name ?? 'a group'}`
                    : 'Not posted to a group'}
                  {inviteeOwners.length > 0 ? ` · ✉ ${inviteeOwners.length} friend${inviteeOwners.length === 1 ? '' : 's'} invited` : ''}
                </Text>
              </View>
              {error && <Text style={styles.error}>{error}</Text>}
              <View style={{ flexDirection: 'row', gap: 10, marginTop: 20 }}>
                <Pressable onPress={() => setPage('share')} style={[styles.backBtn, { flex: 1 }]}>
                  <Text style={styles.backBtnText}>‹ Back</Text>
                </Pressable>
                <Pressable
                  onPress={submitCreate}
                  disabled={submitting}
                  style={[styles.submitBtn, { flex: 2, marginTop: 0 }, submitting && { opacity: 0.6 }]}
                >
                  {submitting ? <ActivityIndicator color="#fff" /> : (
                    <Text style={styles.submitBtnText}>Create event</Text>
                  )}
                </Pressable>
              </View>
            </>
          )}
          {mode === 'create' && page === 'form' && (
            <>
              <Text style={styles.label}>Title (optional)</Text>
              <TextInput style={styles.input} placeholder="e.g. Soccer practice carpool" value={title} onChangeText={setTitle} />
              <Text style={[styles.label, { marginTop: 12 }]}>Icon (optional)</Text>
              <Text style={styles.emojiHint}>Shows on the map and itinerary in place of 🏁</Text>
              <View style={styles.emojiRow}>
                {EVENT_EMOJIS.map((e) => (
                  <Pressable
                    key={e}
                    onPress={() => setEmoji((cur) => (cur === e ? null : e))}
                    style={[styles.emojiChip, emoji === e && styles.emojiChipOn]}
                  >
                    <Text style={styles.emojiChipText}>{e}</Text>
                  </Pressable>
                ))}
              </View>
              <View onLayout={onFieldLayout('home')}>
                <AddressField
                  label="🏠 Your home" query={homeQuery} onQuery={setHomeQuery}
                  picked={home} onPick={setHome} invalid={errorField === 'home'}
                />
              </View>
              <View onLayout={onFieldLayout('dest')}>
                <AddressField
                  label="🏁 Destination" query={destQuery} onQuery={setDestQuery}
                  picked={dest} onPick={setDest}
                  recents={destRecents} invalid={errorField === 'dest'}
                />
              </View>
              <Text style={[styles.label, { marginTop: 12 }]}>Date</Text>
              <TextInput style={styles.input} placeholder="M/D/YYYY" value={dateStr} onChangeText={setDateStr} />
              <Text style={[styles.label, { marginTop: 4 }]}>Repeats (optional)</Text>
              <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6, marginTop: 4 }}>
                {DAY_NAMES.map((n, i) => (
                  <Pressable key={i} onPress={() => toggleDay(i)} style={[styles.dayChip, days.includes(i) && styles.dayChipOn]}>
                    <Text style={[styles.dayChipText, days.includes(i) && styles.dayChipTextOn]}>{n}</Text>
                  </Pressable>
                ))}
              </View>
              <View style={{ marginTop: 12 }} onLayout={onFieldLayout('arriveBy')}>
                <TimeField
                  label="Arrival (latest)" value={arriveBy} onChange={setArriveBy}
                  invalid={errorField === 'arriveBy'}
                />
              </View>
              <View style={{ marginTop: 14 }}>
                <ToggleRow
                  label="Two-way"
                  sub="Also need a ride home from this event"
                  value={twoWay}
                  onChange={setTwoWay}
                />
              </View>
              {twoWay && (
                <View style={{ marginTop: 8 }} onLayout={onFieldLayout('leaveAt')}>
                  <TimeField
                    label="Departure from Event (earliest)" value={leaveThereAt} onChange={setLeaveThereAt}
                    invalid={errorField === 'leaveAt'}
                  />
                </View>
              )}
              <Pressable
                onPress={advanceToParticipation}
                style={styles.submitBtn}
              >
                <Text style={styles.submitBtnText}>Continue ›</Text>
              </Pressable>
            </>
          )}
          {mode === 'create' && page === 'participation' && (
            <>
              <Text style={styles.shareIntro}>
                I will be… tell us about your own family for this event — nobody
                else's answers show up here.
              </Text>
              <View style={{ marginTop: 4 }} onLayout={onFieldLayout('participation')}>
                <ParticipantFields
                  earliestLeave={earliestLeave} setEarliestLeave={onEarliestLeaveChange}
                  earliestNoPref={earliestNoPref} setEarliestNoPref={setEarliestNoPref}
                  homeBy={homeBy} setHomeBy={onHomeByChange}
                  homeByNoPref={homeByNoPref} setHomeByNoPref={setHomeByNoPref}
                  canDriveOut={canDriveOut} setCanDriveOut={setCanDriveOut}
                  canDriveRet={canDriveRet} setCanDriveRet={setCanDriveRet}
                  seats={seats} setSeats={setSeats}
                  partySize={partySize} setPartySize={setPartySize}
                  joinOutbound={joinOutbound} setJoinOutbound={setJoinOutbound}
                  joinReturn={joinReturn} setJoinReturn={setJoinReturn}
                  retSame={retSame} setRetSame={setRetSame}
                  retDestQuery={retDestQuery} onRetDestQuery={setRetDestQuery}
                  retDest={retDest} onRetDest={setRetDest}
                  retLeaveAt={retLeaveAt} setRetLeaveAt={setRetLeaveAt}
                  retLeaveDefault={retLeaveDefault} setRetLeaveDefault={setRetLeaveDefault}
                  defaultRetLabel={leaveThereAt.text ? `${leaveThereAt.text} ${leaveThereAt.ap}` : null}
                  showReturn={twoWay}
                  invalidField={errorField}
                />
              </View>
              <View style={{ flexDirection: 'row', gap: 10, marginTop: 20 }}>
                <Pressable onPress={() => setPage('form')} style={[styles.backBtn, { flex: 1 }]}>
                  <Text style={styles.backBtnText}>‹ Back</Text>
                </Pressable>
                <Pressable onPress={advanceToShare} style={[styles.submitBtn, { flex: 2, marginTop: 0 }]}>
                  <Text style={styles.submitBtnText}>Continue ›</Text>
                </Pressable>
              </View>
            </>
          )}
          {mode !== 'create' && (
            <>
              {(mode === 'invite' || mode === 'broadcast') && inviteEvent && (
                <View style={styles.reviewCard}>
                  <Text style={styles.reviewTitle}>
                    {inviteEvent.title || shortLabel(inviteEvent.destination)}
                  </Text>
                  <Text style={styles.reviewLine}>
                    <Text style={styles.reviewLineLabel}>{inviteEvent.emoji ?? '🏁'} Going to  </Text>{shortLabel(inviteEvent.destination)}
                  </Text>
                  <Text style={styles.reviewLine}>
                    {inviteEvent.days.length > 0
                      ? `Repeats ${inviteEvent.days.map((d) => DAY_NAMES[d]).join(', ')}`
                      : `On ${dateStr}`}
                    {inviteEvent.two_way ? ' · two-way' : ''}
                  </Text>
                  <Text style={styles.reviewLine}>
                    {inviteEvent.participants.filter((p) => p.status === 'joined').length} famil
                    {inviteEvent.participants.filter((p) => p.status === 'joined').length === 1 ? 'y' : 'ies'} joined
                  </Text>
                </View>
              )}
              {mode === 'join' && (
                <View style={{ marginTop: 4 }}>
                  <Text style={styles.label}>Invite code</Text>
                  <TextInput
                    style={[styles.input, { textTransform: 'uppercase' }]}
                    placeholder="e.g. AB23CD" value={code} onChangeText={setCode}
                    autoCapitalize="characters" autoCorrect={false} maxLength={6}
                  />
                </View>
              )}
              <Text style={styles.sectionLabel}>Your participation</Text>
              <View style={{ marginTop: 8 }} onLayout={onFieldLayout('home')}>
                <AddressField
                  label="🏠 Your home" query={homeQuery} onQuery={setHomeQuery}
                  picked={home} onPick={setHome} invalid={errorField === 'home'}
                />
              </View>
              <View style={{ marginTop: 12 }} onLayout={onFieldLayout('participation')}>
                <ParticipantFields
                  earliestLeave={earliestLeave} setEarliestLeave={onEarliestLeaveChange}
                  earliestNoPref={earliestNoPref} setEarliestNoPref={setEarliestNoPref}
                  homeBy={homeBy} setHomeBy={onHomeByChange}
                  homeByNoPref={homeByNoPref} setHomeByNoPref={setHomeByNoPref}
                  canDriveOut={canDriveOut} setCanDriveOut={setCanDriveOut}
                  canDriveRet={canDriveRet} setCanDriveRet={setCanDriveRet}
                  seats={seats} setSeats={setSeats}
                  partySize={partySize} setPartySize={setPartySize}
                  joinOutbound={joinOutbound} setJoinOutbound={setJoinOutbound}
                  joinReturn={joinReturn} setJoinReturn={setJoinReturn}
                  retSame={retSame} setRetSame={setRetSame}
                  retDestQuery={retDestQuery} onRetDestQuery={setRetDestQuery}
                  retDest={retDest} onRetDest={setRetDest}
                  retLeaveAt={retLeaveAt} setRetLeaveAt={setRetLeaveAt}
                  retLeaveDefault={retLeaveDefault} setRetLeaveDefault={setRetLeaveDefault}
                  defaultRetLabel={inviteEvent?.ret_leave_at ? hhmm(inviteEvent.ret_leave_at) : null}
                  showReturn={mode === 'invite' || mode === 'broadcast' ? !!inviteEvent?.two_way : true}
                  invalidField={errorField}
                />
              </View>
              {error && <Text style={styles.error}>{error}</Text>}
              <Pressable
                onPress={mode === 'invite' || mode === 'broadcast' ? submitInvite : submitJoin}
                disabled={submitting}
                style={[styles.submitBtn, submitting && { opacity: 0.6 }]}
              >
                {submitting ? <ActivityIndicator color="#fff" /> : (
                  <Text style={styles.submitBtnText}>Join event</Text>
                )}
              </Pressable>
            </>
          )}
        </ScrollView>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: '#fff', paddingHorizontal: 16, paddingTop: 56 },
  handleRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 },
  title: { fontSize: 18, fontWeight: '800', color: '#111' },
  close: { fontSize: 15, color: '#4A90E2', fontWeight: '600' },
  label: { fontSize: 13, color: '#64748b', fontWeight: '600', marginBottom: 4 },
  sectionLabel: {
    ...SUBHEAD,
    marginTop: 20, marginBottom: 4,
  },
  input: {
    borderWidth: 1, borderColor: '#e2e8f0', borderRadius: 10,
    paddingHorizontal: 12, paddingVertical: 10, fontSize: 15,
  },
  suggestion: { paddingVertical: 8, borderBottomWidth: 1, borderBottomColor: '#f1f5f9' },
  pickedBox: {
    flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center',
    borderWidth: 1, borderColor: '#bcd6fb', backgroundColor: '#eff6ff', borderRadius: 10, padding: 10,
  },
  pickedText: { flex: 1, fontSize: 14, color: '#1e3a8a' },
  pickedChange: { fontSize: 13, color: '#4A90E2', fontWeight: '700' },
  toggleRow: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between',
    paddingVertical: 8,
  },
  toggleLabel: { fontSize: 15, fontWeight: '700', color: '#0f172a' },
  toggleSub: { fontSize: 12, color: '#94a3b8', marginTop: 2 },
  timeHint: { fontSize: 12, color: '#94a3b8', marginTop: 4 },
  noPrefLink: { fontSize: 12, color: '#4A90E2', fontWeight: '700' },
  noPrefValue: { fontSize: 14, color: '#94a3b8', fontStyle: 'italic', marginTop: 2 },
  dayChip: { paddingHorizontal: 10, paddingVertical: 6, borderRadius: 8, borderWidth: 1, borderColor: '#e2e8f0' },
  dayChipOn: { backgroundColor: '#0f172a', borderColor: '#0f172a' },
  dayChipText: { fontSize: 13, color: '#0f172a' },
  dayChipTextOn: { color: '#fff' },
  error: { color: '#dc2626', fontSize: 13, marginTop: 12 },
  submitBtn: { backgroundColor: '#e6effc', borderRadius: 16, paddingVertical: 15, alignItems: 'center', marginTop: 24 },
  submitBtnText: { color: '#2F6FD6', fontSize: 16, fontWeight: '700' },
  backBtn: {
    borderWidth: 1, borderColor: '#cbd5e1', borderRadius: 12,
    paddingVertical: 14, alignItems: 'center', backgroundColor: '#fff',
  },
  backBtnText: { color: '#334155', fontSize: 15, fontWeight: '700' },
  shareIntro: { fontSize: 14, color: '#475569', marginTop: 6, lineHeight: 20 },
  // Clean white summary card (was a monochrome indigo-on-indigo block) — a
  // bold dark title, a blue accent for the place, quiet gray meta lines.
  reviewCard: {
    backgroundColor: '#fff', borderRadius: 16, padding: 18,
    borderWidth: 1, borderColor: '#e2e8f0', marginTop: 6,
  },
  reviewTitle: { fontSize: 19, fontWeight: '800', color: '#0f172a', marginBottom: 8 },
  legCard: {
    backgroundColor: '#f8fafc', borderRadius: 12, padding: 12,
    borderWidth: 1, borderColor: '#e2e8f0',
  },
  inputInvalid: { borderColor: '#dc2626', borderWidth: 1.5 },
  errorBanner: {
    backgroundColor: '#fef2f2', borderColor: '#fecaca', borderWidth: 1,
    borderRadius: 12, padding: 12, marginBottom: 10,
  },
  errorBannerText: { color: '#b91c1c', fontSize: 14, fontWeight: '700' },
  shareHint: { fontSize: 13, color: '#64748b', marginTop: 4, lineHeight: 19 },
  groupPickCard: {
    backgroundColor: '#fff', borderRadius: 16, padding: 14, marginTop: 10,
    borderWidth: 1.5, borderColor: '#e2e8f0',
  },
  groupPickCardOn: { borderColor: '#4A90E2', backgroundColor: '#eff6ff' },
  groupPickName: { fontSize: 16, fontWeight: '800', color: '#0f172a' },
  groupPickMembersLink: { fontSize: 13, color: '#4A90E2', fontWeight: '600', marginTop: 2 },
  groupPickMemberList: { fontSize: 13, color: '#475569', marginTop: 8, lineHeight: 19 },
  groupPickCheck: { fontSize: 18, color: '#4A90E2', fontWeight: '800' },
  pickAvatar: { width: 40, height: 40, borderRadius: 20, alignItems: 'center', justifyContent: 'center' },
  pickAvatarText: { color: '#fff', fontSize: 16, fontWeight: '800' },
  chipWrap: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginTop: 8 },
  friendChip: {
    borderWidth: 1.5, borderColor: '#e2e8f0', borderRadius: 18,
    paddingHorizontal: 14, paddingVertical: 8, backgroundColor: '#fff',
  },
  friendChipOn: { borderColor: '#4A90E2', backgroundColor: '#eff6ff' },
  friendChipText: { fontSize: 14, color: '#334155', fontWeight: '600' },
  friendChipTextOn: { color: '#2F6FD6', fontWeight: '700' },
  emojiHint: { fontSize: 12, color: '#94a3b8', marginTop: 2, marginBottom: 6 },
  emojiRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  emojiChip: {
    width: 46, height: 46, borderRadius: 12, alignItems: 'center', justifyContent: 'center',
    borderWidth: 1, borderColor: '#e2e8f0', backgroundColor: '#f8fafc',
  },
  emojiChipOn: { borderColor: '#4A90E2', borderWidth: 2, backgroundColor: '#eff6ff' },
  emojiChipText: { fontSize: 24 },
  reviewLine: { fontSize: 14.5, color: '#64748b', marginTop: 8, lineHeight: 21, fontWeight: '600' },
  reviewLineLabel: { fontWeight: '800', color: '#0f172a' },
});
