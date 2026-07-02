/**
 * Bottom-sheet form for adding an event.
 *
 * - Home and Destination are address fields with Google-style type-ahead
 *   suggestions (debounced geocoding); home can also be set by tapping the map.
 * - Repeats is an Outlook-style day-of-week picker, default One-time.
 *
 * `onAdd` returns an error string to show (e.g. a time conflict) or null on
 * success; the parent owns saving + closing.
 */

import AsyncStorage from '@react-native-async-storage/async-storage';
import { useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Keyboard,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';

import { geocode, GeocodeResult, getRouteBetween, previewInviteRoute } from './api';
import { CarpoolMap } from './CarpoolMap';
import { DAY_INITIALS, DAY_NAMES, ICON_DEST, ICON_DRIVER, ICON_RIDER, nextOccurrence, recurrenceLabel } from './theme';
import { Timeline } from './Timeline';
import { EventOut, InviteRoutePreview, Location, Recurrence, Role, SoloRoute, Trip } from './types';

/** An address the user has picked before (home OR destination — both are
 * just addresses), remembered across sessions so the next form can suggest
 * it instead of making them retype/re-search. */
interface RecentAddress {
  label: string;
  lat: number;
  lng: number;
}
const MAX_RECENTS = 8;
// Namespaced per-account so a fresh login never inherits a previous
// account's recent addresses on the same device.
const recentHomesKey = (owner: string) => `recentHomes:${owner}`;
const recentDestsKey = (owner: string) => `recentDestinations:${owner}`;

/** Read a saved recent-addresses list (newest first), or [] on any failure. */
async function loadRecents(key: string): Promise<RecentAddress[]> {
  try {
    const raw = await AsyncStorage.getItem(key);
    return raw ? JSON.parse(raw) : [];
  } catch {
    return [];
  }
}

const pad = (n: number) => String(n).padStart(2, '0');

type Meridiem = 'AM' | 'PM';

/** Which section of the form a validation error points at — drives the red
 * outline + auto-scroll instead of a generic message at the bottom. */
type FieldKey = 'role' | 'date' | 'pickup' | 'arrive' | 'home' | 'dest';

/** Parse a 12-hour time string into hour/minute, or null if it can't be made
 * sense of. Accepts the strict "h:mm" form, but also forgives what people
 * actually type: a bare hour ("1" -> 1:00), or digits with no colon ("130" ->
 * 1:30, "1230" -> 12:30) — the last two digits are always the minutes. */
function parse12(s: string): { h: number; m: number } | null {
  const t = s.trim();
  const colon = /^(\d{1,2}):(\d{2})$/.exec(t);
  if (colon) {
    const h = Number(colon[1]);
    const min = Number(colon[2]);
    if (h < 1 || h > 12 || min > 59) return null;
    return { h, m: min };
  }
  const digitsOnly = /^\d{1,4}$/.exec(t);
  if (digitsOnly) {
    const digits = digitsOnly[0];
    const h = digits.length <= 2 ? Number(digits) : Number(digits.slice(0, -2));
    const min = digits.length <= 2 ? 0 : Number(digits.slice(-2));
    if (h < 1 || h > 12 || min > 59) return null;
    return { h, m: min };
  }
  return null;
}

/** Reformat whatever `parse12` accepted back into the canonical "h:mm" text —
 * used on blur so "1" visibly becomes "1:00" instead of staying ambiguous. */
function formatParsed12(p: { h: number; m: number }): string {
  return `${p.h}:${pad(p.m)}`;
}

/** 12-hour clock + AM/PM -> minutes since midnight (12 AM = 0, 12 PM = 12:00). */
function mins12(p: { h: number; m: number }, ap: Meridiem): number {
  return ((p.h % 12) + (ap === 'PM' ? 12 : 0)) * 60 + p.m;
}

/** Minutes since midnight -> 12-hour text + AM/PM — the inverse of `mins12`,
 * used to compute default/derived times. */
function partsFromMins(totalMins: number): { hhmm: string; ap: Meridiem } {
  const m = ((totalMins % 1440) + 1440) % 1440;
  const ap: Meridiem = m < 720 ? 'AM' : 'PM';
  const hour24 = Math.floor(m / 60);
  const h12 = ((hour24 + 11) % 12) + 1;
  return { hhmm: `${h12}:${pad(m % 60)}`, ap };
}

/** The current time, rounded UP to the next quarter-hour — the default
 * "leave home from" the form opens with, instead of an arbitrary fixed time. */
function nowRoundedUpQuarterMins(): number {
  const now = new Date();
  const mins = now.getHours() * 60 + now.getMinutes();
  // STRICTLY the next quarter-hour mark, never the current minute itself —
  // `Math.ceil` alone returns the same instant when `mins` already sits
  // exactly on a boundary (e.g. opening the form at 12:15:00 defaulted to
  // 12:15), which the past-date check in `validate()` could then reject as
  // "already passed" by the time the user finished filling out the rest of
  // the form a minute or two later. `Math.floor(...) + 1` always lands on
  // the NEXT boundary, guaranteeing a few minutes of real buffer.
  return (Math.floor(mins / 15) + 1) * 15;
}

function isoFromMins(t: number, ymd: string): string {
  const c = Math.max(0, Math.min(24 * 60 - 1, t));
  return `${ymd}T${pad(Math.floor(c / 60))}:${pad(c % 60)}:00`;
}

/** Parse "M/D/YYYY" into a real calendar date (rejects e.g. 2/30), or null. */
function parseDateUS(s: string): { y: number; mo: number; d: number } | null {
  const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(s.trim());
  if (!m) return null;
  const mo = Number(m[1]);
  const d = Number(m[2]);
  const y = Number(m[3]);
  if (mo < 1 || mo > 12) return null;
  const dt = new Date(y, mo - 1, d);
  if (dt.getFullYear() !== y || dt.getMonth() !== mo - 1 || dt.getDate() !== d) return null;
  return { y, mo, d };
}

type DateYMD = { y: number; mo: number; d: number };

const todayDateUS = (): string => {
  const t = new Date();
  return `${t.getMonth() + 1}/${t.getDate()}/${t.getFullYear()}`;
};

/** `date` shifted by `days` (handles month/year rollover via `Date` itself). */
function shiftDate(date: DateYMD, days: number): DateYMD {
  const dt = new Date(date.y, date.mo - 1, date.d + days);
  return { y: dt.getFullYear(), mo: dt.getMonth() + 1, d: dt.getDate() };
}

const ymdStr = (date: DateYMD) => `${date.y}-${pad(date.mo)}-${pad(date.d)}`;
const usStr = (date: DateYMD) => `${date.mo}/${date.d}/${date.y}`;

/** "2026-06-23T07:35:00" -> { hhmm: "7:35", ap: "AM" } — the inverse of
 * isoFromMins/mins12, for prefilling the 12-hour text fields from a trip. */
function isoToTimeParts(iso: string): { hhmm: string; ap: Meridiem } {
  const h = Number(iso.slice(11, 13));
  const m = iso.slice(14, 16);
  const ap: Meridiem = h < 12 ? 'AM' : 'PM';
  const h12 = ((h + 11) % 12) + 1;
  return { hhmm: `${h12}:${m}`, ap };
}
const isoToDateUS = (iso: string) => `${Number(iso.slice(5, 7))}/${Number(iso.slice(8, 10))}/${iso.slice(0, 4)}`;

/** Everything needed to prefill the form from a driver's trip (redeeming an
 * invite code) — destination, date/recurrence, and both time windows must
 * match the driver's trip exactly for the carpool to make sense, so these
 * fields render as read-only info instead of editable controls. Only the
 * rider's own home, party size, share preference, and visibility stay editable. */
export interface EventPrefill {
  destination: Location;
  // The driver's own title for this event, if they set one — shown instead
  // of the raw destination, same fallback used everywhere else (tripTitle).
  title: string | null;
  driverUsername: string | null;
  dateStr: string;
  days: number[];
  pickupE: string; pickupEAP: Meridiem; pickupL: string; pickupLAP: Meridiem;
  arriveE: string; arriveEAP: Meridiem; arriveL: string; arriveLAP: Meridiem;
  isPrivate: boolean;
  // The invite code being redeemed — lets the Confirm screen fetch the REAL
  // combined route with this driver (see previewInviteRoute) once the
  // redeemer's picked their home, instead of a generic solo-commute preview.
  code: string;
}

/** Build an `EventPrefill` from a driver's trip (as returned by
 * `GET /invite/preview`) — used so redeeming a code creates a rider event
 * that actually matches, instead of guessing which of the rider's existing
 * events applies. */
export function prefillFromDriverTrip(
  trip: Trip, days: number[], isPrivate: boolean, driverUsername: string | null, code: string,
): EventPrefill {
  const pe = isoToTimeParts(trip.pickup.earliest);
  const pl = isoToTimeParts(trip.pickup.latest);
  const ae = isoToTimeParts(trip.arrival.earliest);
  const al = isoToTimeParts(trip.arrival.latest);
  // A recurring driver trip's stored date is an internal matching anchor,
  // not a real date (see `nextOccurrence`'s docstring) — show the next
  // actual occurrence instead, so the "Joining X's ride" summary never
  // reads as a stale/past date.
  let dateStr = isoToDateUS(trip.pickup.earliest);
  if (days.length > 0) {
    const d = nextOccurrence(days);
    dateStr = usStr({ y: d.getFullYear(), mo: d.getMonth() + 1, d: d.getDate() });
  }
  return {
    destination: trip.destination,
    title: trip.title ?? null,
    driverUsername,
    dateStr,
    days,
    pickupE: pe.hhmm, pickupEAP: pe.ap, pickupL: pl.hhmm, pickupLAP: pl.ap,
    arriveE: ae.hhmm, arriveEAP: ae.ap, arriveL: al.hhmm, arriveLAP: al.ap,
    isPrivate,
    code,
  };
}

/** Everything needed to seed the form for EDITING an existing event — unlike
 * `EventPrefill` (redeeming a code), every field here stays editable except
 * the role, which is left fixed (changing rider<->driver on an event that may
 * already have live requests linked to it is a different operation, not an
 * edit). */
export interface EditInit {
  eventId: string;
  role: Role;
  title: string | null;
  destination: Location;
  dateStr: string;
  days: number[];
  pickupE: string; pickupEAP: Meridiem; pickupL: string; pickupLAP: Meridiem;
  arriveE: string; arriveEAP: Meridiem; arriveL: string; arriveLAP: Meridiem;
  seats: number;
  shareOk: boolean;
  isPrivate: boolean;
}

/** Build an `EditInit` from one of the account's own saved events. */
export function editInitFromEvent(event: EventOut): EditInit {
  const t = event.trip;
  const pe = isoToTimeParts(t.pickup.earliest);
  const pl = isoToTimeParts(t.pickup.latest);
  const ae = isoToTimeParts(t.arrival.earliest);
  const al = isoToTimeParts(t.arrival.latest);
  // A recurring event's stored date is an internal matching anchor, not what
  // the user picked (see `nextOccurrence`'s docstring) — show the next real
  // occurrence of its weekday(s) instead, so re-opening to edit never shows
  // a stale/past-looking date for an event that's still very much upcoming.
  let dateStr = isoToDateUS(t.pickup.earliest);
  if (event.days.length > 0) {
    const d = nextOccurrence(event.days);
    dateStr = usStr({ y: d.getFullYear(), mo: d.getMonth() + 1, d: d.getDate() });
  }
  return {
    eventId: event.id,
    role: t.role,
    title: t.title ?? null,
    destination: t.destination,
    dateStr,
    days: event.days,
    pickupE: pe.hhmm, pickupEAP: pe.ap, pickupL: pl.hhmm, pickupLAP: pl.ap,
    arriveE: ae.hhmm, arriveEAP: ae.ap, arriveL: al.hhmm, arriveLAP: al.ap,
    seats: t.seats,
    shareOk: t.share_ok ?? true,
    isPrivate: event.is_private,
  };
}

/** Pre-fills a brand-new event from someone else's "different day" candidate
 * (see `CandidatesResponse.different_day`) — same destination/times as
 * THEIR trip, role fixed to whatever role I'm creating (the opposite of
 * theirs), days=[] (one-time, since this is for ONE specific occasion, not
 * a permanent change to my own recurrence), dated to the next time one of
 * their actual days comes around. Unlike `EditInit`, this isn't editing an
 * existing event — it's just a starting point for a normal new one, fully
 * editable (including the date), submitted the normal way. */
export type NewEventTemplate = Omit<EditInit, 'eventId'>;

export function templateForDifferentDay(theirTrip: Trip, theirDays: number[], myRole: Role): NewEventTemplate {
  const pe = isoToTimeParts(theirTrip.pickup.earliest);
  const pl = isoToTimeParts(theirTrip.pickup.latest);
  const ae = isoToTimeParts(theirTrip.arrival.earliest);
  const al = isoToTimeParts(theirTrip.arrival.latest);
  const d = nextOccurrence(theirDays);
  return {
    role: myRole,
    // Deliberately not carried over — it's THEIR chosen label for THEIR
    // event, not necessarily meaningful once this becomes your own.
    title: null,
    destination: theirTrip.destination,
    dateStr: usStr({ y: d.getFullYear(), mo: d.getMonth() + 1, d: d.getDate() }),
    days: [],
    pickupE: pe.hhmm, pickupEAP: pe.ap, pickupL: pl.hhmm, pickupLAP: pl.ap,
    arriveE: ae.hhmm, arriveEAP: ae.ap, arriveL: al.hhmm, arriveLAP: al.ap,
    seats: 1,
    shareOk: true,
    isPrivate: false,
  };
}

const MONTH_NAMES = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];
const WEEKDAY_INITIALS = ['S', 'M', 'T', 'W', 'T', 'F', 'S'];

