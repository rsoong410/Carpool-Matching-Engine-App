/**
 * Shared visual language for the carpool UI.
 *
 * The golden rule: COLOR identifies a carpool, SHAPE identifies a role. The map
 * and the result cards both import from here so a route's color always matches
 * its card's swatch — carpool i gets carpoolColor(i) in both places.
 */

// Distinct, reasonably colorblind-friendly hues, one per carpool (cycled).
export const CARPOOL_COLORS = [
  '#0d9488', // teal
  '#4f46e5', // indigo
  '#d97706', // amber
  '#db2777', // pink
  '#0891b2', // cyan
  '#65a30d', // lime
];

export const carpoolColor = (i: number) =>
  CARPOOL_COLORS[i % CARPOOL_COLORS.length];

// Neutral roles (not tied to a carpool).
export const UNASSIGNED_DRIVER = '#1e293b'; // slate — a driver before/without a match
export const UNMATCHED_RIDER = '#9ca3af'; // gray — a rider nobody could carry
export const DESTINATION = '#334155'; // dark slate — shared destinations
// Same amber used everywhere else in the app for "Unconfirmed" status text —
// a solo (unmatched) route on the map uses this too, so the map's color
// reads consistently with the rest of the UI (green = confirmed carpool,
// this amber = not yet).
export const UNCONFIRMED_ROUTE = '#b45309';
// Same green used everywhere else for "Confirmed" status text — a route
// preview that's already a real/settled plan (e.g. the new-event review
// screen, an invite-code preview with the driver's confirmed passengers)
// uses this too, distinct from both a matched carpool's color-cycle swatch
// and the amber unconfirmed/pending color.
export const PREVIEW_ROUTE = '#15803d';

// Role icons (used in map markers, legend, and cards).
export const ICON_DRIVER = '🚗';
export const ICON_RIDER = '👤';
export const ICON_DEST = '🏁';

/** What to actually CALL a trip everywhere it's shown (event rows, the
 * Calendar, Confirm/invite-preview screens) — the user's own chosen title
 * when they set one, else the destination's label, same fallback chain
 * every one of those spots used to duplicate individually. */
export function tripTitle(trip: { title?: string | null; destination: { label?: string } }): string {
  return trip.title?.trim() || trip.destination.label || 'Destination';
}

// --- recurrence ------------------------------------------------------------
// Weekday indices are 0=Sun .. 6=Sat (matching JS Date.getDay()).
export const DAY_INITIALS = ['S', 'M', 'T', 'W', 'T', 'F', 'S'];
export const DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

/** Human label for a set of repeat days. [] = one-time. */
export function recurrenceLabel(days: number[]): string {
  if (days.length === 0) return 'One-time';
  const s = [...days].sort((a, b) => a - b);
  const eq = (xs: number[]) => xs.length === s.length && xs.every((v, i) => v === s[i]);
  if (eq([1, 2, 3, 4, 5])) return 'Weekdays';
  if (eq([0, 6])) return 'Weekends';
  if (s.length === 7) return 'Every day';
  return s.map((d) => DAY_NAMES[d]).join(', ');
}

// --- time formatting -------------------------------------------------------
/** "2026-06-23T19:35:00" -> "7:35 PM" (12-hour with AM/PM) */
export const hhmm = (iso: string) => {
  const h = Number(iso.slice(11, 13));
  const ap = h < 12 ? 'AM' : 'PM';
  const h12 = ((h + 11) % 12) + 1;
  return `${h12}:${iso.slice(14, 16)} ${ap}`;
};

const hm = (iso: string) => {
  const h12 = ((Number(iso.slice(11, 13)) + 11) % 12) + 1;
  return `${h12}:${iso.slice(14, 16)}`;
};
const meridiem = (iso: string) => (Number(iso.slice(11, 13)) < 12 ? 'AM' : 'PM');

/**
 * A time, or a grace range when `latest` differs: "7:00 PM" or "12:00–12:03 PM".
 * Shares the AM/PM when both ends agree (compact); spells both out otherwise.
 */
export const hhmmRange = (iso: string, latest?: string | null) => {
  if (!latest || hhmm(latest) === hhmm(iso)) return hhmm(iso);
  return meridiem(iso) === meridiem(latest)
    ? `${hm(iso)}–${hm(latest)} ${meridiem(iso)}`
    : `${hhmm(iso)} to ${hhmm(latest)}`;
};

/** A {earliest, latest} window -> "7:35–7:55 AM" */
export const windowStr = (w: { earliest: string; latest: string }) =>
  hhmmRange(w.earliest, w.latest);

export const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** "2026-06-29T07:30:00" -> "Mon, Jun 29" — parsed straight from the ISO
 * string's date portion (not `new Date(iso).getDay()`) so it can't drift a
 * day from timezone conversion. Only meaningful for a ONE-TIME event. */
export const dateLabel = (iso: string) => {
  const y = Number(iso.slice(0, 4));
  const mo = Number(iso.slice(5, 7));
  const d = Number(iso.slice(8, 10));
  // Day-of-week via a date-only UTC instant — never affected by local zone.
  const weekday = new Date(Date.UTC(y, mo - 1, d)).getUTCDay();
  return `${DAY_NAMES[weekday]}, ${MONTH_NAMES[mo - 1]} ${d}`;
};

/** The next calendar date (today included) whose weekday is in `days`.
 *
 * A RECURRING event's stored pickup/arrival date is an internal anchor the
 * backend re-dates every recurring trip to, purely so two compatible
 * recurring trips created on different real-world days still line up for
 * feasibility math (`_RECURRENCE_ANCHOR` in the backend's `db.py`) — it is
 * NOT the date the user actually picked, and showing it literally reads as
 * "this event started on some past/arbitrary day," which is wrong and
 * confusing. For display, always derive a recurring event's date from
 * `days` + today instead of trusting the stored timestamp's date portion. */
export function nextOccurrence(days: number[]): Date {
  const today = new Date();
  for (let i = 0; i < 7; i++) {
    const d = new Date(today.getFullYear(), today.getMonth(), today.getDate() + i);
    if (days.includes(d.getDay())) return d;
  }
  return today; // unreachable for non-empty `days`
}

/** `nextOccurrence(days)`, formatted like `dateLabel` ("Tue, Jun 30"). */
export function nextOccurrenceLabel(days: number[]): string {
  const d = nextOccurrence(days);
  return `${DAY_NAMES[d.getDay()]}, ${MONTH_NAMES[d.getMonth()]} ${d.getDate()}`;
}

/** A stable, friendly color for a name's avatar circle — same name, same
 * color, everywhere (groups, friends, member lists). */
const AVATAR_PALETTE = ['#3B6FF0', '#7C3AED', '#16A34A', '#EA580C', '#0D9488', '#DB2777', '#CA8A04', '#DC2626'];
export function avatarColor(name: string): string {
  let h = 0;
  for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) | 0;
  return AVATAR_PALETTE[Math.abs(h) % AVATAR_PALETTE.length];
}

/** Design tokens (Life360-inspired): one background, white cards with a
 * 16px radius, a single blue accent, consistent section headers. New UI
 * should compose these instead of restating hex codes. */
export const UI = {
  bg: '#f7f8fc',
  card: '#ffffff',
  cardBorder: '#e2e8f0',
  accent: '#3B6FF0',
  accentSoft: '#eff6ff',
  textPrimary: '#0f172a',
  textSecondary: '#64748b',
  muted: '#94a3b8',
  danger: '#dc2626',
  success: '#16a34a',
  warning: '#d97706',
  radius: 16,
} as const;
