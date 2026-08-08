/**
 * Group event detail — the shared plan (place, days, times) plus every
 * family's own participation, an occurrence CALENDAR (tap a date to skip it
 * or answer "can you drive that day?"), and the current driver assignment
 * (maintained automatically by the server — nobody runs the algorithm by
 * hand; you can volunteer to drive a leg instead).
 */

import * as Clipboard from 'expo-clipboard';
import { useEffect, useRef, useState } from 'react';
import {
  Alert, Image, KeyboardAvoidingView, Modal, Platform, Pressable, ScrollView, Share, StyleSheet, Text, TextInput, View,
} from 'react-native';

import {
  cancelDriveRequest,
  clearAvailability,
  deleteGroupEvent,
  getGroupEvent,
  getGroupEventAssignments,
  joinPreview,
  pinCar,
  requestJoin,
  requestToDrive,
  respondAssignment,
  respondDriveRequest,
  unpinCar,
  wouldDrivePreview,
  respondJoinRequest,
  setAvailability,
  skipOccurrence,
  unskipOccurrence,
  volunteerToDrive,
} from './api';
import { CarpoolMap } from './CarpoolMap';
import { ConfirmConfig, ConfirmSheet } from './ConfirmSheet';
import { Segmented, StepRow } from './controls';
import { EventEditModal } from './EventEditModal';
import { Gradient } from './Gradient';
import { MonthGrid } from './MonthGrid';
import { ToggleRow } from './ParticipantFields';
import { ProposedAssignmentSection } from './ProposedAssignmentView';
import { ApprovalCard, DriveApprovalCard, MyRequestCard } from './RequestCards';
import { EMPTY_TIME, isoToTimeInput, TimeField, TimeInput, timeInputToIso } from './TimeField';
import { Timeline } from './Timeline';
import { DAY_NAMES, GRAD, MONTH_NAMES, SUBHEAD_SM, avatarColor, hhmm, recurrenceLabel } from './theme';
import { Carpool, DriveRequest, GroupEvent, JoinRequest, Participant, ParticipantIn, ProposedLeg, Role } from './types';

/** The short, human name of where this event happens — the title if the
 * creator gave one, else just the first component of the geocoded address
 * ("McLean High School", not five comma-separated jurisdiction levels). */
export function eventPlaceName(e: GroupEvent): string {
  if (e.title?.trim()) return e.title.trim();
  const label = e.destination.label ?? '';
  return label.split(',')[0].trim() || 'Group event';
}

/** The event's chosen emoji, or the default 🏁 destination flag. Shown in place
 * of the flag on the map, the itinerary, and every place-name header. */
export function eventEmoji(e: { emoji?: string | null }): string {
  return e.emoji?.trim() || '🏁';
}

/** A participant's face: real photo → chosen emoji → colored initial. */
function PersonAvatar({ p, isMe }: { p: Participant; isMe: boolean }) {
  const name = isMe ? 'You' : p.username ?? 'Someone';
  if (p.photo_base64) {
    return <Image source={{ uri: `data:image/jpeg;base64,${p.photo_base64}` }} style={styles.pAvatar} />;
  }
  if (p.avatar_emoji) {
    return <View style={[styles.pAvatar, styles.pAvatarEmoji]}><Text style={{ fontSize: 20 }}>{p.avatar_emoji}</Text></View>;
  }
  return (
    <View style={[styles.pAvatar, { backgroundColor: avatarColor(name) }]}>
      <Text style={styles.pAvatarInitial}>{(name[0] ?? '?').toUpperCase()}</Text>
    </View>
  );
}

/** "Riding both ways" — just the which-legs part (the row's bold line). */
function participantLegsLine(p: Participant): string {
  return p.join_outbound && p.join_return ? 'Riding both ways'
    : p.join_outbound ? 'Riding there only'
    : p.join_return ? 'Riding back only'
    : 'Not riding';
}

/** "can drive back (1 seat)" — the drive-ability part, or null. */
function participantDriveLine(p: Participant): string | null {
  const drives = [p.can_drive_out ? 'there' : null, p.can_drive_ret ? 'back' : null].filter(Boolean);
  return drives.length > 0
    ? `can drive ${drives.length === 2 ? 'both ways' : drives[0]} (${p.seats} seat${p.seats === 1 ? '' : 's'})`
    : null;
}

/** Both together, for the roster rows. */
function participantLine(p: Participant): string {
  const drive = participantDriveLine(p);
  return drive ? `${participantLegsLine(p)} · ${drive}` : participantLegsLine(p);
}