/** A tap-to-pick month calendar grid, shown under the Date field. Typing in
 * the field still works — this is just an alternate way to set the same value. */
function CalendarPicker({
  valueStr,
  onPick,
  onClose,
}: {
  valueStr: string;
  onPick: (s: string) => void;
  onClose: () => void;
}) {
  const selected = parseDateUS(valueStr);
  const today = parseDateUS(todayDateUS())!;
  const [view, setView] = useState<{ y: number; mo: number }>(() => ({
    y: (selected ?? today).y,
    mo: (selected ?? today).mo,
  }));
  const firstWeekday = new Date(view.y, view.mo - 1, 1).getDay();
  const daysInMonth = new Date(view.y, view.mo, 0).getDate();
  const cells: (number | null)[] = [
    ...Array(firstWeekday).fill(null),
    ...Array.from({ length: daysInMonth }, (_, i) => i + 1),
  ];
  function shiftMonth(delta: number) {
    const dt = new Date(view.y, view.mo - 1 + delta, 1);
    setView({ y: dt.getFullYear(), mo: dt.getMonth() + 1 });
  }
  return (
    <View style={styles.calendar}>
      <View style={styles.calendarHeader}>
        <Pressable onPress={() => shiftMonth(-1)} hitSlop={8}>
          <Text style={styles.calendarNav}>‹</Text>
        </Pressable>
        <Text style={styles.calendarTitle}>{MONTH_NAMES[view.mo - 1]} {view.y}</Text>
        <Pressable onPress={() => shiftMonth(1)} hitSlop={8}>
          <Text style={styles.calendarNav}>›</Text>
        </Pressable>
      </View>
      <View style={styles.calendarWeekRow}>
        {WEEKDAY_INITIALS.map((w, i) => (
          <Text key={i} style={styles.calendarWeekday}>{w}</Text>
        ))}
      </View>
      <View style={styles.calendarGrid}>
        {cells.map((day, i) => {
          const isSelected = !!day && !!selected
            && selected.y === view.y && selected.mo === view.mo && selected.d === day;
          const isToday = !!day && today.y === view.y && today.mo === view.mo && today.d === day;
          return (
            <Pressable
              key={i}
              disabled={!day}
              onPress={() => day && onPick(usStr({ y: view.y, mo: view.mo, d: day }))}
              style={[
                styles.calendarCell,
                isSelected && styles.calendarCellOn,
                isToday && !isSelected && styles.calendarCellToday,
              ]}
            >
              {day != null && (
                <Text style={[styles.calendarCellText, isSelected && styles.calendarCellTextOn]}>{day}</Text>
              )}
            </Pressable>
          );
        })}
      </View>
      <Pressable onPress={onClose} style={styles.calendarClose}>
        <Text style={styles.calendarCloseText}>Close</Text>
      </Pressable>
    </View>
  );
}


/** One time + its own AM/PM toggle (tap the chip to flip), so a window can span
 *  noon, e.g. 11:55 AM – 12:00 PM. */
function TimeField({
  value,
  ap,
  onValue,
  onAp,
  placeholder,
  invalid = false,
}: {
  value: string;
  ap: Meridiem;
  onValue: (s: string) => void;
  onAp: (m: Meridiem) => void;
  placeholder: string;
  invalid?: boolean;
}) {
  // On blur, reformat whatever parsed into the canonical "h:mm" — so typing
  // just "1" reads back as "1:00" instead of staying ambiguous.
  function onBlur() {
    const p = parse12(value);
    if (p) onValue(formatParsed12(p));
  }
  return (
    <View style={styles.timeField}>
      <TextInput
        style={[styles.timeInput, invalid && styles.timeInputInvalid]}
        value={value}
        onChangeText={onValue}
        onBlur={onBlur}
        placeholder={placeholder}
        keyboardType="numbers-and-punctuation"
      />
      <Pressable onPress={() => onAp(ap === 'AM' ? 'PM' : 'AM')} style={styles.apFlip}>
        <Text style={styles.apFlipText}>{ap}</Text>
      </Pressable>
    </View>
  );
}

/** A "from – to" window: two independent TimeFields. */
function TimeRange(p: {
  from: string; fromAp: Meridiem; to: string; toAp: Meridiem;
  onFrom: (s: string) => void; onFromAp: (m: Meridiem) => void;
  onTo: (s: string) => void; onToAp: (m: Meridiem) => void;
  fromPlaceholder?: string; toPlaceholder?: string;
  fromInvalid?: boolean; toInvalid?: boolean;
}) {
  return (
    <View style={styles.timeRow}>
      <TimeField
        value={p.from} ap={p.fromAp} onValue={p.onFrom} onAp={p.onFromAp}
        placeholder={p.fromPlaceholder ?? '7:30'} invalid={p.fromInvalid}
      />
      <Text style={styles.dash}>–</Text>
      <TimeField
        value={p.to} ap={p.toAp} onValue={p.onTo} onAp={p.onToAp}
        placeholder={p.toPlaceholder ?? '7:50'} invalid={p.toInvalid}
      />
    </View>
  );
}

