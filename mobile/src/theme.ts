/**
 * Shared visual language for the carpool UI.
 *
 * SHAPE identifies a role (driver/rider/destination icons); the map draws
 * every route in ONE soft-azure line (PREVIEW_ROUTE).
 */

// Neutral roles (not tied to a carpool).
export const UNASSIGNED_DRIVER = '#1e293b'; // slate — a driver before/without a match
export const UNMATCHED_RIDER = '#94a3b8'; // gray — a rider nobody could carry
// The map's one route color — a soft, light azure (single-hue direction: the
// map is blues only, no green route line; the line reads as a gentle path, not
// a bold stripe).
export const PREVIEW_ROUTE = '#6BA6F5';

// Role icons (used in map markers, legend, and cards).
export const ICON_DRIVER = '🚗';
export const ICON_RIDER = '👤';
export const ICON_DEST = '🏁';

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
export function nextOccurrence(days: number[], lastTimeIso?: string): Date {
  const today = new Date();
  for (let i = 0; i < 7; i++) {
    const d = new Date(today.getFullYear(), today.getMonth(), today.getDate() + i);
    if (!days.includes(d.getDay())) continue;
    if (i === 0 && lastTimeIso) {
      // Today only counts while the occurrence is still ahead — at 5 PM a
      // daily 7:30 AM event's "next occurrence" is TOMORROW, not the ride
      // that already happened this morning. `lastTimeIso` is the occurrence's
      // last relevant moment (lets-out time for two-way, else arrive-by).
      const [h, m] = [Number(lastTimeIso.slice(11, 13)), Number(lastTimeIso.slice(14, 16))];
      const endToday = new Date(d.getFullYear(), d.getMonth(), d.getDate(), h, m);
      if (endToday.getTime() < Date.now()) continue;
    }
    return d;
  }
  return today; // unreachable for non-empty `days`
}

/** `nextOccurrence(days)`, formatted like `dateLabel` ("Tue, Jun 30"). */
export function nextOccurrenceLabel(days: number[], lastTimeIso?: string): string {
  const d = nextOccurrence(days, lastTimeIso);
  return `${DAY_NAMES[d.getDay()]}, ${MONTH_NAMES[d.getMonth()]} ${d.getDate()}`;
}

/** A stable, friendly color for a name's avatar circle — same name, same
 * color, everywhere (groups, friends, member lists). */
// Per-person identity colors (avatars). Azure-led but kept distinct so
// different people still read apart at a glance.
const AVATAR_PALETTE = ['#4A90E2', '#7C3AED', '#0D9488', '#EA580C', '#0891b2', '#DB2777', '#CA8A04', '#dc2626'];
export function avatarColor(name: string): string {
  let h = 0;
  for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) | 0;
  return AVATAR_PALETTE[Math.abs(h) % AVATAR_PALETTE.length];
}

/** SchlApp design tokens — warm and family-friendly in SHAPE and layout
 * (the Life360 north star: floating pills, big rounded sheets, soft
 * shadows), with the app's original blue accent and clean slate neutrals.
 * New UI should compose these instead of restating hex codes. */
export const UI = {
  bg: '#f7f8fc',
  card: '#ffffff',
  cardBorder: '#e2e8f0',
  accent: '#4A90E2',        // azure — THE brand color
  accentDeep: '#2F6FD6',    // pressed / stronger azure
  accentLight: '#8FBEF5',   // lighter azure — gradient ends, highlights
  accentSoft: '#eaf2fe',    // soft azure fill behind accent text
  textPrimary: '#0f172a',
  textSecondary: '#64748b',
  muted: '#94a3b8',
  danger: '#dc2626',
  dangerSoft: '#fef2f2',
  success: '#4A90E2',
  successSoft: '#eaf2fe',
  warning: '#d97706',
  warningSoft: '#eaf2fe',
  radius: 20,               // big, huggable corners
  radiusSmall: 12,
} as const;

// Gradient stops the app leans on to signal tops/bottoms and highlight titles
// (see src/Gradient.tsx). Blues only, per the current single-hue direction.
export const GRAD = {
  // A soft azure that fades to white — for header/title backdrops. Kept light
  // and rendered with MANY bands (pass steps={40}) so it reads as one smooth
  // wash, not visible stripes.
  headerFade: ['#d8e7fc', '#ffffff'] as [string, string],
  // The "this is YOUR ride" highlight — the SAME soft blue used on itinerary
  // rows you're part of, fading to white on the right. Carries dark text, not
  // white (it's a tint, not a solid fill).
  mineFade: ['#d3e5fb', '#ffffff'] as [string, string],
} as const;

/** The app's button look — soft, not a bold solid-color fill. A gentle blue
 * pill with deep-blue medium-weight text (Life360-ish); reused across CTAs
 * and Save buttons so they all read the same, quieter way. Spread the objects:
 * `style={BTN.soft}` / `<Text style={BTN.softText}>`. */
export const BTN = {
  soft: {
    backgroundColor: '#e6effc', borderRadius: 16, paddingVertical: 14,
    paddingHorizontal: 18, alignItems: 'center' as const,
  },
  softText: { color: '#2F6FD6', fontSize: 15, fontWeight: '700' as const },
} as const;

/** Section subheadings ("Your events", "2 families", "Getting there"). Bold,
 * near-black, sentence case — NOT the old gray ALL-CAPS letter-spaced label.
 * Compose it and add each spot's own margins:
 * `sectionLabel: { ...SUBHEAD, marginTop: 20, marginBottom: 6 }`. */
export const SUBHEAD = {
  fontSize: 17,
  color: '#0f172a',
  fontWeight: '800' as const,
} as const;

/** The quieter subtitle used INSIDE a detail screen ("Getting there",
 * "Your plan", "2 families") — visually subordinate to that screen's own
 * 20pt title, where the big black SUBHEAD would compete with it. */
export const SUBHEAD_SM = {
  fontSize: 15,
  color: '#475569',
  fontWeight: '700' as const,
} as const;

/** The soft drop-shadow every floating pill/card wears. Spread on a style
 * object: `{ ...UI_SHADOW }` (elevation covers Android). */
export const UI_SHADOW = {
  shadowColor: '#1e293b',
  shadowOpacity: 0.1,
  shadowRadius: 12,
  shadowOffset: { width: 0, height: 4 },
  elevation: 4,
} as const;