function isoDate(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

// Monday of `d`'s week (local midnight) — anchors the day-bubble row.
function mondayOf(d: Date): Date {
  const x = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  x.setDate(x.getDate() - ((x.getDay() + 6) % 7));
  return x;
}
// The date of weekday `w` (0=Sun..6=Sat) within the week whose Monday is `monday`.
function dateForWeekday(monday: Date, w: number): Date {
  const x = new Date(monday);
  x.setDate(monday.getDate() + ((w + 6) % 7));
  return x;
}

const DOT = { skip: '#dc2626', yes: '#4A90E2', no: '#94a3b8', unsure: '#d97706' } as const;


export function GroupEventDetail({
  event,
  meId,
  onEditMine,
  onLeave,
  onDelete = null,
  onEventChanged = null,
  onClose,
  initialDate = null,
  initialLeg = null,
}: {
  event: GroupEvent;
  meId: string;
  onEditMine: () => void;
  onLeave: () => Promise<void>;
  // Which occurrence to open on (e.g. the day tapped in the Calendar tab).
  // Defaults to today when not given.
  initialDate?: Date | null;
  // When opened from a request card, scroll straight to the plan (assignment
  // section) so "View more" lands on the relevant ride, not the top of the sheet.
  initialLeg?: 'outbound' | 'return' | null;
  // Present only for the event's creator — deleting removes it for everyone.
  onDelete?: (() => Promise<void>) | null;
  // Volunteer/skip/availability answers return a fresh event — let the
  // parent's list stay in sync.
  onEventChanged?: ((ge: GroupEvent) => void) | null;
  onClose: () => void;
}) {
  const mine = event.participants.find((p) => p.owner === meId);
  const isCreator = event.owner === meId;
  const [outboundLeg, setOutboundLeg] = useState<ProposedLeg | null>(null);
  const [returnLeg, setReturnLeg] = useState<ProposedLeg | null>(null);
  const [respondingId, setRespondingId] = useState<string | null>(null);
  // In-app confirmation sheet (clean rounded dialog) — replaces OS Alert for
  // leave/back-out/delete decisions.
  const [confirm, setConfirm] = useState<ConfirmConfig | null>(null);
  // The join form is per-leg: which leg you're requesting to join, plus the
  // (prefilled) inputs it collects — your ride time, party size, and whether
  // you can drive that leg.
  const [joinLeg, setJoinLeg] = useState<'outbound' | 'return' | null>(null);
  const [joinTime, setJoinTime] = useState<TimeInput>(EMPTY_TIME);
  const [joinParty, setJoinParty] = useState('1');   // how many of us ride
  const [joinSeats, setJoinSeats] = useState('1');   // seats we'd offer if we drive
  const [joinCanDrive, setJoinCanDrive] = useState(false);
  const [joinBusy, setJoinBusy] = useState(false);
  // The route you'd get IF you joined with the current inputs (from the
  // /join-preview solve), plus a loading flag while it's in flight.
  const [joinPreviewCp, setJoinPreviewCp] = useState<Carpool | null>(null);
  const [joinPreviewLoading, setJoinPreviewLoading] = useState(false);
  const [editEventOpen, setEditEventOpen] = useState(false);
  const [driveFromNowOn, setDriveFromNowOn] = useState(false);
  const [driveReqBusy, setDriveReqBusy] = useState(false);
  // The "request to drive this leg" bottom sheet: the route/itinerary the car
  // would get if the driver said yes, a just-today/from-now-on choice, and
  // the send button at the bottom.
  const [drivePreviewLeg, setDrivePreviewLeg] = useState<'outbound' | 'return' | null>(null);
  const [drivePreviewCp, setDrivePreviewCp] = useState<Carpool | null>(null);
  const [drivePreviewBusy, setDrivePreviewBusy] = useState(false);
  async function openDrivePreview(leg: 'outbound' | 'return') {
    setDrivePreviewLeg(leg);
    setDrivePreviewCp(null);
    setDriveFromNowOn(false);
    setDrivePreviewBusy(true);
    try {
      setDrivePreviewCp(await wouldDrivePreview(event.id, meId, leg));
    } catch { setDrivePreviewCp(null); }
    finally { setDrivePreviewBusy(false); }
  }

  // Date toggle at the top: lands on today, arrows move a day at a time.
  // "Who's driving" below always reflects THIS date, not just the series
  // default — a date with its own skip/availability override shows that
  // override's actual assignment.
  const [selectedDate, setSelectedDate] = useState<Date>(() => initialDate ?? new Date());
  const selectedIso = isoDate(selectedDate);
  // Auto-scroll to the plan when opened from a request card (initialLeg set):
  // capture the assignment section's y as it lays out, and scroll to it once.
  const scrollRef = useRef<ScrollView>(null);
  const didAutoScroll = useRef(false);
  const scrollSettleTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // The wall-clock ms of one of the event's times ON the selected date.
  const timeOnSelectedDate = (iso: string): number => {
    const [h, m, s] = iso.slice(11).split(':').map(Number);
    return new Date(selectedDate.getFullYear(), selectedDate.getMonth(), selectedDate.getDate(), h, m, s || 0).getTime();
  };
  // Each leg passes at its OWN time — "getting there" is over once arrive-by
  // has passed even though "heading home" hasn't yet (a two-way event mid-day).
  const outboundPast = timeOnSelectedDate(event.out_arrive_by) < Date.now();
  const returnPast = !!(event.two_way && event.ret_leave_at && timeOnSelectedDate(event.ret_leave_at) < Date.now());
  // The occurrence's last relevant moment (return lets-out for two-way, else
  // arrive-by).
  const occurrenceEndMs = timeOnSelectedDate(event.two_way && event.ret_leave_at ? event.ret_leave_at : event.out_arrive_by);
  // Past = the WHOLE occurrence is over → its calendar/day actions are inert
  // and the "This ride is done — view only" bar shows.
  const isPastOccurrence = occurrenceEndMs < Date.now();
  // The selected day isn't one this event runs on — show ONLY a "no routes"
  // notice (participation/roster/plan all hidden). (occursOn is hoisted.)
  const noRoutes = !occursOn(selectedDate);
  function shiftDate(deltaDays: number) {
    setSelectedDate((d) => {
      const next = new Date(d);
      next.setDate(next.getDate() + deltaDays);
      return next;
    });
  }
  function dateNavLabel(d: Date): string {
    const iso = isoDate(d);
    const today = new Date();
    const tomorrow = new Date(today);
    tomorrow.setDate(tomorrow.getDate() + 1);
    if (iso === isoDate(today)) return 'Today';
    if (iso === isoDate(tomorrow)) return 'Tomorrow';
    return d.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
  }

  // Two collapsible panels — both start closed so the screen opens on the
  // one thing that answers "what am I doing and when": the selected day's
  // driving assignments, not a wall of calendar/description chrome.
  const [calendarOpen, setCalendarOpen] = useState(false);
  const [codeOpen, setCodeOpen] = useState(false);
  // The families roster starts as one glanceable row (avatar stack + count) —
  // with 10+ members an always-open list buried the plan; tap to expand.
  const [peopleOpen, setPeopleOpen] = useState(false);

  // ONE loader for the assignment view. `autoAccept` confirms any pending seat
  // that's mine (the app builds the plan from my own answers, so there's no
  // reason to make me tap Accept) — the only real action is backing out.
  // A monotonic sequence so an older, slower fetch can't clobber a newer one's
  // result (the poll + an action's refresh can overlap) — only the most
  // recently STARTED load is allowed to write state.
  const loadSeq = useRef(0);
  async function loadAssignments(autoAccept: boolean) {
    const seq = ++loadSeq.current;
    try {
      const r = await getGroupEventAssignments(meId, event.id, selectedIso);
      if (seq !== loadSeq.current) return r;  // a newer load started — don't overwrite it
      setOutboundLeg(r.outbound);
      setReturnLeg(r.return_leg);
      if (autoAccept) {
        for (const leg of [r.outbound, r.return_leg]) {
          for (const car of leg?.cars ?? []) {
            const mine = car.members.find((m) => m.owner === meId);
            if (mine && mine.response === 'pending') respondAssignment(meId, car.id, 'accept');
          }
        }
      }
      return r;
    } catch { /* nothing assigned yet, or offline — leave the section empty */ }
    return null;
  }
  async function refreshAssignments() { return loadAssignments(true); }

  // Refresh when the date changes or the roster shifts (a rider joined/left, a
  // driver switched) — so an accepted join/handoff shows without reopening.
  useEffect(() => {
    let alive = true;
    void (async () => { if (alive) await loadAssignments(true); })();
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [event.id, meId, selectedIso, event.participants.map((p) => `${p.owner}:${p.status}:${p.join_outbound}:${p.join_return}:${p.can_drive_out}:${p.can_drive_ret}`).join('|')]);

  // Self-reload: the assignment view (driver/route/seats) can change from
  // OTHER people's actions — a cancellation, a handoff, an approved join —
  // none of which are captured by the participant signature above (they live
  // in the assignments, not the roster). Poll this leg every 8s so the open
  // sheet keeps itself current instead of showing a stale plan until reopened.
  useEffect(() => {
    const id = setInterval(() => { void loadAssignments(true); }, 8000);
    return () => clearInterval(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [event.id, meId, selectedIso]);

  async function doRespond(
    assignmentId: string, decision: 'accept' | 'decline', stillRide = false,
    leg: 'outbound' | 'return' | null = null,
    scope: 'series' | 'occurrence' = 'series',
  ) {
    setRespondingId(assignmentId);
    try {
      // The decline response ALREADY carries the freshly re-solved leg — apply
      // it straight to state so the view updates from the SAME response, with
      // zero dependence on a follow-up GET (which a cache or a slow poll could
      // otherwise serve stale). This is the real fix for "handed off but still
      // shows me driving / faded as not-my-ride."
      const updated = await respondAssignment(meId, assignmentId, decision, stillRide,
        { scope, occDate: scope === 'occurrence' ? selectedIso : null });
      // Bump the load sequence so any in-flight fetch can't clobber this.
      loadSeq.current++;
      if (updated && leg === 'outbound') setOutboundLeg(updated);
      else if (updated && leg === 'return') setReturnLeg(updated);
      // Then reconcile both legs + the participant list (best-effort).
      await refreshAssignments();
      try {
        const fresh = await getGroupEvent(meId, event.id);
        onEventChanged?.(fresh);
      } catch { /* participant list catches up on the next poll */ }
    } catch (e) {
      Alert.alert("Couldn't respond", e instanceof Error ? e.message : String(e));
    } finally {
      setRespondingId(null);
    }
  }

  // Which leg an assignment belongs to (for the direct state update above).
  function legOfAssignment(assignmentId: string): 'outbound' | 'return' | null {
    if ((outboundLeg?.cars ?? []).some((c) => c.id === assignmentId)) return 'outbound';
    if ((returnLeg?.cars ?? []).some((c) => c.id === assignmentId)) return 'return';
    return null;
  }

  // After choosing WHAT (still-ride / out entirely / back out), ask FOR HOW
  // LONG — just this date, or every time going forward — then fire it. This is
  // why a one-off "I can't drive tomorrow" no longer wipes every future date.
  function askScopeThen(run: (scope: 'series' | 'occurrence') => void) {
    // A one-time event has only this one occurrence — no "going forward" to
    // distinguish, so don't ask; just apply it.
    if ((event.days ?? []).length === 0) { run('series'); return; }
    setConfirm({
      title: 'Just this day, or going forward?',
      message: `Apply this only to ${dateNavLabel(selectedDate).toLowerCase()}, or to every time from now on?`,
      actions: [
        { label: `Just ${dateNavLabel(selectedDate).toLowerCase()}`, kind: 'primary', onPress: () => run('occurrence') },
        { label: 'Every time going forward', kind: 'destructive', onPress: () => run('series') },
        { label: 'Never mind', kind: 'cancel' },
      ],
    });
  }

  function respond(assignmentId: string, decision: 'accept' | 'decline') {
    const leg = legOfAssignment(assignmentId);
    if (decision === 'accept') {
      void doRespond(assignmentId, 'accept', false, leg);
      return;
    }
    // The DRIVER gets a different question: can't drive ≠ can't come. "I can
    // still ride" keeps them on the leg (can-drive off, wheel handed to
    // whoever else can — or the leg shows "Looking for a driver" if nobody).
    const car = [...(outboundLeg?.cars ?? []), ...(returnLeg?.cars ?? [])]
      .find((c) => c.id === assignmentId);
    if (car?.driver_owner === meId) {
      setConfirm({
        title: "Can't drive this ride?",
        message: 'You are the driver. Can you still ride along if someone else takes the wheel?',
        actions: [
          { label: 'I can still ride', kind: 'primary', onPress: () => askScopeThen((scope) => void doRespond(assignmentId, 'decline', true, leg, scope)) },
          { label: "I'm out entirely", kind: 'destructive', onPress: () => askScopeThen((scope) => void doRespond(assignmentId, 'decline', false, leg, scope)) },
          { label: 'Never mind', kind: 'cancel' },
        ],
      });
      return;
    }
    // Backing out of a ride removes you from the carpool for that leg — a
    // real change others see, so confirm it first (and for how long).
    setConfirm({
      title: "Can't do this ride?",
      message: "You'll be taken out of this carpool and the route will be re-planned without you.",
      actions: [
        { label: 'Never mind', kind: 'cancel' },
        { label: 'Back out', kind: 'destructive', onPress: () => askScopeThen((scope) => void doRespond(assignmentId, 'decline', false, leg, scope)) },
      ],
    });
  }

  // --- manual car hop ("ride with them instead") -----------------------------
  // My live pin per leg: a pin for the SELECTED date beats a series-wide one.
  function myPinFor(leg: 'outbound' | 'return'): { target: string; dated: boolean } | null {
    const pins = (event.car_pins ?? []).filter((p) => p.owner === meId && p.leg === leg);
    const dated = pins.find((p) => p.occ_date === selectedIso);
    if (dated) return { target: dated.target_driver_owner, dated: true };
    const series = pins.find((p) => p.occ_date == null);
    return series ? { target: series.target_driver_owner, dated: false } : null;
  }

  async function applyPin(leg: 'outbound' | 'return', driverOwner: string, occDate: string | null) {
    try {
      await pinCar(meId, event.id, leg, driverOwner, occDate);
      await refreshAssignments();
      try { onEventChanged?.(await getGroupEvent(meId, event.id)); } catch { /* pins refresh on next poll */ }
    } catch (e) {
      Alert.alert("Couldn't switch cars", e instanceof Error ? e.message : String(e));
    }
  }

  function hopCar(leg: 'outbound' | 'return', driverOwner: string) {
    const name = event.participants.find((p) => p.owner === driverOwner)?.username ?? 'them';
    if (event.days.length > 0) {
      // Recurring: same scope question every other decision here asks.
      setConfirm({
        title: `Ride with ${name}?`,
        message: 'Just this day, or every time going forward?',
        actions: [
          { label: `Just ${dateNavLabel(selectedDate).toLowerCase()}`, onPress: () => void applyPin(leg, driverOwner, selectedIso) },
          { label: 'Every time', onPress: () => void applyPin(leg, driverOwner, null) },
          { label: 'Never mind', kind: 'cancel' },
        ],
      });
    } else {
      void applyPin(leg, driverOwner, null);
    }
  }

  async function unpinLeg(leg: 'outbound' | 'return') {
    const pin = myPinFor(leg);
    if (!pin) return;
    try {
      await unpinCar(meId, event.id, leg, pin.dated ? selectedIso : null);
      await refreshAssignments();
      try { onEventChanged?.(await getGroupEvent(meId, event.id)); } catch { /* pins refresh on next poll */ }
    } catch (e) {
      Alert.alert("Couldn't switch back", e instanceof Error ? e.message : String(e));
    }
  }

  async function volunteer(leg: 'outbound' | 'return', volunteering: boolean) {
    try {
      const ge = await volunteerToDrive(meId, event.id, leg, volunteering);
      onEventChanged?.(ge);
      await refreshAssignments();
    } catch (e) {
      Alert.alert("Couldn't update", e instanceof Error ? e.message : String(e));
    }
  }

  async function sendDriveRequest(leg: 'outbound' | 'return') {
    setDriveReqBusy(true);
    try {
      await requestToDrive(event.id, meId, leg, driveFromNowOn, selectedIso);
      const fresh = await getGroupEvent(meId, event.id);
      onEventChanged?.(fresh);
      setDrivePreviewLeg(null); // request sent — close the sheet; the pending note takes over
    } catch (e) {
      Alert.alert("Couldn't send the request", e instanceof Error ? e.message : String(e));
    } finally {
      setDriveReqBusy(false);
    }
  }

  async function cancelMyDriveRequest(leg: 'outbound' | 'return') {
    const mineReq = (event.drive_requests ?? []).find((d) => d.requester_owner === meId && d.leg === leg);
    if (!mineReq) return;
    try {
      const fresh = await cancelDriveRequest(event.id, mineReq.id, meId);
      onEventChanged?.(fresh);
      await refreshAssignments();
    } catch (e) {
      Alert.alert("Couldn't cancel", e instanceof Error ? e.message : String(e));
    }
  }

  // The event's own calendar date for a leg (outbound = arrive-by date;
  // return = lets-out date) — the participant time must sit on it.
  function legDateStr(leg: 'outbound' | 'return'): string {
    const anchorIso = leg === 'outbound' ? event.out_arrive_by : (event.ret_leave_at ?? event.out_arrive_by);
    return `${Number(anchorIso.slice(5, 7))}/${Number(anchorIso.slice(8, 10))}/${anchorIso.slice(0, 4)}`;
  }
  const joinTimeIso = joinLeg && joinTime.text.trim() ? timeInputToIso(legDateStr(joinLeg), joinTime) : null;

  // Open the per-leg join form, seeding its inputs from whatever you already
  // told the event when you joined (or sensible defaults) — so you're editing,
  // not re-entering.
  function openJoin(leg: 'outbound' | 'return') {
    setJoinPreviewCp(null);
    setJoinLeg(leg);
    const seededTime = leg === 'outbound' ? mine?.out_earliest_leave : mine?.ret_home_by;
    setJoinTime(seededTime ? isoToTimeInput(seededTime) : EMPTY_TIME);
    setJoinSeats(String(mine?.seats ?? 1));
    setJoinParty(String(mine?.party_size ?? 1));
    setJoinCanDrive(leg === 'outbound' ? !!mine?.can_drive_out : !!mine?.can_drive_ret);
  }

  // Fetch the "route if accepted" whenever the join inputs change — solved
  // fresh WITH you added (not the current route), debounced so typing a time
  // doesn't fire a request per keystroke.
  useEffect(() => {
    if (!joinLeg || !joinTimeIso) { setJoinPreviewCp(null); return; }
    let alive = true;
    setJoinPreviewLoading(true);
    const t = setTimeout(() => {
      joinPreview(event.id, {
        owner: meId,
        leg: joinLeg,
        out_earliest_leave: joinLeg === 'outbound' ? joinTimeIso : null,
        ret_home_by: joinLeg === 'return' ? joinTimeIso : null,
        seats: Math.max(1, parseInt(joinSeats, 10) || 1),
        party_size: Math.max(1, parseInt(joinParty, 10) || 1),
        can_drive: joinCanDrive,
      })
        .then((cp) => { if (alive) setJoinPreviewCp(cp ?? null); })
        .catch(() => { if (alive) setJoinPreviewCp(null); })
        .finally(() => { if (alive) setJoinPreviewLoading(false); });
    }, 400);
    return () => { alive = false; clearTimeout(t); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [joinLeg, joinTimeIso, joinSeats, joinParty, joinCanDrive]);

  // Would the previewed plan put ME behind the wheel? (Each trip's id is the
  // participant row id, so the previewed driver being my own id means the
  // solver picked me to drive if I join with these inputs.)
  const iWouldDriveJoin = !!joinPreviewCp && !!mine && joinPreviewCp.driver.id === mine.id;

  function requestToJoin() {
    if (!mine || !joinLeg) return;
    if (!joinTimeIso) { Alert.alert('Enter your time', joinLeg === 'outbound' ? 'When can you leave home?' : 'When do you need to be home?'); return; }
    // If joining makes ME the driver, confirm I'm okay with that before sending.
    if (iWouldDriveJoin) {
      const n = joinPreviewCp!.riders.length;
      setConfirm({
        title: "You'd be the driver",
        message: `The best plan has you driving ${joinLeg === 'outbound' ? 'there' : 'back'}${n ? ` with ${n} other${n === 1 ? '' : 's'} riding along` : ''}. Okay to drive this leg?`,
        actions: [
          { label: 'Not this time', kind: 'cancel' },
          { label: "Yes, I'll drive", kind: 'primary', onPress: () => void doRequestToJoin() },
        ],
      });
      return;
    }
    void doRequestToJoin();
  }

  async function doRequestToJoin() {
    if (!mine || !joinLeg || !joinTimeIso) return;
    const seats = Math.max(1, parseInt(joinSeats, 10) || 1);
    const party_size = Math.max(1, parseInt(joinParty, 10) || 1);
    setJoinBusy(true);
    try {
      // Ask to join. If a current driver's car would take you on, they must
      // approve first (you stay out of the route); otherwise it commits now.
      const res = await requestJoin(event.id, {
        owner: meId,
        leg: joinLeg,
        out_earliest_leave: joinLeg === 'outbound' ? joinTimeIso : null,
        ret_home_by: joinLeg === 'return' ? joinTimeIso : null,
        seats,
        party_size,
        can_drive: joinCanDrive,
      });
      const fresh = await getGroupEvent(meId, event.id);
      onEventChanged?.(fresh);
      await refreshAssignments();
      setJoinLeg(null);
      if (res.status === 'pending') {
        setConfirm({
          title: 'Request sent',
          message: 'The driver needs to approve before you’re added to the carpool.',
          actions: [{ label: 'Got it', kind: 'primary' }],
        });
      }
    } catch (e) {
      Alert.alert("Couldn't join", e instanceof Error ? e.message : String(e));
    } finally {
      setJoinBusy(false);
    }
  }

  // Pending join requests: mine (waiting) and ones I must approve (I'm the
  // affected driver, or the event creator).
  const myPendingJoins = (event.join_requests ?? []).filter((j) => j.requester_owner === meId);
  const joinsToApprove = (event.join_requests ?? []).filter(
    (j) => j.requester_owner !== meId && (j.approver_owner === meId || isCreator),
  );
  // Same split for drive-switch requests — surfaced here in the detail, not
  // just on the main screen.
  const drivesToApprove = (event.drive_requests ?? []).filter(
    (d) => d.requester_owner !== meId && (d.approver_owner === meId || isCreator),
  );

  async function respondDrive(requestId: string, decision: 'approve' | 'reject') {
    setJoinBusy(true);
    try {
      const fresh = await respondDriveRequest(event.id, requestId, meId, decision);
      onEventChanged?.(fresh);
      await refreshAssignments();
    } catch (e) {
      Alert.alert("Couldn't respond", e instanceof Error ? e.message : String(e));
    } finally {
      setJoinBusy(false);
    }
  }

  async function respondJoin(requestId: string, decision: 'approve' | 'reject') {
    setJoinBusy(true);
    try {
      // Approve always admits them now (the backend no longer undoes a join it
      // can't seat), so the card always clears and the plan always updates. If
      // no car can take them yet they show as unmatched and the leg renders
      // "⏳ Looking for a driver".
      const fresh = await respondJoinRequest(event.id, requestId, meId, decision);
      onEventChanged?.(fresh);
      await refreshAssignments();
    } catch (e) {
      Alert.alert("Couldn't respond", e instanceof Error ? e.message : String(e));
    } finally {
      setJoinBusy(false);
    }
  }

  // --- the occurrence calendar: single-tap a date to see group availability,
  // double-tap to open the change sheet -------------------------------------
  const [calDay, setCalDay] = useState<Date | null>(null);
  const lastCalTap = useRef<{ iso: string; t: number } | null>(null);
  const [dayAction, setDayAction] = useState<{ iso: string; label: string } | null>(null);
  const [dayRideLeg, setDayRideLeg] = useState<'outbound' | 'return' | 'both'>('both');
  const [dayBusy, setDayBusy] = useState(false);
  // "I am riding" rider count, and each leg's drive answer + seats offered —
  // all seeded either from an existing per-date answer, or (when there
  // isn't one yet) from what this family already chose when they JOINED
  // the event, so the sheet doesn't open on generic 1s and blanks.
  const [dayRideCount, setDayRideCount] = useState(1);
  const [dayDriveOut, setDayDriveOut] = useState<'yes' | 'no' | 'unsure' | null>(null);
  const [dayDriveRet, setDayDriveRet] = useState<'yes' | 'no' | 'unsure' | null>(null);
  const [daySeatsOfferedOut, setDaySeatsOfferedOut] = useState(1);
  const [daySeatsOfferedRet, setDaySeatsOfferedRet] = useState(1);
  // This DAY's time overrides (earliest-leave / pick-up) — same solver inputs
  // the weekly prompt writes. Edited freely in the sheet; persisted on Done.
  const [dayOutTime, setDayOutTime] = useState<TimeInput>(EMPTY_TIME);
  const [dayRetTime, setDayRetTime] = useState<TimeInput>(EMPTY_TIME);
  const [dayTimesTouched, setDayTimesTouched] = useState(false);

  // The FULL extras payload for a day-sheet save. Every save restates the
  // whole per-date row server-side, so the current times must ride along on
  // EVERY call — omitting them silently nulled a weekly-set pickup time.
  function dayExtras(overrides: { rideLeg?: 'outbound' | 'return' | 'both'; rideCount?: number; seatsOffered?: number; seatsOfferedRet?: number } = {}) {
    const dateStr = dayAction
      ? `${Number(dayAction.iso.slice(5, 7))}/${Number(dayAction.iso.slice(8, 10))}/${dayAction.iso.slice(0, 4)}`
      : '';
    return {
      rideLeg: dayRideLeg, rideCount: dayRideCount,
      seatsOffered: daySeatsOfferedOut, seatsOfferedRet: daySeatsOfferedRet,
      outEarliestLeave: dateStr ? timeInputToIso(dateStr, dayOutTime) : null,
      retLeaveAt: dateStr && event.two_way ? timeInputToIso(dateStr, dayRetTime) : null,
      ...overrides,
    };
  }

  // Defensive: guard against any of these arriving as null/undefined at
  // runtime (e.g. a stale cached event shape) — `event.days.includes(...)`
  // on a nullish `days` was a plausible crash the moment the calendar
  // actually rendered (types alone don't catch this).
  const mySkips = (event.exceptions ?? []).filter((x) => x.owner === meId);
  const myAvail = (event.availability ?? []).filter((a) => a.owner === meId);

  function occursOn(date: Date): boolean {
    const days = event.days ?? [];
    if (days.length === 0) {
      const iso = event.out_arrive_by;
      return isoDate(date) === iso.slice(0, 10);
    }
    return days.includes(date.getDay());
  }

  function dotsFor(date: Date): string[] {
    const iso = isoDate(date);
    const dots: string[] = [];
    const skip = mySkips.find((x) => x.occ_date === iso);
    const skipLeg = skip?.leg;
    const fullySkipped = skipLeg === 'both';
    if (skip) dots.push(DOT.skip);
    // A full "not available to ride" (skip) makes my drive answer moot — show
    // just the skip dot, not a drive dot stacked on top of it. Only surface the
    // drive dot for a leg I'm still riding that day.
    const ridingOut = mine?.join_outbound && skipLeg !== 'outbound' && !fullySkipped;
    const ridingRet = mine?.join_return && skipLeg !== 'return' && !fullySkipped;
    if (ridingOut || ridingRet) {
      const a = myAvail.find((x) => x.occ_date === iso);
      // Summarize the two legs into one dot with the same priority the day list
      // uses: an explicit "yes" on either leg wins, then "no", then "unsure" — so
      // the dot never disagrees with what the list says below it.
      const state = a
        ? (a.state === 'yes' || a.state_ret === 'yes' ? 'yes'
          : a.state === 'no' || a.state_ret === 'no' ? 'no'
          : a.state === 'unsure' || a.state_ret === 'unsure' ? 'unsure' : null)
        : null;
      if (state) dots.push(DOT[state]);
    }
    return dots.slice(0, 2);
  }

  // Open the "make a change" sheet for a date (double-tap / the change button),
  // seeding its fields from this family's existing answers or their join.
  function openDayAction(date: Date) {
    const iso = isoDate(date);
    const existing = myAvail.find((a) => a.occ_date === iso);
    const defaultLeg = mine?.join_outbound && mine?.join_return ? 'both'
      : mine?.join_outbound ? 'outbound' : mine?.join_return ? 'return' : 'both';
    setDayRideLeg((existing?.ride_leg as 'outbound' | 'return' | 'both' | null) ?? defaultLeg);
    const defaultSeats = mine?.seats ?? 1;
    setDayRideCount(existing?.ride_count ?? mine?.party_size ?? 1);
    setDayDriveOut(existing?.state ?? (mine?.can_drive_out ? 'yes' : null));
    setDayDriveRet(existing?.state_ret ?? (mine?.can_drive_ret ? 'yes' : null));
    setDaySeatsOfferedOut(existing?.seats_offered ?? defaultSeats);
    setDaySeatsOfferedRet(existing?.seats_offered_ret ?? existing?.seats_offered ?? defaultSeats);
    // Times: this date's own override, else my standing time, else (pick-up)
    // the event's lets-out default.
    const outIso = existing?.out_earliest_leave ?? mine?.out_earliest_leave;
    const retIso = existing?.ret_leave_at ?? mine?.ret_leave_at ?? event.ret_leave_at;
    setDayOutTime(outIso ? isoToTimeInput(outIso) : EMPTY_TIME);
    setDayRetTime(retIso ? isoToTimeInput(retIso) : EMPTY_TIME);
    setDayTimesTouched(false);
    setSelectedDate(date);
    setDayAction({ iso, label: date.toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric' }) });
  }

  // Every joined family's participation for one date, for the calendar's
  // group-availability list. Someone who's neither riding nor able to drive
  // that day is omitted; the current user is pulled to the top. Riding/skip is
  // derived from join flags + that date's skip exception; drive from the base
  // can-drive flag, overridden by that date's availability answer.
  function dayParticipation(iso: string) {
    const rows = event.participants
      .filter((p) => p.status === 'joined')
      .map((p) => {
        const skip = (event.exceptions ?? []).find((x) => x.owner === p.owner && x.occ_date === iso);
        const skipLeg: string | undefined = skip?.leg;
        const fullySkipped = skipLeg === 'both';
        const av = (event.availability ?? []).find((a) => a.owner === p.owner && a.occ_date === iso);
        const ridingOut = p.join_outbound && skipLeg !== 'outbound' && !fullySkipped;
        const ridingRet = p.join_return && skipLeg !== 'return' && !fullySkipped;
        const riding = ridingOut || ridingRet;
        // Can-drive, per leg, gated the SAME way riding is (a leg you don't take
        // that day can't contribute). Crucially, an EXPLICIT "can't" answer on a
        // leg you take overrides the OTHER leg's silent base default — otherwise
        // marking "can't drive there" still showed "available to drive" off the
        // untouched base `can_drive_ret`. Only an explicit "yes" (you actually
        // offered to drive a leg) beats an explicit "no".
        const outExplicit = ridingOut ? av?.state : undefined;
        const retExplicit = ridingRet ? av?.state_ret : undefined;
        const explicitYes = outExplicit === 'yes' || retExplicit === 'yes';
        const explicitNo = outExplicit === 'no' || retExplicit === 'no';
        const baseYes =
          (ridingOut && av?.state == null && p.can_drive_out) ||
          (ridingRet && av?.state_ret == null && p.can_drive_ret);
        const canDrive = explicitYes || (baseYes && !explicitNo);
        return {
          owner: p.owner, username: p.username, isMe: p.owner === meId,
          photo: p.photo_base64, avatar: p.avatar_emoji, riding, canDrive,
          available: riding || canDrive,
        };
      })
      // Others who aren't riding or driving that day are omitted, but I always
      // stay in the list — shown grayed out as "Not available" when I've skipped —
      // so my own status for the day is never just silently missing.
      .filter((r) => r.isMe || r.available);
    // Me first, then everyone else alphabetically.
    rows.sort((a, b) => (a.isMe ? -1 : b.isMe ? 1 : (a.username ?? '').localeCompare(b.username ?? '')));
    return rows;
  }

  // The BUG this used to have: skip/answer/clear calls only return the
  // re-solved ASSIGNMENTS (ProposeResult), never the updated GroupEvent — so
  // `event.exceptions`/`event.availability` (which the calendar dots are
  // computed from) never actually refreshed after an action. The UI looked
  // like it "didn't update, or updated half the time," when really it was
  // just waiting on the next 8s poll to silently catch up. Now every action
  // re-fetches the real event (and this date's assignments) and pushes both
  // up to the parent. The sheet itself stays OPEN after answering a
  // question (only "Clear all answers" and tapping outside close it) — it
  // used to close after every single tap, which made answering "riding?"
  // and "can you drive?" back to back feel like it kept kicking you out.
  async function runDayAction(action: () => Promise<unknown>, close = false) {
    setDayBusy(true);
    try {
      await action();
      const fresh = await getGroupEvent(meId, event.id);
      onEventChanged?.(fresh);
      await refreshAssignments();
      if (close) setDayAction(null);
    } catch (e) {
      Alert.alert("Couldn't save", e instanceof Error ? e.message : String(e));
    } finally {
      setDayBusy(false);
    }
  }

  async function share() {
    try {
      await Share.share({
        message: `Join "${eventPlaceName(event)}" on Carpool! Open the app, tap the 🔑 key, and enter: ${event.invite_code}`,
      });
    } catch { /* dismissed */ }
  }
  const [copied, setCopied] = useState(false);
  async function copyCode() {
    await Clipboard.setStringAsync(event.invite_code);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  }

  function confirmLeave() {
    setConfirm({
      title: 'Leave this event?',
      message: "You can rejoin later with the event's code.",
      actions: [
        { label: 'Cancel', kind: 'cancel' },
        { label: 'Leave', kind: 'destructive', onPress: onLeave },
      ],
    });
  }
  function confirmDelete() {
    setConfirm({
      title: 'Delete this event?',
      message: 'It disappears for every family — participation, assignments, everything.',
      actions: [
        { label: 'Cancel', kind: 'cancel' },
        { label: 'Delete', kind: 'destructive', onPress: () => onDelete?.() },
      ],
    });
  }

  const daySkipped = dayAction ? mySkips.some((x) => x.occ_date === dayAction.iso) : false;
  const hasAnyAnswer = dayAction
    ? myAvail.some((a) => a.occ_date === dayAction.iso && (a.state != null || a.state_ret != null))
    : false;

  // One quiet line under the title: the event's arrive-by time + how often it
  // runs. The old return "back {time}" is intentionally NOT shown — return
  // times are per-family/flexible now, so a single event-wide "back" would
  // be misleading.
  const headerMeta = [
    `There by ${hhmm(event.out_arrive_by)}`,
    event.days.length > 0 ? recurrenceLabel(event.days) : 'One-time',
  ].join(' · ');

  return (
    <Modal visible animationType="slide" onRequestClose={onClose}>
      <View style={styles.screen}>
        {/* A soft azure→white gradient bleeds from the very top down through the
            title, framing the header the way Life360 tints its top. It sits
            behind the header/date content (which stays transparent). */}
        <Gradient colors={GRAD.headerFade} steps={40} style={styles.headerFade} />
        {/* Header: the event's emoji as its logo, name + times/frequency, then
            calendar + close. Replaces the old plain title AND the duplicate
            summary card that repeated the place name right underneath it. */}
        <View style={styles.detailHeader}>
          <View style={styles.detailLogo}>
            <Text style={styles.detailLogoEmoji}>{eventEmoji(event)}</Text>
          </View>
          <View style={{ flex: 1 }}>
            <Text style={styles.detailTitle} numberOfLines={1}>{eventPlaceName(event)}</Text>
            <Text style={styles.detailMeta} numberOfLines={1}>{headerMeta}</Text>
          </View>
          <Pressable onPress={() => setCalendarOpen((v) => !v)} hitSlop={10} style={{ paddingHorizontal: 6 }}>
            <Text style={styles.calendarIcon}>📅</Text>
          </Pressable>
          <Pressable onPress={onClose} hitSlop={10}><Text style={styles.close}>Close</Text></Pressable>
        </View>

        {/* Which day the plan below shows. A recurring event gets the same
            week-of + tappable day-bubble picker as the weekly planner; a
            one-time event keeps the simple ‹ date › stepper. */}
        {event.days.length > 0 ? (
          <View style={styles.weekNav}>
            <View style={styles.weekNavTop}>
              <Pressable onPress={() => shiftDate(-7)} hitSlop={10}><Text style={styles.dateNavArrow}>‹</Text></Pressable>
              <Text style={styles.weekNavLabel}>
                Week of {MONTH_NAMES[mondayOf(selectedDate).getMonth()]} {mondayOf(selectedDate).getDate()}
              </Text>
              <Pressable onPress={() => shiftDate(7)} hitSlop={10}><Text style={styles.dateNavArrow}>›</Text></Pressable>
            </View>
            <View style={styles.dayBubbles}>
              {[...event.days].sort((a, b) => ((a + 6) % 7) - ((b + 6) % 7)).map((w) => {
                const dt = dateForWeekday(mondayOf(selectedDate), w);
                const on = isoDate(dt) === selectedIso;
                return (
                  <Pressable key={w} onPress={() => setSelectedDate(dt)} style={[styles.dayBubble, on && styles.dayBubbleOn]}>
                    <Text style={[styles.dayBubbleDow, on && styles.dayBubbleTextOn]}>{DAY_NAMES[w]}</Text>
                    <Text style={[styles.dayBubbleNum, on && styles.dayBubbleTextOn]}>{dt.getDate()}</Text>
                  </Pressable>
                );
              })}
            </View>
          </View>
        ) : (
          <View style={styles.dateNavRow}>
            <Pressable onPress={() => shiftDate(-1)} hitSlop={10}><Text style={styles.dateNavArrow}>‹</Text></Pressable>
            <Text style={styles.dateNavLabel}>{dateNavLabel(selectedDate)}</Text>
            <Pressable onPress={() => shiftDate(1)} hitSlop={10}><Text style={styles.dateNavArrow}>›</Text></Pressable>
          </View>
        )}

        <ScrollView ref={scrollRef} contentContainerStyle={{ paddingBottom: 32 }}>

          {noRoutes ? (
            // A day this event doesn't run — everything else (participation,
            // roster, invite, plan, creator controls) is hidden; only this shows.
            <View style={styles.noRoutesBox}>
              <Text style={styles.noRoutesText}>There are no routes for this day.</Text>
              <Text style={styles.noRoutesSub}>Contact the owner to make a change.</Text>
            </View>
          ) : (
          <>
          {mine && (() => {
            // One quiet line PER DIRECTION under the bold what-I-do line:
            // "Drop-off · leave after 7:15 AM · can drive (1 seat)" /
            // "Pick-up · home by 4:30 PM · dropped at …".
            const seats = `(${mine.seats} seat${mine.seats === 1 ? '' : 's'})`;
            const thereLine = mine.join_outbound
              ? ['Drop-off', mine.out_earliest_leave ? `leave after ${hhmm(mine.out_earliest_leave)}` : null,
                 mine.can_drive_out ? `can drive ${seats}` : null].filter(Boolean).join(' · ')
              : null;
            const pickupAt = mine.ret_leave_at ?? event.ret_leave_at;
            const backLine = mine.join_return
              ? [`Pick-up${pickupAt ? ` at ${hhmm(pickupAt)}` : ''}`,
                 mine.ret_home_by ? `home by ${hhmm(mine.ret_home_by)}` : null,
                 mine.can_drive_ret ? `can drive ${seats}` : null,
                 mine.ret_destination
                   ? `dropped at ${(mine.ret_destination.label ?? '').split(',')[0] || 'a different address'}`
                   : null].filter(Boolean).join(' · ')
              : null;
            return (
              // Boxless, main-screen-style row under its own subtitle: my
              // avatar in a circle, my plan (wrapping, never truncated),
              // Edit/Leave as right-side links.
              <>
              <Text style={styles.sectionLabel}>Your plan</Text>
              <View style={styles.mineRow}>
                <View style={styles.mineLogo}>
                  <PersonAvatar p={mine} isMe />
                </View>
                <View style={{ flex: 1 }}>
                  <Text style={styles.mineLine}>{participantLegsLine(mine)}</Text>
                  {thereLine && <Text style={styles.mineSub}>{thereLine}</Text>}
                  {backLine && <Text style={styles.mineSub}>{backLine}</Text>}
                </View>
                <View style={{ flexDirection: 'row', gap: 14 }}>
                  <Pressable onPress={onEditMine}><Text style={styles.linkText}>Edit</Text></Pressable>
                  {!isCreator && (
                    <Pressable onPress={confirmLeave}><Text style={styles.dangerText}>Leave</Text></Pressable>
                  )}
                </View>
              </View>
              </>
            );
          })()}

          {isPastOccurrence && (
            <View style={styles.doneBanner}>
              <Text style={styles.doneBannerText}>✓ This ride is done — view only</Text>
            </View>
          )}

          <ProposedAssignmentSection
            destEmoji={eventEmoji(event)}
            outbound={outboundLeg}
            returnLeg={returnLeg}
            meId={meId}
            respondingId={respondingId}
            onRespond={respond}
            twoWay={event.two_way}
            onVolunteer={mine && !isPastOccurrence ? volunteer : null}
            // A small "Request to join" shows inside each leg I'm not in — see
            // ProposedAssignmentView. Only for an existing participant (re-enabling
            // a leg); a past leg is read-only.
            onRequestJoin={mine ? openJoin : null}
            pendingJoinLegs={myPendingJoins.map((j) => j.leg)}
            // My own pending ask renders directly beneath the leg it's about.
            renderPendingJoin={(leg) => {
              if (isPastOccurrence) return null;
              const req = myPendingJoins.find((j) => j.leg === leg);
              return req ? <MyRequestCard request={req} eventId={event.id} meId={meId} /> : null;
            }}
            // "Waiting for a driver" map pins: each waiting family's home plus
            // the destination (same synthetic-Trip trick GroupEventPreview uses
            // for its homes map — dummy windows, CarpoolMap only plots pins).
            makeWaitingTrips={(leg, owners) => {
              const anchor = leg === 'outbound' ? event.out_arrive_by : (event.ret_leave_at ?? event.out_arrive_by);
              const window = { earliest: anchor, latest: anchor };
              return owners.flatMap((o) => {
                const p = event.participants.find((pp) => pp.owner === o);
                if (!p) return [];
                return [{
                  // Use the REAL username (not 'You') so the map resolves my
                  // profile photo/avatar by username; `meId` still labels the
                  // pin "You". Passing 'You' broke that lookup → gray "Y".
                  id: p.id,
                  family: p.username ?? 'Someone',
                  role: 'rider' as Role,
                  origin: p.origin,
                  destination: event.destination,
                  pickup: window,
                  arrival: window,
                  seats: p.seats,
                  party_size: p.party_size ?? 1,
                }];
              });
            }}
            // Each leg grays out at ITS OWN time (getting there before heading
            // home) — not only once the whole occurrence is over.
            readOnlyOutbound={outboundPast}
            readOnlyReturn={returnPast}
            // Green "+ Request to drive ›" inside the car I ride in — opens the
            // bottom sheet (route preview + just-today/from-now-on + send).
            onRequestDrive={(leg) => void openDrivePreview(leg)}
            drivePendingLegs={(event.drive_requests ?? [])
              .filter((d) => d.requester_owner === meId)
              .map((d) => d.leg as 'outbound' | 'return')}
            onCancelDrive={(leg) => void cancelMyDriveRequest(leg)}
            // Manual opt-in: "ride with them instead" pins me to that car and
            // re-solves; the pinned car shows "you chose this" + a way back.
            onHopCar={mine && !isPastOccurrence ? hopCar : null}
            pinTargetOutbound={myPinFor('outbound')?.target ?? null}
            pinTargetReturn={myPinFor('return')?.target ?? null}
            onUnpin={(leg) => void unpinLeg(leg)}
          />

          {/* Join requests waiting on MY approval (I'm the affected driver, or
              the event creator). Each shows the would-be route; approving
              re-solves and adds them. Opening from a request card auto-scrolls to
              the one on the matching leg (see initialLeg). */}
          {!isPastOccurrence && joinsToApprove.map((j) => (
            <View
              key={j.id}
              onLayout={j.leg === initialLeg && !didAutoScroll.current ? (e) => {
                // Debounced: the maps ABOVE this card load async and push it down,
                // so scroll ~350ms after the LAST layout change (using the latest
                // measured y) instead of immediately — otherwise it lands too high.
                const y = e.nativeEvent.layout.y;
                if (scrollSettleTimer.current) clearTimeout(scrollSettleTimer.current);
                scrollSettleTimer.current = setTimeout(() => {
                  didAutoScroll.current = true;
                  scrollRef.current?.scrollTo({ y: Math.max(0, y - 12), animated: true });
                }, 350);
              } : undefined}
            >
              <ApprovalCard
                request={j}
                eventId={event.id}
                meId={meId}
                busy={joinBusy}
                onRespond={respondJoin}
              />
            </View>
          ))}

          {/* Drive-switch requests waiting on MY yes — collapsible new route +
              No/Accept, same as the main screen. */}
          {!isPastOccurrence && drivesToApprove.map((d) => (
            <DriveApprovalCard
              key={d.id}
              request={d}
              eventId={event.id}
              meId={meId}
              busy={joinBusy}
              onRespond={respondDrive}
            />
          ))}

          {(() => {
            const joined = event.participants.filter((p) => p.status === 'joined');
            return (
              <>
                {/* Its own subsection: heading, then one glanceable row —
                    overlapping avatars + the count. Tapping expands the full
                    roster (with 10+ families the open list was a wall). */}
                <Text style={styles.sectionLabel}>Families</Text>
                <Pressable onPress={() => setPeopleOpen((v) => !v)} style={styles.peopleHeader}>
                  <View style={{ flexDirection: 'row' }}>
                    {joined.slice(0, 5).map((p, i) => (
                      <View key={p.id} style={[styles.avatarStackItem, i > 0 && { marginLeft: -12 }]}>
                        <PersonAvatar p={p} isMe={p.owner === meId} />
                      </View>
                    ))}
                  </View>
                  <Text style={styles.peopleCount}>
                    {joined.length} famil{joined.length === 1 ? 'y' : 'ies'}
                  </Text>
                  <Text style={styles.peopleChevron}>{peopleOpen ? '▴' : '▾'}</Text>
                </Pressable>
                {peopleOpen && (
                  <View style={styles.peopleCard}>
                    {joined.map((p, i) => (
                      <View key={p.id} style={[styles.pRow, i > 0 && styles.pRowDivider]}>
                        <PersonAvatar p={p} isMe={p.owner === meId} />
                        <View style={{ flex: 1 }}>
                          <Text style={styles.pName} numberOfLines={1}>
                            {p.owner === meId ? 'You' : p.username ?? 'Someone'}
                          </Text>
                          <Text style={styles.pMeta} numberOfLines={1}>{participantLine(p)}</Text>
                        </View>
                      </View>
                    ))}
                  </View>
                )}
              </>
            );
          })()}

          {/* Invite code — a clean azure card: the code big, with Copy / Share
              pills. Collapsed by default so it doesn't compete with the plan. */}
          <Pressable onPress={() => setCodeOpen((v) => !v)} style={styles.codeToggle}>
            <Text style={styles.codeToggleText}>🔑 Invite others {codeOpen ? '▴' : '▾'}</Text>
          </Pressable>
          {codeOpen && (
            <View style={styles.inviteCard}>
              <Text style={styles.inviteLabel}>Share this code</Text>
              <Text style={styles.inviteCode}>{event.invite_code}</Text>
              <View style={styles.inviteBtnRow}>
                <Pressable onPress={copyCode} style={styles.invitePill}>
                  <Text style={styles.invitePillText}>{copied ? 'Copied ✓' : 'Copy'}</Text>
                </Pressable>
                <Pressable onPress={share} style={[styles.invitePill, styles.invitePillPrimary]}>
                  <Text style={[styles.invitePillText, styles.invitePillTextPrimary]}>Share ›</Text>
                </Pressable>
              </View>
            </View>
          )}

          {isCreator && (
            <Pressable onPress={() => setEditEventOpen(true)} style={styles.editEventBtn}>
              <Text style={styles.editEventBtnText}>✎ Edit event details</Text>
            </Pressable>
          )}

          {isCreator && onDelete && (
            <Pressable onPress={confirmDelete} style={styles.deleteBtn}>
              <Text style={styles.deleteBtnText}>Delete this event</Text>
            </Pressable>
          )}
          </>
          )}
        </ScrollView>
      </View>

      {/* The occurrence calendar DROPS DOWN from the top as a rounded white
          sheet over a dim scrim — the screen behind (tab bar included) stays
          visible underneath, just dimmed. */}
      {calendarOpen && mine && (
        // "fade", not "slide" — a transparent modal slides up from the BOTTOM,
        // which would fight the sheet's dropping-from-the-top read.
        <Modal visible transparent animationType="fade" onRequestClose={() => setCalendarOpen(false)}>
          <View style={styles.calBackdropWrap}>
            <View style={styles.calSheet}>
            <View style={styles.calHeaderRow}>
              <View style={styles.calHeaderLogo}>
                <Text style={{ fontSize: 20 }}>{eventEmoji(event)}</Text>
              </View>
              <View style={{ flex: 1 }}>
                <Text style={styles.calHeaderTitle} numberOfLines={1}>{eventPlaceName(event)}</Text>
                <Text style={styles.calHeaderSub} numberOfLines={1}>Availability</Text>
              </View>
              <Pressable onPress={() => setCalendarOpen(false)} hitSlop={10}>
                <Text style={styles.close}>Close</Text>
              </Pressable>
            </View>
            <ScrollView contentContainerStyle={{ paddingBottom: 40 }} showsVerticalScrollIndicator={false}>
              <Text style={styles.calTopHint}>Tap a day to see the group · double-tap to change your own</Text>
              <MonthGrid
                dotsForDate={dotsFor}
                isDayEnabled={occursOn}
                selectedDate={calDay}
                onPressDay={(date) => {
                  const iso = isoDate(date);
                  const now = Date.now();
                  const last = lastCalTap.current;
                  if (last && last.iso === iso && now - last.t < 350) {
                    // Double tap → open the change sheet.
                    lastCalTap.current = null;
                    openDayAction(date);
                  } else {
                    // Single tap → show the group's availability for that day.
                    lastCalTap.current = { iso, t: now };
                    setCalDay(date);
                  }
                }}
              />
              {/* Friendly legend chips (the bare colored-dot list read as a
                  confusing color code). */}
              <View style={styles.legendRow}>
                {([['Can drive', DOT.yes], ['Not sure', DOT.unsure], ["Can't drive", DOT.no], ['Skipping', DOT.skip]] as const).map(([label, color]) => (
                  <View key={label} style={styles.legendChip}>
                    <View style={[styles.legendDot, { backgroundColor: color }]} />
                    <Text style={styles.legendChipText}>{label}</Text>
                  </View>
                ))}
              </View>

              {/* Group availability for the tapped day. */}
              {calDay && (() => {
                const iso = isoDate(calDay);
                const rows = dayParticipation(iso);
                return (
                  <View style={styles.calListWrap}>
                    <Text style={styles.calListTitle}>
                      {calDay.toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric' })}
                    </Text>
                    {rows.length === 0 ? (
                      <Text style={styles.mineSub}>Nobody's riding or driving this day yet.</Text>
                    ) : rows.map((r) => (
                      <View key={r.owner} style={[styles.calMemberRow, r.isMe && styles.calMemberRowMe, !r.available && styles.calMemberRowOff]}>
                        {r.photo ? (
                          <Image source={{ uri: `data:image/jpeg;base64,${r.photo}` }} style={styles.calAvatar} />
                        ) : (
                          <View style={styles.calAvatarEmoji}><Text style={{ fontSize: 18 }}>{r.avatar || '🧑'}</Text></View>
                        )}
                        <View style={{ flex: 1 }}>
                          <Text style={[styles.calMemberName, r.isMe && styles.calMemberNameMe]} numberOfLines={1}>
                            {r.isMe ? 'You' : r.username ?? 'Someone'}
                          </Text>
                          <Text style={styles.calMemberStatus} numberOfLines={1}>
                            {r.available
                              ? [r.canDrive ? '🚗 Available to drive' : null, r.riding ? '🧍 Riding' : null].filter(Boolean).join('   ')
                              : 'Not available'}
                          </Text>
                        </View>
                      </View>
                    ))}
                    <Text style={styles.calHint}>Double-tap the day to change your own availability.</Text>
                  </View>
                );
              })()}
            </ScrollView>
            </View>
            {/* Tapping the dimmed remainder below the sheet closes it. */}
            <Pressable style={{ flex: 1 }} onPress={() => setCalendarOpen(false)} />
          </View>
        </Modal>
      )}

      {/* Per-leg "Request to join": collect your ride time / party size /
          can-drive (prefilled), show the current route, and on submit re-solve
          the best route including you. */}
      {joinLeg && (
        <Modal visible animationType="slide" onRequestClose={() => setJoinLeg(null)}>
          <View style={styles.screen}>
            <View style={styles.handleRow}>
              <Text style={styles.title} numberOfLines={1}>
                Join the {joinLeg === 'outbound' ? 'drop-off' : 'pick-up'}
              </Text>
              <Pressable onPress={() => setJoinLeg(null)} hitSlop={10}>
                <Text style={styles.close}>Close</Text>
              </Pressable>
            </View>
            <ScrollView contentContainerStyle={{ paddingBottom: 32 }} keyboardShouldPersistTaps="handled">
              <View style={styles.summaryCard}>
                <Text style={styles.summaryPlace} numberOfLines={1}>{eventEmoji(event)} {eventPlaceName(event)}</Text>
                <Text style={styles.summaryLine}>
                  {joinLeg === 'outbound'
                    ? `There by ${hhmm(event.out_arrive_by)}`
                    : event.ret_leave_at ? `Departure at ${hhmm(event.ret_leave_at)}` : ''}
                </Text>
              </View>

              <View style={{ marginTop: 14 }}>
                <TimeField
                  label={joinLeg === 'outbound' ? 'Earliest you can leave home' : 'Be home by'}
                  value={joinTime}
                  onChange={setJoinTime}
                />
              </View>

              <Text style={[styles.label, { marginTop: 14 }]}>How many riders (your family)</Text>
              <TextInput
                style={styles.numInput}
                keyboardType="number-pad"
                value={joinParty}
                onChangeText={setJoinParty}
                maxLength={2}
              />

              <View style={{ marginTop: 14 }}>
                <ToggleRow
                  label={joinLeg === 'outbound' ? 'I can drive there' : 'I can drive back'}
                  sub="The app may assign you as the driver if it's the best fit"
                  value={joinCanDrive}
                  onChange={setJoinCanDrive}
                />
              </View>
              {/* Only meaningful if they might drive — how many OTHERS they
                  could take, which is a different number from their own party. */}
              {joinCanDrive && (
                <>
                  <Text style={[styles.label, { marginTop: 14 }]}>Seats available for others</Text>
                  <TextInput
                    style={styles.numInput}
                    keyboardType="number-pad"
                    value={joinSeats}
                    onChangeText={setJoinSeats}
                    maxLength={2}
                  />
                </>
              )}

              <Text style={styles.sectionLabel}>Route if you join</Text>
              {iWouldDriveJoin && (
                <View style={styles.wouldDriveNote}>
                  <Text style={styles.wouldDriveText}>
                    🚗 Heads up: the best plan has YOU driving this leg
                    {joinPreviewCp!.riders.length ? ` (${joinPreviewCp!.riders.length} riding along)` : ''}. You'll be asked to confirm.
                  </Text>
                </View>
              )}
              {joinPreviewCp ? (
                <>
                  <View style={styles.joinMapWrap}>
                    <CarpoolMap
                      trips={[joinPreviewCp.driver, ...joinPreviewCp.riders]}
                      carpools={[joinPreviewCp]}
                      meId={meId}
                      selectedId={null}
                      onSelect={() => {}}
                      height={180}
                      destEmoji={eventEmoji(event)}
                    />
                  </View>
                  <Timeline timeline={joinPreviewCp.timeline} destEmoji={eventEmoji(event)} />
                </>
              ) : joinPreviewLoading ? (
                <Text style={styles.joinNote}>Working out the best route…</Text>
              ) : (
                <Text style={styles.joinNote}>
                  With these inputs nobody could carry you on this leg. Try an earlier
                  time or offer to drive.
                </Text>
              )}

              <Pressable
                onPress={requestToJoin}
                disabled={joinBusy}
                style={[styles.joinBtn, joinBusy && { opacity: 0.6 }]}
              >
                <Text style={styles.joinBtnText}>
                  {joinBusy ? 'Recalculating…' : iWouldDriveJoin ? 'Join & drive this leg' : 'Join & recalculate route'}
                </Text>
              </Pressable>
            </ScrollView>
          </View>
          {/* The confirm MUST render inside this Modal. A <Modal> opened as a
              SIBLING of an already-open <Modal> doesn't reliably surface above
              it (notably on Android) — which is why the "you'd be the driver"
              confirm silently never appeared and tapping Join looked dead. */}
          <ConfirmSheet config={confirm} onClose={() => setConfirm(null)} />
        </Modal>
      )}

      {editEventOpen && (
        <EventEditModal
          event={event}
          meId={meId}
          onSaved={(ge) => { onEventChanged?.(ge); void refreshAssignments(); }}
          onClose={() => setEditEventOpen(false)}
        />
      )}

      {/* "Request to drive this leg" — a bottom sheet with the new route +
          itinerary should the driver accept, a just-this-day / from-now-on
          choice, and the request button at the very bottom. */}
      {drivePreviewLeg && (
        <Modal visible transparent animationType="slide" onRequestClose={() => setDrivePreviewLeg(null)}>
          <Pressable style={styles.dayBackdrop} onPress={() => setDrivePreviewLeg(null)}>
            <Pressable style={styles.dayCard} onPress={() => {}}>
              <ScrollView contentContainerStyle={{ paddingBottom: 12 }}>
                <View style={styles.dayTitleRow}>
                  <Text style={styles.dayTitle}>
                    Drive {drivePreviewLeg === 'outbound' ? 'there' : 'back'} instead?
                  </Text>
                  <Pressable onPress={() => setDrivePreviewLeg(null)} hitSlop={10}>
                    <Text style={styles.linkText}>Cancel</Text>
                  </Pressable>
                </View>
                <Text style={styles.mineSub}>The route if the current driver hands you the wheel:</Text>
                {drivePreviewCp ? (
                  <>
                    <View style={styles.joinMapWrap}>
                      <CarpoolMap
                        trips={[drivePreviewCp.driver, ...drivePreviewCp.riders]}
                        carpools={[drivePreviewCp]}
                        meId={meId}
                        selectedId={null}
                        onSelect={() => {}}
                        height={200}
                        destEmoji={eventEmoji(event)}
                      />
                    </View>
                    <Timeline
                      timeline={drivePreviewCp.timeline}
                      highlightStop={(label) => /(^|\b)You\b/.test(label) || (!!mine?.username && label.includes(mine.username))}
                      destEmoji={eventEmoji(event)}
                    />
                  </>
                ) : (
                  <Text style={styles.mineSub}>{drivePreviewBusy ? 'Working out the route…' : "Couldn't build a route for you driving this leg."}</Text>
                )}

                {/* One day, or the new default? */}
                <Text style={[styles.dayQ, { marginTop: 12 }]}>How long would you drive for?</Text>
                <View style={{ flexDirection: 'row', gap: 8 }}>
                  <Pressable
                    style={[styles.dayChipBtn, !driveFromNowOn && styles.dayChipBtnOn]}
                    onPress={() => setDriveFromNowOn(false)}
                  >
                    <Text style={[styles.dayChipText, !driveFromNowOn && styles.dayChipTextOn]}>
                      Just {dateNavLabel(selectedDate).toLowerCase()}
                    </Text>
                  </Pressable>
                  <Pressable
                    style={[styles.dayChipBtn, driveFromNowOn && styles.dayChipBtnOn]}
                    onPress={() => setDriveFromNowOn(true)}
                  >
                    <Text style={[styles.dayChipText, driveFromNowOn && styles.dayChipTextOn]}>
                      From now on
                    </Text>
                  </Pressable>
                </View>

                <Pressable
                  style={[styles.driveAskBtn, driveReqBusy && { opacity: 0.6 }]}
                  disabled={driveReqBusy}
                  onPress={() => void sendDriveRequest(drivePreviewLeg)}
                >
                  <Text style={styles.driveAskBtnText}>
                    {driveReqBusy ? 'Sending…' : 'Send request ›'}
                  </Text>
                </Pressable>
              </ScrollView>
            </Pressable>
          </Pressable>
        </Modal>
      )}

      {dayAction && (
        <Modal visible transparent animationType="fade" onRequestClose={() => setDayAction(null)}>
          <KeyboardAvoidingView
            style={{ flex: 1 }}
            behavior={Platform.OS === 'ios' ? 'padding' : undefined}
          >
            {/* A BOTTOM sheet (not a centered floating card) — only the top
                edge moves when the keyboard opens, so a tap on a text field
                can't land "outside" the card mid-touch the way a centered,
                keyboard-recentering card could. That recentering-under-your-
                finger race is the most likely cause of taps on the number
                fields dismissing the whole sheet instead of focusing it. */}
            <Pressable style={styles.dayBackdrop} onPress={() => setDayAction(null)}>
              <Pressable style={styles.dayCard} onPress={() => {}}>
                <ScrollView keyboardShouldPersistTaps="always" contentContainerStyle={{ paddingBottom: 8 }}>
                  <View style={styles.dayTitleRow}>
                    <Text style={styles.dayTitle}>{dayAction.label}</Text>
                    <Pressable
                      onPress={() => {
                        // Interactive controls save as they're tapped; the
                        // TIME fields persist here on Done (saving a
                        // half-typed time per keystroke would spam the API).
                        if (dayTimesTouched && !daySkipped) {
                          runDayAction(() => setAvailability(
                            meId, event.id, dayAction.iso, 'outbound', dayDriveOut ?? 'unsure', dayExtras(),
                          ));
                        }
                        setDayAction(null);
                      }}
                      hitSlop={10}
                    >
                      <Text style={styles.linkText}>Done</Text>
                    </Pressable>
                  </View>

                  {/* Same idiom as the weekly planner — segmented controls and
                      −/＋ steppers, one block per direction, every change
                      saved as it's made (no per-row Save buttons). */}
                  <Segmented<'go' | 'skip'>
                    options={[{ v: 'go', label: 'Going' }, { v: 'skip', label: 'Skip' }]}
                    value={daySkipped ? 'skip' : 'go'}
                    clearable={false}
                    onChange={(v) => {
                      if (v === 'go' && daySkipped) {
                        runDayAction(async () => {
                          for (const x of mySkips.filter((s) => s.occ_date === dayAction.iso)) {
                            await unskipOccurrence(meId, event.id, dayAction.iso, x.leg);
                          }
                        });
                      } else if (v === 'skip' && !daySkipped) {
                        runDayAction(
                          () => skipOccurrence(meId, event.id, dayAction.iso, event.two_way ? dayRideLeg : 'outbound'),
                        );
                      }
                    }}
                  />

                  {!daySkipped && event.two_way && (
                    <View style={{ marginTop: 10 }}>
                      <Segmented<'both' | 'outbound' | 'return'>
                        options={[
                          { v: 'both', label: 'Both ways' }, { v: 'outbound', label: 'Drop-off' },
                          { v: 'return', label: 'Pick-up' },
                        ]}
                        value={dayRideLeg}
                        clearable={false}
                        onChange={(v) => {
                          if (!v) return;
                          setDayRideLeg(v);
                          runDayAction(() => setAvailability(
                            meId, event.id, dayAction.iso, 'outbound', dayDriveOut ?? 'unsure',
                            dayExtras({ rideLeg: v }),
                          ));
                        }}
                      />
                    </View>
                  )}

                  {!daySkipped && (
                    <>
                      <View style={{ marginTop: 14 }}>
                        <StepRow
                          label="Riders" value={dayRideCount} min={1} max={8}
                          onChange={(v) => {
                            setDayRideCount(v);
                            runDayAction(() => setAvailability(
                              meId, event.id, dayAction.iso, 'outbound', dayDriveOut ?? 'unsure',
                              dayExtras({ rideCount: v }),
                            ));
                          }}
                        />
                      </View>

                      <View style={styles.daySep} />
                      <Text style={styles.dayQ}>Can you drive the drop-off?</Text>
                      <Segmented<'yes' | 'no' | 'unsure'>
                        options={[{ v: 'yes', label: 'Yes' }, { v: 'no', label: 'No' }, { v: 'unsure', label: 'Not sure' }]}
                        value={dayDriveOut}
                        clearable={false}
                        onChange={(v) => {
                          if (!v) return;
                          setDayDriveOut(v);
                          runDayAction(() => setAvailability(
                            meId, event.id, dayAction.iso, 'outbound', v, dayExtras(),
                          ));
                        }}
                      />
                      {dayDriveOut === 'yes' && (
                        <View style={{ marginTop: 10 }}>
                          <StepRow
                            label="Open seats" value={daySeatsOfferedOut} min={0} max={8}
                            onChange={(v) => {
                              setDaySeatsOfferedOut(v);
                              runDayAction(() => setAvailability(
                                meId, event.id, dayAction.iso, 'outbound', 'yes',
                                dayExtras({ seatsOffered: v }),
                              ));
                            }}
                          />
                        </View>
                      )}
                      {(dayRideLeg === 'both' || dayRideLeg === 'outbound') && (
                        <View style={{ marginTop: 12 }}>
                          <Text style={styles.dayQ}>Earliest you can leave</Text>
                          <TimeField
                            label="" value={dayOutTime}
                            onChange={(t) => { setDayOutTime(t); setDayTimesTouched(true); }}
                          />
                        </View>
                      )}

                      {event.two_way && (
                        <>
                          <View style={styles.daySep} />
                          <Text style={styles.dayQ}>Can you drive the pick-up?</Text>
                          <Segmented<'yes' | 'no' | 'unsure'>
                            options={[{ v: 'yes', label: 'Yes' }, { v: 'no', label: 'No' }, { v: 'unsure', label: 'Not sure' }]}
                            value={dayDriveRet}
                            clearable={false}
                            onChange={(v) => {
                              if (!v) return;
                              setDayDriveRet(v);
                              runDayAction(() => setAvailability(
                                meId, event.id, dayAction.iso, 'return', v, dayExtras(),
                              ));
                            }}
                          />
                          {dayDriveRet === 'yes' && (
                            <View style={{ marginTop: 10 }}>
                              <StepRow
                                label="Open seats" value={daySeatsOfferedRet} min={0} max={8}
                                onChange={(v) => {
                                  setDaySeatsOfferedRet(v);
                                  runDayAction(() => setAvailability(
                                    meId, event.id, dayAction.iso, 'return', 'yes',
                                    dayExtras({ seatsOfferedRet: v }),
                                  ));
                                }}
                              />
                            </View>
                          )}
                          {(dayRideLeg === 'both' || dayRideLeg === 'return') && (
                            <View style={{ marginTop: 12 }}>
                              <Text style={styles.dayQ}>Pick-up time</Text>
                              <TimeField
                                label="" value={dayRetTime}
                                onChange={(t) => { setDayRetTime(t); setDayTimesTouched(true); }}
                              />
                            </View>
                          )}
                        </>
                      )}
                    </>
                  )}
                  {(hasAnyAnswer || daySkipped) && (
                    <Pressable
                      disabled={dayBusy}
                      style={[styles.dayActionBtn, { marginTop: 14 }]}
                      onPress={() => runDayAction(async () => {
                        // "Clear ALL answers" — the skip AND both drive/ride
                        // answers, not just one half.
                        for (const x of mySkips.filter((s) => s.occ_date === dayAction.iso)) {
                          await unskipOccurrence(meId, event.id, dayAction.iso, x.leg);
                        }
                        if (hasAnyAnswer) await clearAvailability(meId, event.id, dayAction.iso);
                        setDayDriveOut(null);
                        setDayDriveRet(null);
                      }, true)}
                    >
                      <Text style={styles.dayActionText}>Clear all answers</Text>
                    </Pressable>
                  )}
                </ScrollView>
              </Pressable>
            </Pressable>
          </KeyboardAvoidingView>
        </Modal>
      )}

      {/* Only when the join form ISN'T open — that modal renders its own (see
          above), and two live ConfirmSheet modals at once fight each other. */}
      {!joinLeg && <ConfirmSheet config={confirm} onClose={() => setConfirm(null)} />}
    </Modal>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: '#fff', paddingHorizontal: 16, paddingTop: 40 },
  // A simple title + Close row — used by the calendar and join sub-modals.
  handleRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 },
  title: { fontSize: 18, fontWeight: '800', color: '#111', flex: 1, marginRight: 12 },
  // Main header: emoji-logo tile + name/meta + calendar + close.
  detailHeader: { flexDirection: 'row', alignItems: 'center', gap: 12, marginBottom: 14 },
  detailLogo: {
    width: 44, height: 44, borderRadius: 14, backgroundColor: '#eff6ff',
    alignItems: 'center', justifyContent: 'center',
  },
  detailLogoEmoji: { fontSize: 24 },
  detailTitle: { fontSize: 20, fontWeight: '800', color: '#0f172a' },
  detailMeta: { fontSize: 13, color: '#64748b', fontWeight: '600', marginTop: 1 },
  // Azure→white wash bleeding from the very top down through the title (it
  // bleeds past the screen's horizontal padding to the device edges).
  headerFade: { position: 'absolute', top: 0, left: -16, right: -16, height: 124 },
  close: { fontSize: 15, color: '#4A90E2', fontWeight: '600' },
  // Participants — avatar rows in one soft card.
  peopleCard: {
    backgroundColor: '#fff', borderRadius: 18, borderWidth: 1, borderColor: '#e2e8f0',
    paddingHorizontal: 12,
  },
  pRow: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingVertical: 11 },
  pRowDivider: { borderTopWidth: 1, borderTopColor: '#f1f5f9' },
  pAvatar: { width: 38, height: 38, borderRadius: 19, alignItems: 'center', justifyContent: 'center' },
  pAvatarEmoji: { backgroundColor: '#eaf2fe' },
  pAvatarInitial: { color: '#fff', fontSize: 16, fontWeight: '800' },
  pName: { fontSize: 14.5, color: '#0f172a', fontWeight: '700' },
  pMeta: { fontSize: 12.5, color: '#64748b', marginTop: 1 },
  // Invite code card.
  inviteCard: {
    marginTop: 4, backgroundColor: '#fff', borderRadius: 18, padding: 16,
    borderWidth: 1, borderColor: '#e2e8f0',
  },
  inviteLabel: { fontSize: 13, color: '#64748b', fontWeight: '700' },
  inviteCode: { fontSize: 26, letterSpacing: 5, color: '#1e3a8a', fontWeight: '800', marginTop: 6 },
  inviteBtnRow: { flexDirection: 'row', gap: 10, marginTop: 12 },
  invitePill: {
    flex: 1, alignItems: 'center', paddingVertical: 10, borderRadius: 12,
    backgroundColor: '#fff', borderWidth: 1, borderColor: '#bcd6fb',
  },
  invitePillPrimary: { backgroundColor: '#dbe8fb', borderColor: '#c4dbf8' },
  invitePillText: { fontSize: 14, color: '#4A90E2', fontWeight: '700' },
  invitePillTextPrimary: { color: '#2F6FD6' },
  calendarIcon: { fontSize: 18 },
  // A soft pill around the date stepper instead of bare arrows — reads as one
  // cohesive control and gives the header room to breathe.
  dateNavRow: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between',
    alignSelf: 'center', gap: 20, marginBottom: 16,
    backgroundColor: '#f8fafc', borderRadius: 999, paddingHorizontal: 8, paddingVertical: 4,
    borderWidth: 1, borderColor: '#e2e8f0',
  },
  dateNavArrow: { fontSize: 22, color: '#4A90E2', fontWeight: '800', paddingHorizontal: 10 },
  dateNavLabel: { fontSize: 15, color: '#0f172a', fontWeight: '800', minWidth: 96, textAlign: 'center' },
  // Recurring events: week-of + tappable day bubbles (mirrors the weekly planner).
  weekNav: { marginBottom: 14 },
  weekNavTop: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 12, marginBottom: 8 },
  weekNavLabel: { fontSize: 14, color: '#2F6FD6', fontWeight: '800', minWidth: 130, textAlign: 'center' },
  dayBubbles: { flexDirection: 'row' },
  dayBubble: {
    flex: 1, marginHorizontal: 3, paddingVertical: 8, borderRadius: 14, alignItems: 'center',
    backgroundColor: '#eef1f6',
  },
  dayBubbleOn: { backgroundColor: '#4A90E2' },
  dayBubbleDow: { fontSize: 12, color: '#64748b', fontWeight: '700' },
  dayBubbleNum: { fontSize: 16, color: '#0f172a', fontWeight: '800', marginTop: 1 },
  dayBubbleTextOn: { color: '#fff' },
  codeToggle: { alignItems: 'center', paddingVertical: 12, marginTop: 20 },
  codeToggleText: { fontSize: 13, color: '#4A90E2', fontWeight: '700' },
  summaryCard: { backgroundColor: '#f8fafc', borderRadius: 16, padding: 14, borderWidth: 1, borderColor: '#e2e8f0' },
  // My participation — a boxless row (avatar circle + two lines + links),
  // matching the main screen's Life360 row pattern.
  mineRow: {
    flexDirection: 'row', alignItems: 'center', gap: 12, marginTop: 12,
    paddingVertical: 4,
  },
  mineLogo: {
    width: 46, height: 46, borderRadius: 23, backgroundColor: '#eaf2fe',
    alignItems: 'center', justifyContent: 'center',
  },
  summaryPlace: { fontSize: 16, fontWeight: '800', color: '#0f172a' },
  summaryLine: { fontSize: 14, color: '#334155', marginTop: 4 },
  linkText: { fontSize: 14, color: '#4A90E2', fontWeight: '700' },
  dangerText: { fontSize: 14, color: '#dc2626', fontWeight: '700' },
  // Detail-screen subtitles — the quieter SUBHEAD_SM (slate, 15), subordinate
  // to the screen's own 20pt title, with consistent breathing room.
  sectionLabel: {
    ...SUBHEAD_SM,
    marginTop: 24, marginBottom: 8,
  },
  // The collapsed families row (under its "Families" heading): avatar stack ·
  // quiet count · chevron.
  peopleHeader: { flexDirection: 'row', alignItems: 'center', gap: 12, marginBottom: 6 },
  avatarStackItem: { borderWidth: 2, borderColor: '#fff', borderRadius: 21 },
  peopleCount: { flex: 1, fontSize: 14, color: '#64748b', fontWeight: '600' },
  peopleChevron: { fontSize: 14, color: '#94a3b8', fontWeight: '700' },
  mineLine: { fontSize: 16, color: '#0f172a', fontWeight: '800' },
  mineSub: { fontSize: 13, color: '#64748b', marginTop: 2, lineHeight: 18 },
  doneBanner: {
    marginTop: 14, backgroundColor: '#f1f5f9', borderRadius: 12, paddingVertical: 10, paddingHorizontal: 14,
    alignItems: 'center',
  },
  doneBannerText: { fontSize: 14, color: '#64748b', fontWeight: '700' },
  label: { fontSize: 13, color: '#334155', fontWeight: '700', marginBottom: 4 },
  numInput: {
    borderWidth: 1, borderColor: '#e2e8f0', borderRadius: 10, paddingHorizontal: 12, paddingVertical: 10,
    fontSize: 15, color: '#0f172a', width: 80,
  },
  noRoutesBox: {
    marginTop: 16, backgroundColor: '#f8fafc', borderRadius: 16, padding: 18, alignItems: 'center',
    borderWidth: 1, borderColor: '#e2e8f0',
  },
  noRoutesText: { fontSize: 15, color: '#334155', fontWeight: '800' },
  noRoutesSub: { fontSize: 13, color: '#64748b', marginTop: 4 },
  driveAskBtn: { marginTop: 12, backgroundColor: '#dbeafe', borderRadius: 10, paddingVertical: 12, alignItems: 'center' },
  driveAskBtnText: { color: '#2F6FD6', fontSize: 14, fontWeight: '800' },
  joinMapWrap: { borderRadius: 12, overflow: 'hidden', marginBottom: 8 },
  joinNote: { fontSize: 13, color: '#64748b', marginTop: 10, lineHeight: 19 },
  wouldDriveNote: {
    backgroundColor: '#eff6ff', borderRadius: 10, padding: 10, marginTop: 8,
    borderWidth: 1, borderColor: '#bfdbfe',
  },
  wouldDriveText: { fontSize: 13, color: '#1e3a8a', fontWeight: '700', lineHeight: 18 },
  joinBtn: { backgroundColor: '#e6effc', borderRadius: 14, paddingVertical: 14, alignItems: 'center', marginTop: 20 },
  joinBtnText: { color: '#2F6FD6', fontSize: 15, fontWeight: '700' },
  // The calendar top-sheet: a white card dropping down from the top with
  // rounded BOTTOM corners; the dimmed remainder (tab bar included) shows
  // through beneath and closes it on tap.
  calBackdropWrap: { flex: 1, backgroundColor: 'rgba(15,23,42,0.40)' },
  // A FIXED height (not maxHeight) so the sheet's bottom edge lands at the
  // same clean spot every time, with generous inner bottom padding — content
  // ending mid-row right on the curve read as "cut off."
  calSheet: {
    height: '90%', backgroundColor: '#fff',
    borderBottomLeftRadius: 28, borderBottomRightRadius: 28,
    paddingHorizontal: 16, paddingTop: 48, paddingBottom: 14,
    shadowColor: '#1e293b', shadowOpacity: 0.18, shadowRadius: 16,
    shadowOffset: { width: 0, height: 6 }, elevation: 12,
  },
  calHeaderRow: { flexDirection: 'row', alignItems: 'center', gap: 12, marginBottom: 4 },
  calHeaderLogo: {
    width: 42, height: 42, borderRadius: 21, backgroundColor: '#eaf2fe',
    alignItems: 'center', justifyContent: 'center',
  },
  calHeaderTitle: { fontSize: 19, fontWeight: '800', color: '#0f172a' },
  calHeaderSub: { fontSize: 13, color: '#64748b', marginTop: 1 },
  // Friendly legend chips instead of a bare colored-dot list.
  legendRow: { flexDirection: 'row', gap: 8, marginTop: 10, flexWrap: 'wrap' },
  legendChip: {
    flexDirection: 'row', alignItems: 'center', gap: 6,
    backgroundColor: '#f4f6fa', borderRadius: 999, paddingHorizontal: 10, paddingVertical: 5,
  },
  legendDot: { width: 8, height: 8, borderRadius: 4 },
  legendChipText: { fontSize: 12, color: '#475569', fontWeight: '600' },
  calListWrap: { marginTop: 18, borderTopWidth: 1, borderTopColor: '#eef0f5', paddingTop: 14 },
  calListTitle: { fontSize: 15, color: '#0f172a', fontWeight: '800', marginBottom: 8 },
  calMemberRow: {
    flexDirection: 'row', alignItems: 'center', gap: 10, paddingVertical: 8, paddingHorizontal: 8,
    borderRadius: 10, marginBottom: 4,
  },
  calMemberRowMe: { backgroundColor: '#eaf2fe' },
  // Not riding/driving that day — shown grayed out (overrides the green "me"
  // tint above it in the style array) so my row still appears but reads as off.
  calMemberRowOff: { backgroundColor: '#f1f5f9', opacity: 0.55 },
  calAvatar: { width: 34, height: 34, borderRadius: 17 },
  calAvatarEmoji: {
    width: 34, height: 34, borderRadius: 17, backgroundColor: '#eff6ff',
    alignItems: 'center', justifyContent: 'center',
  },
  calMemberName: { fontSize: 14, color: '#0f172a', fontWeight: '700' },
  calMemberNameMe: { color: '#2F6FD6' },
  calMemberStatus: { fontSize: 13, color: '#475569', marginTop: 1 },
  calHint: { fontSize: 12, color: '#94a3b8', marginTop: 8, fontStyle: 'italic' },
  // The instruction line under the header — breathing room before the grid
  // card (it sat smushed right on top of it).
  calTopHint: { fontSize: 13, color: '#64748b', marginTop: 6, marginBottom: 14 },
  editEventBtn: {
    marginTop: 24, borderWidth: 1.5, borderColor: '#dbeafe', backgroundColor: '#eff6ff',
    borderRadius: 12, paddingVertical: 12, alignItems: 'center',
  },
  editEventBtnText: { color: '#4A90E2', fontSize: 14, fontWeight: '700' },
  deleteBtn: {
    marginTop: 12, borderWidth: 1.5, borderColor: '#fecaca', backgroundColor: '#fef2f2',
    borderRadius: 12, paddingVertical: 12, alignItems: 'center',
  },
  deleteBtnText: { color: '#b91c1c', fontSize: 14, fontWeight: '700' },

  dayBackdrop: { flex: 1, backgroundColor: 'rgba(15,23,42,0.45)', justifyContent: 'flex-end' },
  dayCard: {
    width: '100%', maxHeight: '85%', backgroundColor: '#fff',
    borderTopLeftRadius: 18, borderTopRightRadius: 18, padding: 18,
  },
  dayTitleRow: {
    flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12,
  },
  dayTitle: { fontSize: 19, fontWeight: '800', color: '#0f172a' },
  // A quiet question label above each segmented answer (planner idiom).
  dayQ: { fontSize: 13.5, color: '#64748b', fontWeight: '700', marginBottom: 7 },
  dayActionBtn: {
    borderWidth: 1, borderColor: '#e2e8f0', borderRadius: 12, paddingVertical: 11,
    alignItems: 'center', backgroundColor: '#f8fafc',
  },
  dayActionText: { fontSize: 14, color: '#0f172a', fontWeight: '700' },
  daySep: { height: 1, backgroundColor: '#f1f5f9', marginVertical: 14 },
  dayChipBtn: {
    flex: 1, borderWidth: 1.5, borderColor: '#e2e8f0', borderRadius: 10,
    paddingVertical: 9, alignItems: 'center', backgroundColor: '#fff',
  },
  dayChipBtnOn: { borderColor: '#4A90E2', backgroundColor: '#eff6ff' },
  dayChipText: { fontSize: 12, color: '#334155', fontWeight: '700' },
  dayChipTextOn: { color: '#2F6FD6' },
  dayActionBtnSmall: { borderWidth: 1, borderColor: '#4A90E2', borderRadius: 8, paddingHorizontal: 12, paddingVertical: 7 },
  dayActionTextSmall: { fontSize: 12, color: '#4A90E2', fontWeight: '700' },
});
