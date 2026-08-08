/**
 * The weekly prompt — "Plan your week."
 *
 * A Life360-style planner: pick a week (‹ Week of Jul 13 ›), tap a day bubble
 * (every day the event runs — past days show but are disabled), and answer for
 * THAT day. Going THERE and coming BACK are separate choices ("Both ways /
 * There only / Back only / Skip") — some kids get picked up early — and the
 * drive questions / pickup time only appear for the legs you're actually on.
 * Saving sends the touched days in one batch to
 * POST /group-events/{id}/weekly-schedule; the backend turns it into per-date
 * answers and re-plans every touched day.
 */

import { useEffect, useMemo, useState } from 'react';
import {
  Alert, KeyboardAvoidingView, Modal, Platform, Pressable, ScrollView, StyleSheet, Text, View,
} from 'react-native';

import { submitWeeklySchedule } from './api';
import { Segmented, StepRow } from './controls';
import { Gradient } from './Gradient';
import { EMPTY_TIME, isoToTimeInput, TimeField, TimeInput, timeInputToIso } from './TimeField';
import { DAY_NAMES, GRAD, MONTH_NAMES, UI } from './theme';
import { GroupEvent, WeeklyDayIn, WeeklyPromptEvent } from './types';

type DriveAnswer = 'yes' | 'no' | 'unsure' | null;
// Which legs the family is on that day. 'both'/'out'/'ret' ride; 'skip' sits out.
type Ways = 'both' | 'out' | 'ret' | 'skip';

type DayDraft = {
  ways: Ways;
  driveOut: DriveAnswer;
  driveRet: DriveAnswer;
  time: TimeInput;      // this day's pickup time (return legs)
  timeTouched: boolean; // only send a time the family actually set/confirmed
  outTime: TimeInput;   // this day's earliest-we-can-leave (outbound)
  outTouched: boolean;
  riders: number;       // how many of us ride that day (party size)
  seatsOut: number;     // open seats if we drive the DROP-OFF that day
  seatsRet: number;     // open seats if we drive the PICK-UP that day
};

const FULL_DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const pad = (n: number) => String(n).padStart(2, '0');
const isoOf = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
// Monday-first ordering key (Mon=0 … Sun=6), so a week reads Mon→Fri.
const weekOrder = (w: number) => (w + 6) % 7;
// The date of weekday `w` (0=Sun..6=Sat) within the week whose Monday is `monday`.
function dateForWeekday(monday: Date, w: number): Date {
  const x = new Date(monday);
  x.setDate(monday.getDate() + weekOrder(w));
  return x;
}

/** A labeled question with its segmented answer stacked below. */
function DriveQuestion({ label, value, onChange }: {
  label: string;
  value: DriveAnswer;
  onChange: (v: DriveAnswer) => void;
}) {
  return (
    <View style={styles.qBlock}>
      <Text style={styles.qLabel}>{label}</Text>
      <Segmented<Exclude<DriveAnswer, null>>
        options={[{ v: 'yes', label: 'Yes' }, { v: 'no', label: 'No' }, { v: 'unsure', label: 'Not sure' }]}
        value={value}
        onChange={onChange}
      />
    </View>
  );
}

