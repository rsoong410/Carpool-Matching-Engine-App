/**
 * Calendar tab — an Apple-Calendar-style month grid of your events,
 * alongside (not instead of) the main list view.
 *
 * A day cell gets a small dot per event happening that day (green if
 * confirmed, amber if not — same color language as everywhere else in the
 * app); tapping a day shows that day's events below the grid; tapping an
 * event opens the same detail sheet the main list uses.
 *
 * Recurring events (`days.length > 0`) occur on every date whose weekday is
 * in `days` — there's no stored start/end date for a recurring event, so
 * (like Apple Calendar showing a recurring series stretching both
 * directions) a matching weekday lights up in both past and future months.
 * One-time events (`days: []`) occur only on their literal stored date.
 */

import { useMemo, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';

import { isConfirmedEvent, scheduleLines } from './eventStatus';
import { DAY_NAMES, ICON_DEST, ICON_DRIVER, ICON_RIDER, MONTH_NAMES, tripTitle } from './theme';
import { EventOut } from './types';

function startOfMonth(d: Date): Date {
  return new Date(d.getFullYear(), d.getMonth(), 1);
}
function addMonths(d: Date, n: number): Date {
  return new Date(d.getFullYear(), d.getMonth() + n, 1);
}
function sameDay(a: Date, b: Date): boolean {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}
/** 42 cells (6 full weeks), starting from the Sunday on/before the 1st —
 * enough to cover any month with leading/trailing days from neighbors,
 * the standard fixed-height calendar grid layout. */
function buildGrid(monthStart: Date): Date[] {
  const gridStart = new Date(monthStart.getFullYear(), monthStart.getMonth(), 1 - monthStart.getDay());
  return Array.from({ length: 42 }, (_, i) =>
    new Date(gridStart.getFullYear(), gridStart.getMonth(), gridStart.getDate() + i));
}

function eventOccursOn(e: EventOut, date: Date): boolean {
  if (e.days.length === 0) {
    const iso = e.trip.pickup.earliest;
    return Number(iso.slice(0, 4)) === date.getFullYear()
      && Number(iso.slice(5, 7)) - 1 === date.getMonth()
      && Number(iso.slice(8, 10)) === date.getDate();
  }
  return e.days.includes(date.getDay());
}

// isConfirmedEvent / scheduleLines now live in ./eventStatus, shared with
// App.tsx's main list — see that file for the docs (this used to be a
// deliberate duplicate, to dodge a circular import with App.tsx).

function statusLabel(e: EventOut): { text: string; color: string } {
  if (e.completed_early) return { text: '✓ Done', color: '#15803d' };
  if (isConfirmedEvent(e)) return { text: '✓ Confirmed', color: '#15803d' };
  if (e.request_status === 'pending') return { text: '⏳ Pending', color: '#b45309' };
  // A driver only ever fails isConfirmedEvent when a rider's asked and is
  // waiting on THEIR decision (see pending_request_count) — never just "no
  // riders yet," which is already folded into Confirmed above.
  if (e.trip.role === 'driver' && e.pending_request_count > 0) {
    return { text: `⏳ ${e.pending_request_count} pending`, color: '#b45309' };
  }
  return { text: 'Unconfirmed', color: '#b45309' };
}

/** Has this event's window on THIS SPECIFIC calendar date already gone by?
 * Combines the event's time-of-day (arrival.latest) with the given grid
 * date and compares to right now — for a wholly-past date every event on it
 * comes back true, for a future date everything comes back false, and for
 * today it splits naturally by time of day. */
function eventTimePassedOn(e: EventOut, date: Date): boolean {
  const t = e.trip.arrival.latest.slice(11); // "HH:MM:SS"
  const [h, m, s] = t.split(':').map(Number);
  const at = new Date(date.getFullYear(), date.getMonth(), date.getDate(), h, m, s || 0);
  return at.getTime() < Date.now();
}

const DOT_COLOR = { past: '#9ca3af', confirmed: '#15803d', unconfirmed: '#b45309' } as const;
/** One dot PER STATUS present that day, not one per event — several
 * confirmed events on the same day still read as a single green dot.
 * Past events (on this date) collapse to a single gray dot, distinct from
 * green/amber for what's still upcoming. Capped at 2 dots so a busy day
 * never grows a cluttered row. */
function dayDotColors(dayEvents: EventOut[], date: Date): string[] {
  // Ordered left-to-right by time of day (each category's EARLIEST event),
  // not by a fixed category priority — a past event earlier today followed
  // by a confirmed one later reads as gray-then-green, matching the actual
  // order they happen in, not always "confirmed first."
  const catTime = new Map<keyof typeof DOT_COLOR, string>();
  dayEvents.forEach((e) => {
    const cat = eventTimePassedOn(e, date) ? 'past' : isConfirmedEvent(e) ? 'confirmed' : 'unconfirmed';
    const t = e.trip.pickup.earliest.slice(11, 16); // "HH:MM"
    const earliestSoFar = catTime.get(cat);
    if (earliestSoFar === undefined || t < earliestSoFar) catTime.set(cat, t);
  });
  return [...catTime.entries()]
    .sort((a, b) => a[1].localeCompare(b[1]))
    .slice(0, 2)
    .map(([cat]) => DOT_COLOR[cat]);
}

export function CalendarTab({
  events,
  onSelectEvent,
}: {
  events: EventOut[];
  onSelectEvent: (event: EventOut) => void;
}) {
  const today = useMemo(() => new Date(), []);
  const [visibleMonth, setVisibleMonth] = useState(() => startOfMonth(today));
  const [selectedDate, setSelectedDate] = useState(today);

  const grid = useMemo(() => buildGrid(visibleMonth), [visibleMonth]);
  // Which events fall on each grid date — computed once per month render,
  // not per cell, since `events` is the same small list for every cell.
  const eventsByDate = useMemo(() => {
    const map = new Map<string, EventOut[]>();
    grid.forEach((d) => {
      const matches = events.filter((e) => eventOccursOn(e, d));
      if (matches.length) map.set(d.toDateString(), matches);
    });
    return map;
  }, [grid, events]);

  const selectedEvents = (eventsByDate.get(selectedDate.toDateString()) ?? [])
    .slice()
    .sort((a, b) => a.trip.pickup.earliest.slice(11, 16).localeCompare(b.trip.pickup.earliest.slice(11, 16)));
  const upcomingEvents = selectedEvents.filter((e) => !eventTimePassedOn(e, selectedDate));
  const pastSelectedEvents = selectedEvents.filter((e) => eventTimePassedOn(e, selectedDate));

  return (
    <View style={styles.wrap}>
      <View style={styles.monthHeader}>
        <Pressable onPress={() => setVisibleMonth((m) => addMonths(m, -1))} hitSlop={10} style={styles.monthNavBtn}>
          <Text style={styles.monthNavText}>‹</Text>
        </Pressable>
        <Text style={styles.monthTitle}>
          {MONTH_NAMES[visibleMonth.getMonth()]} {visibleMonth.getFullYear()}
        </Text>
        <Pressable onPress={() => setVisibleMonth((m) => addMonths(m, 1))} hitSlop={10} style={styles.monthNavBtn}>
          <Text style={styles.monthNavText}>›</Text>
        </Pressable>
        {!sameDay(visibleMonth, startOfMonth(today)) && (
          <Pressable
            onPress={() => { setVisibleMonth(startOfMonth(today)); setSelectedDate(today); }}
            hitSlop={8}
            style={styles.todayBtn}
          >
            <Text style={styles.todayBtnText}>Today</Text>
          </Pressable>
        )}
      </View>

      <View style={styles.weekdayRow}>
        {DAY_NAMES.map((d) => (
          <Text key={d} style={styles.weekdayLabel}>{d[0]}</Text>
        ))}
      </View>

      <View style={styles.grid}>
        {grid.map((date) => {
          const inMonth = date.getMonth() === visibleMonth.getMonth();
          const isToday = sameDay(date, today);
          const isSelected = sameDay(date, selectedDate);
          const dayEvents = eventsByDate.get(date.toDateString()) ?? [];
          return (
            <Pressable
              key={date.toDateString()}
              onPress={() => setSelectedDate(date)}
              style={styles.dayCell}
            >
              <View style={[
                styles.dayNumWrap,
                isSelected && styles.dayNumWrapSelected,
                !isSelected && isToday && styles.dayNumWrapToday,
              ]}
              >
                <Text style={[
                  styles.dayNum,
                  !inMonth && styles.dayNumOutside,
                  isSelected && styles.dayNumSelected,
                  !isSelected && isToday && styles.dayNumToday,
                ]}
                >
                  {date.getDate()}
                </Text>
              </View>
              <View style={styles.dotsRow}>
                {dayDotColors(dayEvents, date).map((color, i) => (
                  <View key={i} style={[styles.dot, { backgroundColor: color }]} />
                ))}
              </View>
            </Pressable>
          );
        })}
      </View>

      <ScrollView style={styles.dayList} contentContainerStyle={{ paddingBottom: 24 }}>
        <Text style={styles.dayListTitle}>
          {sameDay(selectedDate, today) ? 'Today' : `${DAY_NAMES[selectedDate.getDay()]}, ${MONTH_NAMES[selectedDate.getMonth()]} ${selectedDate.getDate()}`}
        </Text>
        {selectedEvents.length === 0 ? (
          <Text style={styles.emptyText}>No events this day.</Text>
        ) : (
          <>
            {upcomingEvents.length > 0 && (
              <>
                {pastSelectedEvents.length > 0 && <Text style={styles.dayListSubhead}>Upcoming</Text>}
                {upcomingEvents.map((e) => <EventListRow key={e.id} event={e} onPress={() => onSelectEvent(e)} />)}
              </>
            )}
            {pastSelectedEvents.length > 0 && (
              <>
                <Text style={styles.dayListSubhead}>Past</Text>
                {pastSelectedEvents.map((e) => <EventListRow key={e.id} event={e} past onPress={() => onSelectEvent(e)} />)}
              </>
            )}
          </>
        )}
      </ScrollView>
    </View>
  );
}

/** Who's actually behind the wheel, in one line — the calendar previously
 * only implied this via the row icon + a "driving"/"riding" suffix, which
 * didn't say WHO for a rider's row. */
function driverLine(e: EventOut): string {
  if (e.trip.role === 'driver') return "You're driving";
  // `driver_username` is populated for the sole outgoing ask even once it's
  // declined (see `_event_out`'s `primary` selection) — only read it as "is
  // driving" once the request is actually accepted, or the calendar wrongly
  // keeps showing a driver who said no.
  if (e.request_status !== 'accepted') return `${ICON_DRIVER} No driver chosen yet`;
  const name = e.driver_username ?? e.your_carpool?.driver.family;
  return name ? `${ICON_DRIVER} ${name} is driving` : `${ICON_DRIVER} No driver chosen yet`;
}

function EventListRow({ event: e, past = false, onPress }: { event: EventOut; past?: boolean; onPress: () => void }) {
  const status = statusLabel(e);
  const sched = scheduleLines(e);
  return (
    <Pressable onPress={onPress} style={[styles.eventRow, past && styles.eventRowPast]}>
      <Text style={[styles.eventIcon, past && styles.eventTextPast]}>{e.trip.role === 'driver' ? ICON_DRIVER : ICON_RIDER}</Text>
      <View style={{ flex: 1 }}>
        <Text style={[styles.eventDest, past && styles.eventTextPast]} numberOfLines={1}>
          {tripTitle(e.trip)}
        </Text>
        {e.trip.title?.trim() && (
          <Text style={[styles.eventTime, past && styles.eventTextPast]} numberOfLines={1}>
            {ICON_DEST} {e.trip.destination.label}
          </Text>
        )}
        <Text style={[styles.eventTime, past && styles.eventTextPast]}>
          {sched.leaveLabel} {sched.leave}
        </Text>
        <Text style={[styles.eventTime, past && styles.eventTextPast]}>
          {sched.arriveLabel} {sched.arrive}
        </Text>
        <Text style={[styles.eventTime, past && styles.eventTextPast]} numberOfLines={1}>
          {driverLine(e)}
        </Text>
      </View>
      <Text style={[styles.eventStatus, { color: past && !e.completed_early ? '#94a3b8' : status.color }]}>
        {past ? (e.completed_early ? '✓ Done' : 'Past') : status.text}
      </Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  wrap: { flex: 1, paddingHorizontal: 16 },
  monthHeader: { flexDirection: 'row', alignItems: 'center', paddingTop: 12, paddingBottom: 8, gap: 4 },
  monthNavBtn: { paddingHorizontal: 6, paddingVertical: 2 },
  monthNavText: { fontSize: 22, color: '#3B6FF0', fontFamily: 'Nunito_700Bold', fontWeight: '700' },
  monthTitle: { flex: 1, fontSize: 18, color: '#111', fontFamily: 'Nunito_800ExtraBold', fontWeight: '800', textAlign: 'center' },
  todayBtn: { position: 'absolute', right: 0, paddingHorizontal: 10, paddingVertical: 5, backgroundColor: '#eef2ff', borderRadius: 14 },
  todayBtnText: { fontSize: 12, color: '#3B6FF0', fontFamily: 'Nunito_700Bold', fontWeight: '700' },
  weekdayRow: { flexDirection: 'row', paddingBottom: 4 },
  weekdayLabel: { flex: 1, textAlign: 'center', fontSize: 11, color: '#94a3b8', fontFamily: 'Nunito_700Bold', fontWeight: '700' },
  grid: { flexDirection: 'row', flexWrap: 'wrap' },
  dayCell: { width: `${100 / 7}%`, alignItems: 'center', paddingVertical: 4, gap: 3 },
  dayNumWrap: { width: 30, height: 30, borderRadius: 15, alignItems: 'center', justifyContent: 'center' },
  dayNumWrapSelected: { backgroundColor: '#3B6FF0' },
  dayNumWrapToday: { borderWidth: 1.5, borderColor: '#3B6FF0' },
  dayNum: { fontSize: 14, color: '#1e293b', fontFamily: 'Nunito_600SemiBold', fontWeight: '600' },
  dayNumOutside: { color: '#cbd5e1' },
  dayNumSelected: { color: '#fff', fontFamily: 'Nunito_800ExtraBold', fontWeight: '800' },
  dayNumToday: { color: '#3B6FF0', fontFamily: 'Nunito_800ExtraBold', fontWeight: '800' },
  dotsRow: { flexDirection: 'row', gap: 3, height: 5 },
  dot: { width: 5, height: 5, borderRadius: 2.5 },
  dayList: { flex: 1, marginTop: 10, borderTopWidth: 1, borderTopColor: '#eef0f5', paddingTop: 10 },
  dayListTitle: { fontSize: 14, color: '#64748b', fontFamily: 'Nunito_700Bold', fontWeight: '700', marginBottom: 6 },
  dayListSubhead: {
    fontSize: 11, color: '#94a3b8', fontFamily: 'Nunito_700Bold', fontWeight: '700',
    textTransform: 'uppercase', letterSpacing: 0.5, marginTop: 10, marginBottom: 2,
  },
  emptyText: { fontSize: 13, color: '#94a3b8', paddingVertical: 12 },
  eventRow: {
    flexDirection: 'row', alignItems: 'center', gap: 10,
    paddingVertical: 12, borderBottomWidth: 1, borderBottomColor: '#f1f5f9',
  },
  eventRowPast: { opacity: 0.55 },
  eventIcon: { fontSize: 18 },
  eventDest: { fontSize: 15, color: '#111', fontFamily: 'Nunito_700Bold', fontWeight: '700' },
  eventTime: { fontSize: 12, color: '#64748b', marginTop: 1 },
  eventTextPast: { color: '#94a3b8' },
  eventStatus: { fontSize: 11, fontFamily: 'Nunito_700Bold', fontWeight: '700' },
});