/** Debounced address suggestions: re-query ~400ms after typing stops. */
function useSuggestions(query: string): GeocodeResult[] {
  const [results, setResults] = useState<GeocodeResult[]>([]);
  useEffect(() => {
    const q = query.trim();
    if (q.length < 3) {
      setResults([]);
      return;
    }
    const handle = setTimeout(() => {
      geocode(q).then(setResults).catch(() => setResults([]));
    }, 400);
    return () => clearTimeout(handle);
  }, [query]);
  return results;
}

export function AddTripForm({
  owner,
  myName = null,
  myPhoto = null,
  myAvatar = null,
  placing,
  pendingHome,
  savedHomeLabel = null,
  prefill = null,
  editing = null,
  template = null,
  riderReady = true,
  driverReady = true,
  onTogglePlacing,
  onPickLocation,
  onAdd,
  onUpdate,
  onClose,
}: {
  // The logged-in account — recent addresses are remembered per-account so a
  // fresh login never inherits a previous account's recent home/destination.
  owner: string;
  // Real display name, for the Confirm/Review map's own pin — this preview
  // trip is client-only (the event hasn't been submitted yet, so the server
  // never gets a chance to stamp a real name onto it the way it does for
  // every OTHER map in the app), so without this it fell back to the literal
  // placeholder "You" as its `family`, giving a "Y" initial inconsistent with
  // every other map's real-name initial.
  myName?: string | null;
  // Same reasoning as myName — this preview trip is client-only, so the map's
  // photo/avatar-emoji fallback chain has nothing to key off of without
  // these; without them the pin always fell back to a plain initial, even
  // for an account with a real photo or chosen avatar everywhere else.
  myPhoto?: string | null;
  myAvatar?: string | null;
  placing: boolean;
  pendingHome: { lat: number; lng: number } | null;
  savedHomeLabel?: string | null;
  // Set when this form exists to redeem a driver's invite code — destination,
  // date, recurrence, and times come from the driver's trip (read-only),
  // forced to role='rider'. Only Home/seats/share/visibility stay editable.
  prefill?: EventPrefill | null;
  // Set when this form exists to EDIT one of the account's own existing
  // events — every field stays editable except role (see `EditInit`).
  editing?: EditInit | null;
  // Set when this form exists to create a brand-new event STARTING FROM a
  // "different day" candidate's trip — role fixed (same idea as editing),
  // everything else just a prefilled, fully-editable starting point (see
  // `templateForDifferentDay`). Submits as a normal new event, not an update.
  template?: NewEventTemplate | null;
  // Whether the account's profile has what each role needs — picking a role
  // that isn't ready is blocked with a message instead of silently letting
  // through an event nobody can reach you about (rider) or trust to drive
  // (driver, missing license/car details).
  riderReady?: boolean;
  driverReady?: boolean;
  onTogglePlacing: () => void;
  onPickLocation: (lat: number, lng: number, label?: string) => void;
  onAdd: (trip: Trip, days: Recurrence, isPrivate: boolean) => Promise<string | null>;
  onUpdate?: (eventId: string, trip: Trip, days: Recurrence, isPrivate: boolean) => Promise<string | null>;
  onClose: () => void;
}) {
  const locked = !!prefill;
  const isEditing = !!editing;
  // No default — the user must explicitly tap Rider or Driver, otherwise.
  // Redeeming an invite code forces rider (the only role that makes sense
  // there); editing an existing event keeps its current role (changing it is
  // a different operation, not an edit, since requests may already be
  // linked to it); a "different day" template already picked the role that
  // complements the candidate it was built from.
  const [role, setRole] = useState<Role | null>(locked ? 'rider' : editing?.role ?? template?.role ?? null);
  // Optional user-chosen label — purely cosmetic (the matcher never reads
  // it), shown everywhere an event's destination used to be the only thing
  // identifying it: this event's own row, the Calendar, Confirm/invite-
  // preview screens. Not offered while redeeming a code (`locked`) — the
  // destination and everything else there comes from the driver's trip, not
  // this rider's own choice.
  const [title, setTitle] = useState(editing?.title ?? template?.title ?? '');
  const [seats, setSeats] = useState(editing?.seats ?? template?.seats ?? 1);
  const [shareOk, setShareOk] = useState(editing?.shareOk ?? template?.shareOk ?? true); // rider: OK to share the car
  const [isPrivate, setIsPrivate] = useState(prefill?.isPrivate ?? editing?.isPrivate ?? template?.isPrivate ?? false); // hide from candidate matching
  const [dest, setDest] = useState<Location | null>(prefill?.destination ?? editing?.destination ?? template?.destination ?? null);
  const [dateStr, setDateStr] = useState(prefill?.dateStr ?? editing?.dateStr ?? template?.dateStr ?? todayDateUS()); // the event's actual calendar date
  const [showCalendar, setShowCalendar] = useState(false);
  const [days, setDays] = useState<number[]>(prefill?.days ?? editing?.days ?? template?.days ?? []); // [] = One-time (default)
  // Times are 12-hour text, each end with its OWN AM/PM (so a window can cross
  // noon). With no prefill/editing/template, default "leave home from" to
  // right now (rounded up to the next 15 minutes); the other three follow a
  // fixed +30/+30/+30 chain off that (see `applyPickupEDefaults`) so the
  // whole window starts sane instead of an arbitrary fixed time the user
  // always has to retype.
  const [defaultMins] = useState(() => (prefill || editing || template ? null : nowRoundedUpQuarterMins()));
  const defaults = (() => {
    const base = defaultMins ?? 0;
    return {
      pickupE: partsFromMins(base), pickupL: partsFromMins(base + 30),
      arriveE: partsFromMins(base + 30), arriveL: partsFromMins(base + 60),
    };
  })();
  const [pickupE, setPickupE] = useState(prefill?.pickupE ?? editing?.pickupE ?? template?.pickupE ?? defaults.pickupE.hhmm);
  const [pickupEAP, setPickupEAP] = useState<Meridiem>(prefill?.pickupEAP ?? editing?.pickupEAP ?? template?.pickupEAP ?? defaults.pickupE.ap);
  const [pickupL, setPickupL] = useState(prefill?.pickupL ?? editing?.pickupL ?? template?.pickupL ?? defaults.pickupL.hhmm);
  const [pickupLAP, setPickupLAP] = useState<Meridiem>(prefill?.pickupLAP ?? editing?.pickupLAP ?? template?.pickupLAP ?? defaults.pickupL.ap);
  const [arriveE, setArriveE] = useState(prefill?.arriveE ?? editing?.arriveE ?? template?.arriveE ?? defaults.arriveE.hhmm);
  const [arriveEAP, setArriveEAP] = useState<Meridiem>(prefill?.arriveEAP ?? editing?.arriveEAP ?? template?.arriveEAP ?? defaults.arriveE.ap);
  const [arriveL, setArriveL] = useState(prefill?.arriveL ?? editing?.arriveL ?? template?.arriveL ?? defaults.arriveL.hhmm);
  const [arriveLAP, setArriveLAP] = useState<Meridiem>(prefill?.arriveLAP ?? editing?.arriveLAP ?? template?.arriveLAP ?? defaults.arriveL.ap);

  const [homeQuery, setHomeQuery] = useState('');
  // Start from the account's saved home label so a prefilled home reads clearly.
  const [homeLabel, setHomeLabel] = useState<string | null>(savedHomeLabel);
  // True while the user has tapped the confirmed home bar to search/pin a new one.
  const [editingHome, setEditingHome] = useState(false);
  const homeResults = useSuggestions(homeQuery);
  const [destQuery, setDestQuery] = useState('');
  const destResults = useSuggestions(destQuery);

  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [reviewing, setReviewing] = useState(false);
  // The actual road route for the review screen's map — fetched fresh each
  // time Review is opened (home/dest can't change while reviewing, so one
  // fetch is enough; re-fetches if they go back and change either).
  const [reviewRoute, setReviewRoute] = useState<SoloRoute | null>(null);
  // True while that fetch is in flight — the map itself waits on this rather
  // than rendering immediately with `geometry: null` (a straight line) and
  // then visibly snapping to the real curved route a moment later.
  const [reviewRouteLoading, setReviewRouteLoading] = useState(false);
  // When redeeming an invite code (`locked`): the REAL combined route with
  // this driver's car, computed from the chosen home — shown instead of
  // `reviewRoute`'s generic solo commute, since we already know exactly
  // which driver/car this rider would join.
  const [inviteRoutePreview, setInviteRoutePreview] = useState<InviteRoutePreview | null>(null);
  const [inviteRoutePreviewLoading, setInviteRoutePreviewLoading] = useState(false);
  // Which role (if either) the account's profile isn't ready for yet — drives
  // a red outline on just THAT button (not the whole rider/driver row) plus
  // an explanatory line directly under it.
  const [notReadyRole, setNotReadyRole] = useState<Role | null>(null);

  // Which field a validation failure points at — drives both a red outline on
  // that section and auto-scrolling it into view, instead of leaving the user
  // to hunt for what "Times must look like 7:30" was even talking about.
  const [errorField, setErrorField] = useState<FieldKey | null>(null);
  const scrollRef = useRef<ScrollView>(null);
  // The Confirm screen's own ScrollView — RN can carry over the previous
  // screen's scroll offset when this renders (same component, just a
  // different conditional branch of the same return), landing the user
  // mid-page instead of at the top. Reset explicitly whenever review opens.
  const reviewScrollRef = useRef<ScrollView>(null);
  const fieldY = useRef<Partial<Record<FieldKey, number>>>({}).current;
  const onFieldLayout = (key: FieldKey) => (e: { nativeEvent: { layout: { y: number } } }) => {
    fieldY[key] = e.nativeEvent.layout.y;
  };

  // Addresses picked before, suggested above the live geocode results so a
  // repeat trip doesn't need retyping/re-searching. Home and Destination get
  // SEPARATE lists — a past home is rarely a sensible destination and vice
  // versa, so mixing them just adds noise.
  const [recentHomes, setRecentHomes] = useState<RecentAddress[]>([]);
  const [recentDests, setRecentDests] = useState<RecentAddress[]>([]);
  useEffect(() => {
    loadRecents(recentHomesKey(owner)).then(setRecentHomes);
    loadRecents(recentDestsKey(owner)).then(setRecentDests);
  }, [owner]);
  function rememberHome(addr: RecentAddress) {
    setRecentHomes((cur) => {
      const next = [addr, ...cur.filter((r) => r.label !== addr.label)].slice(0, MAX_RECENTS);
      AsyncStorage.setItem(recentHomesKey(owner), JSON.stringify(next)).catch(() => {});
      return next;
    });
  }
  function rememberDest(addr: RecentAddress) {
    setRecentDests((cur) => {
      const next = [addr, ...cur.filter((r) => r.label !== addr.label)].slice(0, MAX_RECENTS);
      AsyncStorage.setItem(recentDestsKey(owner), JSON.stringify(next)).catch(() => {});
      return next;
    });
  }

  const seatsLabel = role === 'driver' ? 'Seats for others' : 'Party size';
  // Best-effort hint only (ignores unparsable times) — the real check lives in validate().
  const willBeOvernight = (() => {
    const pp = parse12(pickupE);
    const aep = parse12(arriveE);
    if (!pp || !aep) return false;
    return mins12(aep, arriveEAP) < mins12(pp, pickupEAP);
  })();

  // Whatever path closes/unmounts this form (Cancel, submit, switching to map),
  // make sure the soft keyboard goes with it — it sometimes lingers on Android
  // if a focused TextInput unmounts without an explicit dismiss.
  useEffect(() => () => Keyboard.dismiss(), []);

  // A fresh pin (search OR map tap) always snaps back to the confirmed/green
  // state, even though only the search path can call setEditingHome itself.
  useEffect(() => { setEditingHome(false); }, [pendingHome?.lat, pendingHome?.lng]);

  if (placing) {
    return (
      <View style={styles.placingBar}>
        <Text style={styles.placingText}>🏠 Tap the map to set your home</Text>
        <Pressable onPress={onTogglePlacing} hitSlop={10}>
          <Text style={styles.placingCancel}>Cancel</Text>
        </Pressable>
      </View>
    );
  }

  function pickHome(r: GeocodeResult) {
    const label = r.label.split(',').slice(0, 2).join(',').trim();
    onPickLocation(r.lat, r.lng, label);
    setHomeLabel(label);
    setHomeQuery('');
    setEditingHome(false);
    Keyboard.dismiss();
    rememberHome({ label, lat: r.lat, lng: r.lng });
  }
  function pickDest(r: GeocodeResult) {
    const label = r.label.split(',')[0].trim();
    setDest({ lat: r.lat, lng: r.lng, label });
    setDestQuery('');
    Keyboard.dismiss();
    rememberDest({ label, lat: r.lat, lng: r.lng });
  }
  // A tap on a "Recent" suggestion is already trimmed to its final label —
  // route it through the same pick functions (no re-trimming needed).
  const pickRecentHome = (a: RecentAddress) => pickHome({ label: a.label, lat: a.lat, lng: a.lng });
  const pickRecentDest = (a: RecentAddress) => pickDest({ label: a.label, lat: a.lat, lng: a.lng });
  // Toggling a Repeats day keeps the Date field consistent with it — a
  // recurring event's literal date only matters as "which of the checked
  // days does this start counting from," so if the date no longer falls on
  // ANY checked day, snap it to the next occurrence of whichever day was
  // just turned on (date stays put if it's still consistent, e.g. checking
  // an ADDITIONAL day while today already satisfies the set). This is what
  // makes "today (Monday) + repeats every Tuesday" resolve sanely: checking
  // Tuesday alone moves the date to next Tuesday; also checking Monday
  // (today) keeps it on today, since today now satisfies the set too.
  function toggleDay(d: number) {
    setDays((cur) => {
      const next = cur.includes(d) ? cur.filter((x) => x !== d) : [...cur, d];
      if (next.length > 0) {
        const parsed = parseDateUS(dateStr);
        const curWeekday = parsed ? new Date(parsed.y, parsed.mo - 1, parsed.d).getDay() : null;
        if (curWeekday == null || !next.includes(curWeekday)) {
          const occ = nextOccurrence(next);
          setDateStr(usStr({ y: occ.getFullYear(), mo: occ.getMonth() + 1, d: occ.getDate() }));
        }
      }
      return next;
    });
  }

  // Picking a role the account's profile isn't ready for is blocked — there's
  // no point creating a rider event nobody can reach you about, or a driver
  // event with no license/car on file for riders to see before asking.
  function selectRole(r: Role) {
    if ((r === 'rider' && !riderReady) || (r === 'driver' && !driverReady)) {
      setNotReadyRole(r);
      return;
    }
    setNotReadyRole(null);
    setRole(r);
  }

  // Editing the "leave home from" end drives the other three: leave-to is
  // +30 min, arrive-from is +30 min (same instant as leave-to), arrive-to is
  // +60 min. Only fires once the typed text actually parses as a time — a
  // half-typed value leaves the rest alone rather than snapping to weird
  // intermediate numbers.
  //
  // Only overwrites a field the user hasn't manually edited yet — previously
  // this unconditionally overwrote all three every time leave-from changed,
  // so manually typing a custom leave-to/arrive-from/arrive-to and THEN
  // tweaking leave-from again silently threw the manual edit away. Once a
  // field has been touched directly, leave-from's auto-fill leaves it alone
  // for the rest of this form session.
  const touchedTimeFields = useRef<Set<'pickupL' | 'arriveE' | 'arriveL'>>(new Set()).current;
  function applyPickupEDerived(hhmmText: string, ap: Meridiem) {
    const p = parse12(hhmmText);
    if (!p) return;
    const base = mins12(p, ap);
    if (!touchedTimeFields.has('pickupL')) {
      const pl = partsFromMins(base + 30);
      setPickupL(pl.hhmm); setPickupLAP(pl.ap);
    }
    if (!touchedTimeFields.has('arriveE')) {
      const ae = partsFromMins(base + 30);
      setArriveE(ae.hhmm); setArriveEAP(ae.ap);
    }
    if (!touchedTimeFields.has('arriveL')) {
      const al = partsFromMins(base + 60);
      setArriveL(al.hhmm); setArriveLAP(al.ap);
    }
  }
  function onPickupEChange(text: string) {
    setPickupE(text);
    applyPickupEDerived(text, pickupEAP);
  }
  function onPickupEAp(ap: Meridiem) {
    setPickupEAP(ap);
    applyPickupEDerived(pickupE, ap);
  }
  function onPickupLChange(text: string) { touchedTimeFields.add('pickupL'); setPickupL(text); }
  function onPickupLAp(ap: Meridiem) { touchedTimeFields.add('pickupL'); setPickupLAP(ap); }
  function onArriveEChange(text: string) { touchedTimeFields.add('arriveE'); setArriveE(text); }
  function onArriveEAp(ap: Meridiem) { touchedTimeFields.add('arriveE'); setArriveEAP(ap); }
  function onArriveLChange(text: string) { touchedTimeFields.add('arriveL'); setArriveL(text); }
  function onArriveLAp(ap: Meridiem) { touchedTimeFields.add('arriveL'); setArriveLAP(ap); }
  function validate(): {
    pe: number; pl: number; ae: number; al: number; pickupYmd: string; arrivalYmd: string;
  } | null {
    function fail(field: FieldKey, message: string): null {
      setError(message);
      setErrorField(field);
      const y = fieldY[field];
      if (y != null) scrollRef.current?.scrollTo({ y: Math.max(0, y - 16), animated: true });
      return null;
    }
    if (!role) return fail('role', 'Choose whether you are a rider or a driver first');
    const date = parseDateUS(dateStr);
    if (!date) return fail('date', 'Date must look like 6/27/2026');
    const pp = parse12(pickupE);
    const plp = parse12(pickupL);
    if (!pp || !plp) return fail('pickup', 'Please input a valid time.');
    const aep = parse12(arriveE);
    const alp = parse12(arriveL);
    if (!aep || !alp) return fail('arrive', 'Please input a valid time.');
    const pe = mins12(pp, pickupEAP);
    const pl = mins12(plp, pickupLAP);
    const ae = mins12(aep, arriveEAP);
    const al = mins12(alp, arriveLAP);
    if (pl < pe) return fail('pickup', 'Leave-home “to” must be after “from”');
    if (al < ae) return fail('arrive', 'Arrive “to” must be after “from”');
    if (!pendingHome) return fail('home', 'Set your home (address or map) first');
    if (!dest) return fail('dest', 'Search and choose a destination');
    // An arrival window that starts earlier in the clock than the pickup window
    // (e.g. leave 11:50 PM, arrive 12:05 AM) crosses midnight — give arrival the
    // NEXT calendar day instead of rejecting it as "before departure."
    const overnight = ae < pe;
    const pickupYmd = ymdStr(date);
    const arrivalYmd = overnight ? ymdStr(shiftDate(date, 1)) : pickupYmd;
    // A one-time event's pickup WINDOW has to not be fully over yet — a
    // recurring one just repeats on its chosen weekdays going forward, so
    // this calendar date (unused by the matcher there) doesn't need the same
    // check. Checked against the LATEST end of the window, not the earliest
    // start: a "4:15-4:45 PM" pickup is still perfectly joinable at 4:15 or
    // 4:30 — the window hasn't closed yet. This matters most for redeeming a
    // driver's invite code, where the prefilled pickup time is the driver's
    // OWN real, possibly-already-started trip — checking against the
    // earliest bound used to block joining a ride that was actively
    // happening right now, which is exactly when someone would want to grab
    // a same-day empty seat.
    if (days.length === 0) {
      const pickupWindowEndsAt = new Date(date.y, date.mo - 1, date.d, Math.floor(pl / 60), pl % 60);
      if (pickupWindowEndsAt.getTime() < Date.now()) {
        return fail('date', 'Pick a date and time that hasn’t already passed');
      }
    } else {
      // The Date field has to fall on one of the checked Repeats days —
      // `toggleDay` keeps this true automatically when checking/unchecking a
      // day, but a manually-typed date could still disagree (e.g. typed
      // before any day was checked). Refusing this outright, rather than
      // silently shifting the date later, is what actually fixes "I typed
      // today but it changed to a different day" — that NEVER happens now,
      // it's just refused with an explanation instead.
      const dateWeekday = new Date(date.y, date.mo - 1, date.d).getDay();
      if (!days.includes(dateWeekday)) {
        return fail(
          'date',
          `${DAY_NAMES[dateWeekday]} isn’t checked below — pick a date on one of the checked days, or check ${DAY_NAMES[dateWeekday]} too.`,
        );
      }
    }
    setErrorField(null);
    return { pe, pl, ae, al, pickupYmd, arrivalYmd };
  }

  // Tapping "Review" validates, then shows the confirmation screen — or, on
  // failure, `validate()` itself scrolls the offending section into view
  // under its red outline.
  function review() {
    Keyboard.dismiss(); // the time/address inputs leave the keyboard up otherwise
    if (validate()) {
      setError(null);
      setReviewRoute(null);
      setInviteRoutePreview(null);
      setReviewing(true);
    }
  }

  useEffect(() => {
    if (reviewing) reviewScrollRef.current?.scrollTo({ y: 0, animated: false });
  }, [reviewing]);

  // Fetch the actual road route for the review screen's map once it opens —
  // best-effort: a failure (offline, OSRM down) just leaves the map without
  // real geometry, which CarpoolMap falls back to a straight line for — but
  // only once the attempt has actually finished, so the map never shows
  // that straight line as an interim state and then visibly snaps to the
  // real curved route a moment later.
  useEffect(() => {
    // When redeeming a code, the combined-route effect below covers the map
    // instead — a plain solo route would just be wasted work (and the wrong
    // thing to show; see that effect's comment).
    if (!reviewing || locked || !pendingHome || !dest) return;
    let alive = true;
    setReviewRouteLoading(true);
    getRouteBetween(pendingHome, dest)
      .then((r) => { if (alive) setReviewRoute(r); })
      .catch(() => {})
      .finally(() => { if (alive) setReviewRouteLoading(false); });
    return () => { alive = false; };
  }, [reviewing, locked, pendingHome?.lat, pendingHome?.lng, dest?.lat, dest?.lng]);

  // Redeeming a code: fetch the REAL combined route/itinerary this rider
  // would get by joining the driver's car, from their chosen home — the
  // whole point of this screen is "here's what accepting looks like," so a
  // generic solo-commute preview undersold it (and didn't show the driver's
  // pin/avatar at all).
  useEffect(() => {
    if (!reviewing || !locked || !prefill || !pendingHome) return;
    let alive = true;
    setInviteRoutePreviewLoading(true);
    previewInviteRoute(prefill.code, owner, pendingHome, seats, shareOk)
      .then((r) => { if (alive) setInviteRoutePreview(r); })
      .catch(() => { if (alive) setInviteRoutePreview(null); })
      .finally(() => { if (alive) setInviteRoutePreviewLoading(false); });
    return () => { alive = false; };
  }, [reviewing, locked, prefill, owner, pendingHome?.lat, pendingHome?.lng, seats, shareOk]);

  // "Confirm & submit" actually posts the event.
  async function confirm() {
    const v = validate();
    if (!v || !pendingHome || !dest || !role) {
      setReviewing(false);
      return;
    }
    const trip: Trip = {
      id: 'pending',
      family: 'You',
      title: locked ? null : (title.trim() || null),
      role,
      origin: { lat: pendingHome.lat, lng: pendingHome.lng, label: 'Home' },
      destination: dest,
      pickup: { earliest: isoFromMins(v.pe, v.pickupYmd), latest: isoFromMins(v.pl, v.pickupYmd) },
      arrival: { earliest: isoFromMins(v.ae, v.arrivalYmd), latest: isoFromMins(v.al, v.arrivalYmd) },
      seats,
      share_ok: role === 'rider' ? shareOk : true,
    };
    setSubmitting(true);
    setError(null);
    const err = isEditing && onUpdate
      ? await onUpdate(editing.eventId, trip, days, isPrivate)
      : await onAdd(trip, days, isPrivate);
    setSubmitting(false);
    if (err) {
      setError(err);
      setReviewing(false); // send them back to fix it
    }
  }

  // Confirmation screen: review everything before it's submitted.
  if (reviewing) {
    return (
      <View style={styles.sheet}>
        <View style={styles.handleRow}>
          <Text style={styles.title}>{isEditing ? 'Confirm your changes' : 'Confirm your event'}</Text>
          <Pressable onPress={() => setReviewing(false)} hitSlop={10}>
            <Text style={styles.close}>Back</Text>
          </Pressable>
        </View>
        <ScrollView ref={reviewScrollRef}>
          {/* One compact summary card instead of a long list of individual
              rows — same visual language as the "Join with invite code" /
              "Editing your event" cards shown one step earlier in this same
              form, so the whole flow reads consistently instead of ending
              on a much noisier screen than it started on. */}
          <View style={styles.lockedSummary}>
            <Text style={styles.lockedSummaryTitle}>
              {locked
                ? `${ICON_RIDER} Joining ${prefill?.title || `${prefill?.driverUsername ?? 'a driver'}'s ride`}`
                : `${role === 'driver' ? ICON_DRIVER : ICON_RIDER} ${
                    title.trim() || (isEditing ? `Your ${role ?? ''} event` : `New ${role ?? ''} event`)
                  }`}
            </Text>
            <Text style={styles.lockedSummaryLine}>
              🏠 {locked ? 'Your home' : 'Home'}: {homeLabel || 'Pinned on map'}
            </Text>
            <Text style={styles.lockedSummaryLine}>
              {ICON_DEST} {dest?.label || '—'}
            </Text>
            <Text style={styles.lockedSummaryLine}>
              📅 {dateStr}{days.length > 0 ? ` · Repeats every ${recurrenceLabel(days)}` : ` · ${recurrenceLabel(days)}`}
            </Text>
            <Text style={styles.lockedSummaryLine}>
              Leave {pickupE} {pickupEAP}–{pickupL} {pickupLAP} · Arrive {arriveE} {arriveEAP}–{arriveL} {arriveLAP}
              {willBeOvernight ? ' (next day)' : ''}
            </Text>
            <Text style={styles.lockedSummaryLine}>
              {seatsLabel}: {seats}
              {role === 'rider' ? ` · Share car: ${shareOk ? 'Yes' : 'No — private ride'}` : ''}
            </Text>
            <Text style={styles.lockedSummaryLine}>
              {isPrivate ? '🔒 Private — invite only' : '🌐 Public — discoverable by anyone'}
            </Text>
          </View>

          {pendingHome && dest && (() => {
            // Real times (not placeholders) — shared by the map's preview
            // trip and the synthesized solo itinerary below.
            const parsedDate = parseDateUS(dateStr);
            const pe = parse12(pickupE);
            const ae = parse12(arriveE);
            const al = parse12(arriveL);
            const peMin = pe ? mins12(pe, pickupEAP) : 0;
            const aeMin = ae ? mins12(ae, arriveEAP) : 0;
            const alMin = al ? mins12(al, arriveLAP) : 0;
            const pickupYmd = parsedDate ? ymdStr(parsedDate) : todayDateUS();
            const arrivalYmd = parsedDate ? ymdStr(aeMin < peMin ? shiftDate(parsedDate, 1) : parsedDate) : pickupYmd;
            const previewTrip: Trip = {
              id: 'me', family: myName || 'You', role: role ?? 'rider',
              origin: { lat: pendingHome.lat, lng: pendingHome.lng, label: homeLabel ?? 'Home' },
              destination: dest,
              pickup: { earliest: isoFromMins(peMin, pickupYmd), latest: isoFromMins(peMin, pickupYmd) },
              arrival: { earliest: isoFromMins(aeMin, arrivalYmd), latest: isoFromMins(alMin, arrivalYmd) },
              seats,
            };
            return (
              <>
                <Text style={styles.reviewSectionLabel}>Route</Text>
                <View style={[styles.reviewMap, { height: 180 }]}>
                  {locked ? (
                    inviteRoutePreviewLoading ? (
                      <ActivityIndicator style={{ flex: 1 }} />
                    ) : inviteRoutePreview?.carpool ? (
                      <CarpoolMap
                        trips={[inviteRoutePreview.carpool.driver, ...inviteRoutePreview.carpool.riders]}
                        carpools={[]}
                        previewCarpools={[inviteRoutePreview.carpool]}
                        meId="preview"
                        selectedId={null}
                        onSelect={() => {}}
                        photosById={{
                          ...Object.fromEntries(
                            inviteRoutePreview.contacts.filter((c) => c.photo_base64).map((c) => [c.id, c.photo_base64 as string]),
                          ),
                          ...(myPhoto ? { preview: myPhoto } : {}),
                        }}
                        avatarsById={{
                          ...Object.fromEntries(
                            inviteRoutePreview.contacts.filter((c) => c.avatar_emoji).map((c) => [c.id, c.avatar_emoji as string]),
                          ),
                          ...(myAvatar ? { preview: myAvatar } : {}),
                        }}
                        height={180}
                      />
                    ) : (
                      <View style={styles.reviewRouteFallback}>
                        <Text style={styles.reviewRouteFallbackText}>
                          {inviteRoutePreview?.reason ?? "Couldn't load the route with this driver — you can still continue."}
                        </Text>
                      </View>
                    )
                  ) : reviewRouteLoading ? (
                    <ActivityIndicator style={{ flex: 1 }} />
                  ) : (
                    <CarpoolMap
                      trips={[previewTrip]}
                      carpools={[]}
                      meId="me"
                      selectedId={null}
                      onSelect={() => {}}
                      previewRoutes={[{ trip: previewTrip, geometry: reviewRoute?.geometry ?? null }]}
                      photosById={myPhoto ? { me: myPhoto } : {}}
                      avatarsById={myAvatar ? { me: myAvatar } : {}}
                      height={180}
                    />
                  )}
                </View>
                {locked && inviteRoutePreview?.carpool && (
                  <>
                    <Text style={styles.reviewSectionLabel}>Itinerary</Text>
                    <Timeline timeline={inviteRoutePreview.carpool.timeline} />
                  </>
                )}
                {/* Just your own two stops (leave, arrive) — no engine-
                    computed carpool exists yet to pull a real multi-stop
                    timeline from (this IS the create-a-brand-new-event
                    flow), but "no itinerary at all until someone else
                    joins" reads as if solo trips were second-class. Same
                    synthesized shape used in the event detail sheet. */}
                {!locked && (
                  <>
                    <Text style={styles.reviewSectionLabel}>Itinerary</Text>
                    <Timeline
                      timeline={[
                        {
                          kind: 'depart', label: role === 'driver' ? 'You depart' : 'You leave',
                          time: previewTrip.pickup.earliest, time_latest: null,
                        },
                        {
                          kind: 'arrive', label: dest.label || 'Arrive',
                          time: previewTrip.arrival.earliest, time_latest: previewTrip.arrival.latest,
                        },
                      ]}
                    />
                  </>
                )}
              </>
            );
          })()}

          {error && <Text style={styles.error}>{error}</Text>}

          <Pressable onPress={confirm} style={[styles.addBtn, submitting && { opacity: 0.6 }]} disabled={submitting}>
            <Text style={styles.addBtnText}>
              {submitting ? 'Saving…' : isEditing ? 'Save changes' : 'Confirm & submit'}
            </Text>
          </Pressable>
          <Pressable onPress={() => setReviewing(false)} style={styles.backBtn}>
            <Text style={styles.backBtnText}>Back to edit</Text>
          </Pressable>
        </ScrollView>
      </View>
    );
  }

  return (
    <View style={styles.sheet}>
      <View style={styles.handleRow}>
        <Text style={styles.title}>
          {locked ? 'Join with invite code' : isEditing ? 'Edit event' : 'New event'}
        </Text>
        <Pressable onPress={onClose} hitSlop={10}>
          <Text style={styles.close}>Cancel</Text>
        </Pressable>
      </View>

      <ScrollView ref={scrollRef} keyboardShouldPersistTaps="handled" keyboardDismissMode="on-drag">
        {locked ? (
          /* Redeeming a code: destination/date/recurrence/times all come from
             the driver's trip and can't be edited here — only Home, seats,
             share preference, and visibility are this rider's own choice. */
          <View style={styles.lockedSummary}>
            <Text style={styles.lockedSummaryTitle}>
              {ICON_RIDER} Joining {prefill?.title || `${prefill?.driverUsername ?? 'a driver'}'s ride`}
            </Text>
            <Text style={styles.lockedSummaryLine}>{ICON_DEST} {dest?.label}</Text>
            <Text style={styles.lockedSummaryLine}>
              📅 {dateStr}{days.length > 0 ? ` · Repeats every ${recurrenceLabel(days)}` : ` · ${recurrenceLabel(days)}`}
            </Text>
            <Text style={styles.lockedSummaryLine}>
              Leave {pickupE} {pickupEAP}–{pickupL} {pickupLAP} · Arrive {arriveE} {arriveEAP}–{arriveL} {arriveLAP}
            </Text>
          </View>
        ) : isEditing ? (
          /* Editing an existing event: role stays fixed (changing it could
             orphan requests already linked to this event) — everything else
             below is fully editable, same as creating a new one. */
          <View style={styles.lockedSummary}>
            <Text style={styles.lockedSummaryTitle}>
              {role === 'driver' ? ICON_DRIVER : ICON_RIDER} Editing your {role} event
            </Text>
          </View>
        ) : template ? (
          /* Starting a new event from a "different day" candidate: role
             fixed (it already complements theirs), everything else below is
             fully editable, same as creating a normal new event. */
          <View style={styles.lockedSummary}>
            <Text style={styles.lockedSummaryTitle}>
              {role === 'driver' ? ICON_DRIVER : ICON_RIDER} New one-time {role} event
            </Text>
            <Text style={styles.lockedSummaryLine}>
              Prefilled to match a candidate available on a different day — edit anything below.
            </Text>
          </View>
        ) : (
          <View onLayout={onFieldLayout('role')}>
            {/* Role */}
            <Text style={styles.label}>I am a…</Text>
            <View style={styles.segment}>
              {(['rider', 'driver'] as Role[]).map((r) => (
                <Pressable
                  key={r}
                  onPress={() => selectRole(r)}
                  style={[
                    styles.segmentBtn, styles.segmentBtnTall, role === r && styles.segmentBtnOn,
                    // Either: this specific button isn't ready for the
                    // account's profile, OR neither button has been picked
                    // at all yet (Review was tapped with no selection) — the
                    // latter highlights BOTH, since either choice is fine,
                    // just one has to be made.
                    (notReadyRole === r || (errorField === 'role' && !role)) && styles.fieldInvalid,
                  ]}
                >
                  <Text style={[styles.segmentText, role === r && styles.segmentTextOn]}>
                    {r === 'driver' ? `${ICON_DRIVER} Driver` : `${ICON_RIDER} Rider`}
                  </Text>
                </Pressable>
              ))}
            </View>
            {notReadyRole && (
              <Text style={styles.roleNotReadyText}>
                {notReadyRole === 'rider'
                  ? "You haven't finished your profile yet — add your name, phone, email, home, and bio before riding."
                  : "You haven't signed up to be a driver yet — add your license and car details on the Driver tab of your profile."}
              </Text>
            )}
          </View>
        )}

        {/* Optional title — purely cosmetic, shown everywhere this event's
            destination used to be the only thing identifying it (this
            event's own row, the Calendar, Confirm/invite-preview screens).
            Not offered while redeeming a code — nothing here is this
            rider's own to name. */}
        {!locked && (
          <View>
            <Text style={styles.label}>Title (optional)</Text>
            <TextInput
              style={styles.input}
              value={title}
              onChangeText={setTitle}
              placeholder={dest?.label || 'e.g. Soccer practice carpool'}
              autoCapitalize="sentences"
            />
          </View>
        )}

        {/* Home — type-ahead + map tap; once set, the whole bar turns green
            and reads as confirmed — tap it to search or pin a different one.
            When redeeming a code, label it explicitly as "Your home" — this is
            always the address of whoever is filling out THIS form (the
            invite's accepter), never the driver who sent the code. */}
        <View onLayout={onFieldLayout('home')}>
        <Text style={styles.label}>🏠 {locked ? 'Your home' : 'Home'}</Text>
        {pendingHome && !editingHome ? (
          <Pressable onPress={() => setEditingHome(true)} style={styles.addressConfirmed}>
            <Text style={styles.addressConfirmedText} numberOfLines={1}>
              🏠 {homeLabel ?? 'Pinned on map'}
            </Text>
            <Text style={styles.addressEditHint}>Tap to edit</Text>
          </Pressable>
        ) : (
          <>
            <TextInput
              style={[styles.input, errorField === 'home' && styles.fieldInvalid]}
              placeholder="Search your home address…"
              value={homeQuery}
              onChangeText={setHomeQuery}
            />
            {homeQuery.trim() === '' && recentHomes.length > 0 && (
              <>
                <Text style={styles.recentLabel}>Recent</Text>
                {recentHomes.map((a, i) => (
                  <Pressable key={`rh${i}`} onPress={() => pickRecentHome(a)} style={styles.geoRow}>
                    <Text style={styles.geoText} numberOfLines={1}>🕘 {a.label}</Text>
                  </Pressable>
                ))}
              </>
            )}
            {homeResults.map((r, i) => (
              <Pressable key={`h${i}`} onPress={() => pickHome(r)} style={styles.geoRow}>
                <Text style={styles.geoText} numberOfLines={1}>📍 {r.label}</Text>
              </Pressable>
            ))}
            <Pressable onPress={onTogglePlacing} style={[styles.placeBtn, pendingHome && styles.placeBtnSet]}>
              <Text style={styles.placeText}>
                {pendingHome
                  ? `🏠 Home set${homeLabel ? `: ${homeLabel}` : ''} — tap to set on map`
                  : '🏠 …or tap here, then tap the map'}
              </Text>
            </Pressable>
          </>
        )}
        </View>

        {!locked && (
          <>
            {/* Destination — type-ahead only; same confirmed/edit pattern as Home. */}
            <View onLayout={onFieldLayout('dest')}>
            <Text style={styles.label}>{ICON_DEST} Destination</Text>
            {dest ? (
              <Pressable onPress={() => { setDest(null); setDestQuery(''); }} style={styles.addressConfirmed}>
                <Text style={styles.addressConfirmedText} numberOfLines={1}>{ICON_DEST} {dest.label}</Text>
                <Text style={styles.addressEditHint}>Tap to edit</Text>
              </Pressable>
            ) : (
              <>
                <TextInput
                  style={[styles.input, errorField === 'dest' && styles.fieldInvalid]}
                  placeholder="Search destination address…"
                  value={destQuery}
                  onChangeText={setDestQuery}
                />
                {destQuery.trim() === '' && recentDests.length > 0 && (
                  <>
                    <Text style={styles.recentLabel}>Recent</Text>
                    {recentDests.map((a, i) => (
                      <Pressable key={`rd${i}`} onPress={() => pickRecentDest(a)} style={styles.geoRow}>
                        <Text style={styles.geoText} numberOfLines={1}>🕘 {a.label}</Text>
                      </Pressable>
                    ))}
                  </>
                )}
                {destResults.map((r, i) => (
                  <Pressable key={`d${i}`} onPress={() => pickDest(r)} style={styles.geoRow}>
                    <Text style={styles.geoText} numberOfLines={1}>📍 {r.label}</Text>
                  </Pressable>
                ))}
              </>
            )}
            </View>

            {/* Date — always shown. For a one-time event it's the event's
                actual date; for a recurring one it's not used by the matcher
                (only the weekday set below is — see backend
                `_normalize_recurring_trip`) but stays visible/editable so the
                section reads as two distinct labeled facts, "Date" and
                "Repeats", instead of one ambiguous combined line. */}
            <View onLayout={onFieldLayout('date')}>
            <Text style={styles.label}>📅 Date</Text>
            <Pressable
              onPress={() => setShowCalendar((v) => !v)}
              style={[styles.input, errorField === 'date' && styles.fieldInvalid]}
            >
              <Text style={styles.dateBoxText}>{dateStr}</Text>
            </Pressable>
            {showCalendar && (
              <CalendarPicker
                valueStr={dateStr}
                onPick={(s) => { setDateStr(s); setShowCalendar(false); Keyboard.dismiss(); }}
                onClose={() => { setShowCalendar(false); Keyboard.dismiss(); }}
              />
            )}

            {/* Repeats — day-of-week picker */}
            <Text style={styles.label}>
              {days.length === 0 ? 'Repeats — One-time' : `Repeats every ${recurrenceLabel(days)}`}
            </Text>
            <View style={styles.dayRow}>
              {DAY_INITIALS.map((d, i) => (
                <Pressable
                  key={i}
                  onPress={() => toggleDay(i)}
                  style={[styles.dayBtn, days.includes(i) && styles.dayBtnOn]}
                >
                  <Text style={[styles.dayText, days.includes(i) && styles.dayTextOn]}>{d}</Text>
                </Pressable>
              ))}
            </View>
            </View>

            {/* Times — 12-hour, each end with its own AM/PM. Leave-from drives
                the other three defaults (see applyPickupEDerived) — the user
                can still freely override any of them afterward. */}
            <View onLayout={onFieldLayout('pickup')}>
            <Text style={styles.label}>{ICON_DRIVER} Leave home between</Text>
            <TimeRange
              from={pickupE} fromAp={pickupEAP} to={pickupL} toAp={pickupLAP}
              onFrom={onPickupEChange} onFromAp={onPickupEAp} onTo={onPickupLChange} onToAp={onPickupLAp}
              fromPlaceholder={defaults.pickupE.hhmm} toPlaceholder={defaults.pickupL.hhmm}
              fromInvalid={errorField === 'pickup'} toInvalid={errorField === 'pickup'}
            />
            </View>
            <View onLayout={onFieldLayout('arrive')}>
            <Text style={styles.label}>{ICON_DEST} Arrive between</Text>
            <TimeRange
              from={arriveE} fromAp={arriveEAP} to={arriveL} toAp={arriveLAP}
              onFrom={onArriveEChange} onFromAp={onArriveEAp} onTo={onArriveLChange} onToAp={onArriveLAp}
              fromPlaceholder={defaults.arriveE.hhmm} toPlaceholder={defaults.arriveL.hhmm}
              fromInvalid={errorField === 'arrive'} toInvalid={errorField === 'arrive'}
            />
            </View>
          </>
        )}

        {/* Seats */}
        <Text style={styles.label}>{seatsLabel}</Text>
        <View style={styles.stepper}>
          <Pressable onPress={() => setSeats((s) => Math.max(1, s - 1))} style={styles.stepBtn}>
            <Text style={styles.stepBtnText}>−</Text>
          </Pressable>
          <Text style={styles.stepValue}>{seats}</Text>
          <Pressable onPress={() => setSeats((s) => Math.min(6, s + 1))} style={styles.stepBtn}>
            <Text style={styles.stepBtnText}>+</Text>
          </Pressable>
        </View>

        {/* Visibility — tap either side to switch, like the role picker above.
            Locked (redeeming a code) to whatever the driver's own event is:
            joining a private driver's ride as a "public, discoverable" rider
            event makes no sense, since you're already locked into that one
            driver via the code. */}
        <Text style={styles.label}>Visibility</Text>
        {locked ? (
          <View style={[styles.visibilityBtn, isPrivate ? styles.visibilityBtnOnPrivate : styles.visibilityBtnOnPublic, { flex: undefined }]}>
            <Text style={[styles.visibilityTitle, styles.visibilityTitleOn]}>
              {isPrivate ? '🔒 Private' : '🌐 Public'}
            </Text>
            <Text style={[styles.visibilityBody, styles.visibilityBodyOn]}>
              Matches {prefill?.driverUsername ?? 'the driver'}'s own visibility — not editable here
            </Text>
          </View>
        ) : (
          <View style={styles.visibilityRow}>
            <Pressable
              onPress={() => setIsPrivate(false)}
              style={[styles.visibilityBtn, !isPrivate && styles.visibilityBtnOnPublic]}
            >
              <Text style={[styles.visibilityTitle, !isPrivate && styles.visibilityTitleOn]}>🌐 Public</Text>
              <Text style={[styles.visibilityBody, !isPrivate && styles.visibilityBodyOn]}>
                Anyone heading the same way can find this
              </Text>
            </Pressable>
            <Pressable
              onPress={() => setIsPrivate(true)}
              style={[styles.visibilityBtn, isPrivate && styles.visibilityBtnOnPrivate]}
            >
              <Text style={[styles.visibilityTitle, isPrivate && styles.visibilityTitleOn]}>🔒 Private</Text>
              <Text style={[styles.visibilityBody, isPrivate && styles.visibilityBodyOn]}>
                Hidden from candidate matching — share your invite code instead
              </Text>
            </Pressable>
          </View>
        )}

        {/* Sharing preference (riders only) */}
        {role === 'rider' && (
          <Pressable onPress={() => setShareOk((v) => !v)} style={styles.checkRow}>
            <View style={[styles.checkbox, shareOk && styles.checkboxOn]}>
              {shareOk && <Text style={styles.checkboxTick}>✓</Text>}
            </View>
            <Text style={styles.checkLabel}>OK to share the car with other riders</Text>
          </Pressable>
        )}

        {error && <Text style={styles.error}>{error}</Text>}

        <Pressable onPress={review} style={styles.addBtn}>
          <Text style={styles.addBtnText}>Review</Text>
        </Pressable>
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  sheet: {
    position: 'absolute', left: 0, right: 0, bottom: 0, height: '72%',
    backgroundColor: '#fff', borderTopLeftRadius: 18, borderTopRightRadius: 18,
    paddingHorizontal: 20, paddingTop: 12, paddingBottom: 20,
    shadowColor: '#000', shadowOffset: { width: 0, height: -2 }, shadowOpacity: 0.15,
    shadowRadius: 12, elevation: 12,
  },
  handleRow: {
    flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8,
  },
  title: { fontSize: 18, fontFamily: 'Nunito_700Bold', fontWeight: '700', color: '#111' },
  close: { fontSize: 15, color: '#3B6FF0', fontFamily: 'Nunito_600SemiBold', fontWeight: '600' },

  label: { fontSize: 13, fontFamily: 'Nunito_600SemiBold', fontWeight: '600', color: '#475569', marginTop: 12, marginBottom: 6 },
  input: {
    borderWidth: 1, borderColor: '#d1d5db', borderRadius: 10, paddingHorizontal: 12,
    paddingVertical: 10, fontSize: 15, color: '#111',
  },
  dateBoxText: { fontSize: 15, color: '#111' },

  geoRow: { paddingVertical: 10, borderBottomWidth: 1, borderBottomColor: '#f1f5f9' },
  geoText: { fontSize: 14, color: '#334155' },
  recentLabel: { fontSize: 11, fontFamily: 'Nunito_700Bold', fontWeight: '700', color: '#94a3b8', marginTop: 4, textTransform: 'uppercase' },

  // A chosen address: the whole bar reads as "confirmed" (green); tap to edit.
  addressConfirmed: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between',
    borderWidth: 1, borderColor: '#86efac', backgroundColor: '#f0fdf4',
    borderRadius: 10, paddingHorizontal: 12, paddingVertical: 11,
  },
  addressConfirmedText: { flex: 1, fontSize: 15, color: '#15803d', fontFamily: 'Nunito_700Bold', fontWeight: '700', marginRight: 8 },
  addressEditHint: { fontSize: 12, color: '#16a34a', fontFamily: 'Nunito_600SemiBold', fontWeight: '600' },

  segment: { flexDirection: 'row', gap: 8 },
  segmentBtn: {
    flex: 1, paddingVertical: 10, borderRadius: 10, borderWidth: 1, borderColor: '#d1d5db',
    alignItems: 'center', backgroundColor: '#fff',
  },
  segmentBtnOn: { backgroundColor: '#eef2ff', borderColor: '#4f46e5' },
  segmentBtnTall: { paddingVertical: 22 },
  segmentText: { fontSize: 14, color: '#475569', fontFamily: 'Nunito_600SemiBold', fontWeight: '600' },
  segmentTextOn: { color: '#4f46e5' },
  // A validation failure outlines its own section in red, instead of a
  // generic message at the bottom the user has to go hunting from.
  fieldInvalid: { borderColor: '#dc2626', borderWidth: 1.5 },
  roleNotReadyText: { color: '#b91c1c', fontSize: 12, marginTop: 6 },

  visibilityRow: { flexDirection: 'row', gap: 8 },
  visibilityBtn: {
    flex: 1, padding: 10, borderRadius: 10, borderWidth: 1, borderColor: '#d1d5db',
    backgroundColor: '#fff',
  },
  visibilityBtnOnPublic: { backgroundColor: '#eff6ff', borderColor: '#3B6FF0' },
  visibilityBtnOnPrivate: { backgroundColor: '#f5f3ff', borderColor: '#7c3aed' },
  visibilityTitle: { fontSize: 14, fontFamily: 'Nunito_700Bold', fontWeight: '700', color: '#475569' },
  visibilityTitleOn: { color: '#111' },
  visibilityBody: { fontSize: 11, color: '#94a3b8', marginTop: 3 },
  visibilityBodyOn: { color: '#475569' },

  lockedSummary: {
    backgroundColor: '#eef2ff', borderRadius: 14, padding: 18,
    borderWidth: 1, borderColor: '#c7d2fe', marginBottom: 4,
  },
  lockedSummaryTitle: { fontSize: 17, fontFamily: 'Nunito_700Bold', fontWeight: '700', color: '#3730a3', marginBottom: 8 },
  lockedSummaryLine: { fontSize: 15, color: '#4338ca', marginTop: 4, lineHeight: 21 },

  calendar: {
    marginTop: 8, borderWidth: 1, borderColor: '#d1d5db', borderRadius: 12, padding: 10,
    backgroundColor: '#f9fafb',
  },
  calendarHeader: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginBottom: 6 },
  calendarNav: { fontSize: 20, fontFamily: 'Nunito_800ExtraBold', fontWeight: '800', color: '#4f46e5', paddingHorizontal: 10 },
  calendarTitle: { fontSize: 14, fontFamily: 'Nunito_700Bold', fontWeight: '700', color: '#111' },
  calendarWeekRow: { flexDirection: 'row' },
  calendarWeekday: { flex: 1, textAlign: 'center', fontSize: 11, fontFamily: 'Nunito_700Bold', fontWeight: '700', color: '#94a3b8' },
  calendarGrid: { flexDirection: 'row', flexWrap: 'wrap' },
  calendarCell: {
    width: '14.28%', aspectRatio: 1, alignItems: 'center', justifyContent: 'center',
    borderRadius: 8,
  },
  calendarCellOn: { backgroundColor: '#4f46e5' },
  calendarCellToday: { borderWidth: 1, borderColor: '#4f46e5' },
  calendarCellText: { fontSize: 13, color: '#334155' },
  calendarCellTextOn: { color: '#fff', fontFamily: 'Nunito_700Bold', fontWeight: '700' },
  calendarClose: { marginTop: 6, alignItems: 'center', paddingVertical: 6 },
  calendarCloseText: { fontSize: 13, color: '#3B6FF0', fontFamily: 'Nunito_600SemiBold', fontWeight: '600' },

  placeBtn: {
    marginTop: 8, borderWidth: 1, borderColor: '#d1d5db', borderRadius: 10, padding: 12,
    backgroundColor: '#f9fafb',
  },
  placeBtnSet: { borderColor: '#16a34a', backgroundColor: '#f0fdf4' },
  placeText: { fontSize: 14, color: '#334155' },

  dayRow: { flexDirection: 'row', justifyContent: 'space-between' },
  dayBtn: {
    width: 40, height: 40, borderRadius: 20, borderWidth: 1, borderColor: '#d1d5db',
    alignItems: 'center', justifyContent: 'center', backgroundColor: '#fff',
  },
  dayBtnOn: { backgroundColor: '#4f46e5', borderColor: '#4f46e5' },
  dayText: { fontSize: 14, fontFamily: 'Nunito_700Bold', fontWeight: '700', color: '#475569' },
  dayTextOn: { color: '#fff' },

  timeRow: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  timeField: { flex: 1, flexDirection: 'row', alignItems: 'center', gap: 4 },
  timeInput: {
    flex: 1, borderWidth: 1, borderColor: '#d1d5db', borderRadius: 10, paddingHorizontal: 6,
    paddingVertical: 10, fontSize: 15, color: '#111', textAlign: 'center',
  },
  timeInputInvalid: { borderColor: '#dc2626', borderWidth: 1.5 },
  dash: { fontSize: 16, color: '#94a3b8' },
  apFlip: {
    paddingHorizontal: 9, paddingVertical: 10, borderRadius: 9,
    backgroundColor: '#eef2ff', borderWidth: 1, borderColor: '#c7d2fe',
  },
  apFlipText: { fontSize: 13, fontFamily: 'Nunito_800ExtraBold', fontWeight: '800', color: '#4f46e5' },

  stepper: { flexDirection: 'row', alignItems: 'center', gap: 16 },
  stepBtn: {
    width: 44, height: 44, borderRadius: 10, borderWidth: 1, borderColor: '#d1d5db',
    alignItems: 'center', justifyContent: 'center', backgroundColor: '#fff',
  },
  stepBtnText: { fontSize: 22, color: '#111' },
  stepValue: { fontSize: 18, fontFamily: 'Nunito_700Bold', fontWeight: '700', color: '#111', minWidth: 24, textAlign: 'center' },

  checkRow: { flexDirection: 'row', alignItems: 'center', marginTop: 14, gap: 10 },
  checkbox: {
    width: 24, height: 24, borderRadius: 6, borderWidth: 2, borderColor: '#cbd5e1',
    alignItems: 'center', justifyContent: 'center', backgroundColor: '#fff',
  },
  checkboxOn: { backgroundColor: '#4f46e5', borderColor: '#4f46e5' },
  checkboxTick: { color: '#fff', fontSize: 15, fontFamily: 'Nunito_800ExtraBold', fontWeight: '800' },
  checkLabel: { fontSize: 14, color: '#334155', flex: 1 },

  error: { color: '#b91c1c', fontSize: 13, marginTop: 10 },

  addBtn: {
    marginTop: 18, backgroundColor: '#3B6FF0', borderRadius: 10, paddingVertical: 14,
    alignItems: 'center',
  },
  addBtnText: { color: '#fff', fontSize: 16, fontFamily: 'Nunito_700Bold', fontWeight: '700' },

  reviewSectionLabel: { fontSize: 13, color: '#64748b', fontFamily: 'Nunito_700Bold', fontWeight: '700', marginTop: 16, marginBottom: 8 },
  reviewMap: {
    borderRadius: 12, overflow: 'hidden', marginBottom: 8,
    backgroundColor: '#f1f5f9', alignItems: 'center', justifyContent: 'center',
  },
  reviewRouteFallback: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: 16 },
  reviewRouteFallbackText: { fontSize: 13, color: '#64748b', textAlign: 'center' },
  backBtn: { marginTop: 10, paddingVertical: 12, alignItems: 'center' },
  backBtnText: { color: '#3B6FF0', fontSize: 15, fontFamily: 'Nunito_600SemiBold', fontWeight: '600' },

  placingBar: {
    position: 'absolute', left: 0, right: 0, bottom: 0,
    flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center',
    backgroundColor: '#b91c1c', paddingHorizontal: 20, paddingVertical: 16,
  },
  placingText: { color: '#fff', fontSize: 15, fontFamily: 'Nunito_600SemiBold', fontWeight: '600' },
  placingCancel: { color: '#fee2e2', fontSize: 15, fontFamily: 'Nunito_700Bold', fontWeight: '700' },
});