export function WeeklyPromptSheet({
  owner,
  event,
  weekStart,
  defaultRiders,
  defaultSeats,
  onClose,
  onSubmitted,
}: {
  owner: string;
  event: WeeklyPromptEvent;
  weekStart: string;
  // My standing party size / offered seats (from my participation) — each day
  // starts here and can be nudged up or down.
  defaultRiders: number;
  defaultSeats: number;
  onClose: () => void;
  // The refreshed event (per-date answers + re-solved plan already applied).
  onSubmitted: (ge: GroupEvent) => void;
}) {
  const defaultTime: TimeInput = useMemo(() => {
    const iso = event.my_ret_leave_at ?? event.default_ret_leave_at;
    return iso ? isoToTimeInput(iso) : EMPTY_TIME;
  }, [event]);
  // My standing "earliest we can leave" — parents heading to work at
  // different times set this per day; it bounds when a driver can get them.
  const defaultOutTime: TimeInput = useMemo(
    () => (event.my_out_earliest_leave ? isoToTimeInput(event.my_out_earliest_leave) : EMPTY_TIME),
    [event],
  );

  // EVERY weekday this event runs on, Mon→Fri order — from the event's own
  // pattern, NOT this week's remaining occ_dates (which drop pre-creation
  // days: a Mon–Fri event created on a Wednesday only had Wed–Fri dates, so
  // Monday and Tuesday bubbles were missing entirely).
  const weekdays = useMemo(() => {
    if (event.days.length) return [...event.days].sort((a, b) => weekOrder(a) - weekOrder(b));
    const set = new Set<number>();
    event.occ_dates.forEach((iso) => {
      const y = Number(iso.slice(0, 4)), mo = Number(iso.slice(5, 7)), da = Number(iso.slice(8, 10));
      set.add(new Date(Date.UTC(y, mo - 1, da)).getUTCDay());
    });
    const arr = [...set].sort((a, b) => weekOrder(a) - weekOrder(b));
    return arr.length ? arr : [1, 2, 3, 4, 5];
  }, [event.days, event.occ_dates]);

  // The Monday of the week currently being planned (advance with ‹ ›).
  const [viewedMonday, setViewedMonday] = useState<Date>(() => {
    const [y, mo, da] = weekStart.split('-').map(Number);
    return new Date(y, mo - 1, da);
  });
  // This week is the earliest you can plan — don't page back into the past (it
  // would write orphan per-date rows for already-frozen occurrences).
  const firstMondayMs = useMemo(() => {
    const [y, mo, da] = weekStart.split('-').map(Number);
    return new Date(y, mo - 1, da).getTime();
  }, [weekStart]);
  const canPrevWeek = viewedMonday.getTime() > firstMondayMs;

  // A day you can't plan: already past, or (this week) not a real occurrence
  // (the series was created mid-week). Shown grayed, not hidden.
  const todayIso = isoOf(new Date());
  const isFirstWeek = isoOf(viewedMonday) === weekStart;
  function dayDisabled(w: number): boolean {
    const iso = isoOf(dateForWeekday(viewedMonday, w));
    if (iso < todayIso) return true;
    if (isFirstWeek && event.occ_dates.length > 0 && !event.occ_dates.includes(iso)) return true;
    return false;
  }

  // Which weekday's panel is open — always a plannable one.
  const [selectedWeekday, setSelectedWeekday] = useState<number>(() => {
    const todayDow = new Date().getDay();
    if (weekdays.includes(todayDow) && !dayDisabled(todayDow)) return todayDow;
    return weekdays.find((w) => !dayDisabled(w)) ?? weekdays[0];
  });
  // Changing weeks can land the selection on a disabled day — hop to the first
  // plannable one in the new week.
  useEffect(() => {
    if (dayDisabled(selectedWeekday)) {
      const next = weekdays.find((w) => !dayDisabled(w));
      if (next != null) setSelectedWeekday(next);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [viewedMonday]);

  const defaultDraft: DayDraft = useMemo(
    () => ({
      ways: 'both', driveOut: null, driveRet: null,
      time: defaultTime, timeTouched: false,
      outTime: defaultOutTime, outTouched: false,
      riders: defaultRiders, seatsOut: defaultSeats, seatsRet: defaultSeats,
    }),
    [defaultTime, defaultOutTime, defaultRiders, defaultSeats],
  );
  // Per-date drafts, keyed by real ISO date (so different weeks don't collide).
  const [days, setDays] = useState<Record<string, DayDraft>>({});
  const [busy, setBusy] = useState(false);

  const selectedDate = dateForWeekday(viewedMonday, selectedWeekday);
  const selectedIso = isoOf(selectedDate);
  const d = days[selectedIso] ?? defaultDraft;

  function patch(p: Partial<DayDraft>) {
    setDays((prev) => ({ ...prev, [selectedIso]: { ...(prev[selectedIso] ?? defaultDraft), ...p } }));
  }

  function stepWeek(dir: -1 | 1) {
    if (dir < 0 && !canPrevWeek) return;
    setViewedMonday((m) => {
      const x = new Date(m);
      x.setDate(m.getDate() + dir * 7);
      return x;
    });
  }

  async function submit() {
    // ONLY submit days the family actually touched this session. An untouched
    // day is omitted (not restated with defaults) — otherwise Save would silently
    // wipe a per-date skip / pickup time / drive answer set earlier via the day
    // sheet, which the weekly prompt never loads and so can't show. Keyed by real
    // ISO date and scoped to the viewed week, so other weeks' drafts don't leak.
    const body: WeeklyDayIn[] = [];
    for (const w of weekdays) {
      const dt = dateForWeekday(viewedMonday, w);
      const iso = isoOf(dt);
      const dr = days[iso];
      if (!dr) continue; // untouched — leave any prior per-date answers intact
      if (dr.ways === 'skip') { body.push({ occ_date: iso, riding: false }); continue; }
      const goesThere = dr.ways !== 'ret';
      const goesBack = event.two_way && dr.ways !== 'out';
      const out: WeeklyDayIn = {
        occ_date: iso, riding: true,
        ride_leg: event.two_way ? (dr.ways === 'both' ? 'both' : dr.ways === 'out' ? 'outbound' : 'return') : 'outbound',
        can_drive_out: goesThere ? dr.driveOut : null,
        can_drive_ret: goesBack ? dr.driveRet : null,
        ride_count: dr.riders,
        seats_offered: dr.seatsOut, seats_offered_ret: dr.seatsRet,
      };
      // timeInputToIso wants "M/D/YYYY"; anchor times on that real day.
      const dateStr = `${dt.getMonth() + 1}/${dt.getDate()}/${dt.getFullYear()}`;
      if (goesBack && dr.timeTouched) {
        const timeIso = timeInputToIso(dateStr, dr.time);
        if (timeIso) out.ret_leave_at = timeIso;
      }
      if (goesThere && dr.outTouched) {
        const outIso = timeInputToIso(dateStr, dr.outTime);
        if (outIso) out.out_earliest_leave = outIso;
      }
      body.push(out);
    }
    setBusy(true);
    try {
      const ge = await submitWeeklySchedule(owner, event.group_event_id, body, isoOf(viewedMonday));
      onSubmitted(ge);
      onClose();
    } catch (e) {
      Alert.alert("Couldn't save your week", e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  const emoji = event.emoji?.trim() || '🗓️';
  const place = event.title?.trim() || event.place.split(',')[0];
  const weekLabel = `Week of ${MONTH_NAMES[viewedMonday.getMonth()]} ${viewedMonday.getDate()}`;
  const selDisabled = dayDisabled(selectedWeekday);
  const goesThere = d.ways === 'both' || d.ways === 'out';
  const goesBack = event.two_way && (d.ways === 'both' || d.ways === 'ret');

  return (
    <Modal visible animationType="slide" onRequestClose={onClose}>
      <View style={styles.screen}>
        {/* The same soft azure→white wash the event detail wears, framing the
            title + event line. */}
        <Gradient colors={GRAD.headerFade} steps={40} style={styles.headerFade} />
        <View style={styles.topRow}>
          <Text style={styles.title}>Plan your week</Text>
          <Pressable onPress={onClose} hitSlop={10}><Text style={styles.close}>Close</Text></Pressable>
        </View>
        {/* The event this plan is for — its icon in a circle, name alongside. */}
        <View style={styles.eventRow}>
          <View style={styles.eventLogo}><Text style={styles.eventLogoEmoji}>{emoji}</Text></View>
          <Text style={styles.eventName} numberOfLines={1}>{place}</Text>
        </View>

        {/* Week selector — advance a week at a time. */}
        <View style={styles.weekRow}>
          <Pressable onPress={() => stepWeek(-1)} disabled={!canPrevWeek} hitSlop={10}>
            <Text style={[styles.weekArrow, !canPrevWeek && styles.weekArrowOff]}>‹</Text>
          </Pressable>
          <Text style={styles.weekLabel}>{weekLabel}</Text>
          <Pressable onPress={() => stepWeek(1)} hitSlop={10}><Text style={styles.weekArrow}>›</Text></Pressable>
        </View>

        {/* Day bubbles — every day the event runs; past days grayed out. */}
        <View style={styles.bubbles}>
          {weekdays.map((w) => {
            const dt = dateForWeekday(viewedMonday, w);
            const off = dayDisabled(w);
            const on = w === selectedWeekday && !off;
            const dr = days[isoOf(dt)];
            return (
              <Pressable
                key={w}
                onPress={() => !off && setSelectedWeekday(w)}
                disabled={off}
                style={[styles.bubble, on && styles.bubbleOn, off && styles.bubbleOff]}
              >
                <Text style={[styles.bubbleDow, on && styles.bubbleTextOn]}>{DAY_NAMES[w]}</Text>
                <Text style={[styles.bubbleNum, on && styles.bubbleTextOn]}>{dt.getDate()}</Text>
                {dr && dr.ways === 'skip' && <View style={styles.skipDot} />}
              </Pressable>
            );
          })}
        </View>

        <KeyboardAvoidingView style={{ flex: 1 }} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
          <ScrollView style={{ flex: 1 }} keyboardShouldPersistTaps="always" showsVerticalScrollIndicator={false}>
            <Text style={styles.dayTitle}>
              {FULL_DAYS[selectedWeekday]}
              <Text style={styles.dayTitleDate}>  ·  {MONTH_NAMES[selectedDate.getMonth()]} {selectedDate.getDate()}</Text>
            </Text>
            {selDisabled ? (
              <Text style={styles.pastNote}>This day has already passed.</Text>
            ) : (
              <View style={styles.dayCard}>
                {/* The DROP-OFF (to the event) and the PICK-UP (back home) are
                    separate — some days a kid leaves early or only needs one
                    direction covered. */}
                {event.two_way ? (
                  <Segmented<Ways>
                    options={[
                      { v: 'both', label: 'Both ways' }, { v: 'out', label: 'Drop-off' },
                      { v: 'ret', label: 'Pick-up' }, { v: 'skip', label: 'Skip' },
                    ]}
                    value={d.ways}
                    onChange={(v) => v && patch({ ways: v })}
                    clearable={false}
                  />
                ) : (
                  <Segmented<Ways>
                    options={[{ v: 'both', label: 'Going' }, { v: 'skip', label: 'Skip' }]}
                    value={d.ways === 'skip' ? 'skip' : 'both'}
                    onChange={(v) => v && patch({ ways: v })}
                    clearable={false}
                  />
                )}
                {/* One block PER DIRECTION: its drive question, then (if yes)
                    that direction's open seats, then its own time. */}
                {d.ways !== 'skip' && (
                  <View style={styles.dayBody}>
                    {goesThere && (
                      <>
                        <DriveQuestion label="Can you drive the drop-off?" value={d.driveOut} onChange={(v) => patch({ driveOut: v })} />
                        {d.driveOut === 'yes' && (
                          <StepRow label="Open seats" value={d.seatsOut} min={0} max={8} onChange={(v) => patch({ seatsOut: v })} />
                        )}
                        <View style={styles.qBlock}>
                          <Text style={styles.qLabel}>Earliest you can leave</Text>
                          <TimeField label="" value={d.outTime} onChange={(t) => patch({ outTime: t, outTouched: true })} />
                        </View>
                      </>
                    )}
                    {goesBack && (
                      <>
                        <DriveQuestion label="Can you drive the pick-up?" value={d.driveRet} onChange={(v) => patch({ driveRet: v })} />
                        {d.driveRet === 'yes' && (
                          <StepRow label="Open seats" value={d.seatsRet} min={0} max={8} onChange={(v) => patch({ seatsRet: v })} />
                        )}
                        <View style={styles.qBlock}>
                          <Text style={styles.qLabel}>Pick-up time</Text>
                          <TimeField label="" value={d.time} onChange={(t) => patch({ time: t, timeTouched: true })} />
                        </View>
                      </>
                    )}
                    <StepRow label="Riders" value={d.riders} min={1} max={8} onChange={(v) => patch({ riders: v })} />
                  </View>
                )}
              </View>
            )}
          </ScrollView>
        </KeyboardAvoidingView>

        <Pressable onPress={() => void submit()} disabled={busy} style={styles.submitBtn}>
          <Text style={styles.submitText}>{busy ? 'Saving…' : 'Save'}</Text>
        </Pressable>
        <Pressable onPress={onClose} hitSlop={8} style={styles.laterBtn}>
          <Text style={styles.laterText}>Not now</Text>
        </Pressable>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: UI.card, paddingTop: 44, paddingHorizontal: 18, paddingBottom: 22 },
  // Azure→white wash bleeding from the very top down through the title.
  headerFade: { position: 'absolute', top: 0, left: 0, right: 0, height: 150 },
  topRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  title: { fontSize: 26, color: UI.textPrimary, fontWeight: '800' },
  close: { fontSize: 15, color: UI.accentDeep, fontWeight: '600' },
  // The event line — icon in a soft circle, name alongside, both a size up so
  // the "what am I planning" stands out.
  eventRow: { flexDirection: 'row', alignItems: 'center', gap: 10, marginTop: 10 },
  eventLogo: {
    width: 40, height: 40, borderRadius: 20, backgroundColor: '#fff',
    alignItems: 'center', justifyContent: 'center',
    borderWidth: 1, borderColor: '#dbe6f8',
  },
  eventLogoEmoji: { fontSize: 22 },
  eventName: { fontSize: 17, color: UI.textPrimary, fontWeight: '800', flexShrink: 1 },
  // "Week of __" with advance arrows.
  weekRow: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 18,
    marginTop: 12, marginBottom: 10,
  },
  weekArrow: { fontSize: 24, color: UI.accent, fontWeight: '800', paddingHorizontal: 8 },
  weekArrowOff: { color: '#cbd5e1' },
  weekLabel: { fontSize: 15, color: UI.accentDeep, fontWeight: '800', minWidth: 150, textAlign: 'center' },
  // Bubbled days — full width, every event day fits (no side arrows).
  bubbles: { flexDirection: 'row', marginBottom: 6 },
  bubble: {
    flex: 1, marginHorizontal: 3, paddingVertical: 8, borderRadius: 14, alignItems: 'center',
    backgroundColor: '#eef1f6',
  },
  bubbleOn: { backgroundColor: UI.accent },
  bubbleOff: { opacity: 0.35 },
  bubbleDow: { fontSize: 12, color: UI.textSecondary, fontWeight: '700' },
  bubbleNum: { fontSize: 16, color: UI.textPrimary, fontWeight: '800', marginTop: 1 },
  bubbleTextOn: { color: '#fff' },
  skipDot: { width: 5, height: 5, borderRadius: 3, backgroundColor: '#dc2626', marginTop: 3 },
  dayTitle: { fontSize: 18, color: UI.textPrimary, fontWeight: '800', marginTop: 10, marginBottom: 8 },
  dayTitleDate: { fontSize: 14, color: UI.textSecondary, fontWeight: '600' },
  pastNote: { fontSize: 14, color: UI.muted, marginTop: 4 },
  dayCard: {
    backgroundColor: UI.card, borderRadius: 20, padding: 16, marginBottom: 12,
    borderWidth: 1, borderColor: UI.cardBorder,
    shadowColor: '#1e293b', shadowOpacity: 0.05, shadowRadius: 8, shadowOffset: { width: 0, height: 2 }, elevation: 1,
  },
  dayBody: { marginTop: 14, gap: 14 },
  qBlock: {},
  qLabel: { fontSize: 13.5, color: UI.textSecondary, fontWeight: '700', marginBottom: 7 },
  submitBtn: {
    marginTop: 6, backgroundColor: '#e6effc', borderRadius: 16,
    paddingVertical: 15, alignItems: 'center',
  },
  submitText: { color: '#2F6FD6', fontSize: 16, fontWeight: '700' },
  laterBtn: { marginTop: 10, alignItems: 'center', paddingVertical: 4 },
  laterText: { fontSize: 14, color: UI.muted, fontWeight: '700' },
});
