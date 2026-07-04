/**
 * Calendar tab — an Apple-Calendar-style month grid of your (group) events.
 *
 * A day cell gets a small dot per event happening that day; tapping a day
 * shows that day's events below the grid; tapping an event opens the same
 * detail sheet the main list uses.
 *
 * Recurring events (`days.length > 0`) occur on every date whose weekday is
 * in `days` (0=Sun..6=Sat — the same convention as JS `getDay()`) — there's
 * no stored start/end date for a recurring series, so a matching weekday
 * lights up in both past and future months. One-time events (`days: []`)
 * occur only on the literal date of their arrival window.
 */

import { useMemo, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';

import { DAY_NAMES, ICON_DEST, MONTH_NAMES } from './theme';
import { GroupEvent } from './types';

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

function eventOccursOn(e: GroupEvent, date: Date): boolean {
  if (e.days.length === 0) {
    const iso = e.out_arrival_earliest;
    return Number(iso.slice(0, 4)) === date.getFullYear()
      && Number(iso.slice(5, 7)) - 1 === date.getMonth()
      && Number(iso.slice(8, 10)) === date.getDate();
  }
  return e.days.includes(date.getDay());
}

/** Has this event's window on THIS SPECIFIC calendar date already gone by?
 * Uses the shared arrive-by upper bound (or the return departure's, if
 * two-way — the day isn't over until the ride home leaves). */
function eventTimePassedOn(e: GroupEvent, date: Date): boolean {
  const t = (e.two_way && e.ret_pickup_latest ? e.ret_pickup_latest : e.out_arrival_latest).slice(11);
  const [h, m, s] = t.split(':').map(Number);
  const at = new Date(date.getFullYear(), date.getMonth(), date.getDate(), h, m, s || 0);
  return at.getTime() < Date.now();
}

const DOT_COLOR = { past: '#9ca3af', upcoming: '#3B6FF0' } as const;
/** One dot per status present that day (past = gray, upcoming = blue), not
 * one per event — capped so a busy day never grows a cluttered row. */
function dayDotColors(dayEvents: GroupEvent[], date: Date): string[] {
  const cats = new Set<keyof typeof DOT_COLOR>(
    dayEvents.map((e) => (eventTimePassedOn(e, date) ? 'past' : 'upcoming')),
  );
  return (['upcoming', 'past'] as const).filter((c) => cats.has(c)).map((c) => DOT_COLOR[c]);
}

function hhmm(iso: string): string {
  const [h, m] = iso.slice(11, 16).split(':').map(Number);
  const ap = h < 12 ? 'AM' : 'PM';
  return `${((h + 11) % 12) + 1}:${String(m).padStart(2, '0')} ${ap}`;
}

export function CalendarTab({
  events,
  meId,
  onSelectEvent,
}: {
  events: GroupEvent[];
  meId: string | null;
  onSelectEvent: (event: GroupEvent) => void;
}) {
  const today = useMemo(() => new Date(), []);
  const [visibleMonth, setVisibleMonth] = useState(() => startOfMonth(today));
  const [selectedDate, setSelectedDate] = useState(today);

  const grid = useMemo(() => buildGrid(visibleMonth), [visibleMonth]);
  // Which events fall on each grid date — computed once per month render,
  // not per cell, since `events` is the same small list for every cell.
  const eventsByDate = useMemo(() => {
    const map = new Map<string, GroupEvent[]>();
    grid.forEach((d) => {
      const matches = events.filter((e) => eventOccursOn(e, d));
      if (matches.length) map.set(d.toDateString(), matches);
    });
    return map;
  }, [grid, events]);

  const selectedEvents = (eventsByDate.get(selectedDate.toDateString()) ?? [])
    .slice()
    .sort((a, b) => a.out_arrival_earliest.slice(11, 16).localeCompare(b.out_arrival_earliest.slice(11, 16)));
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
                {upcomingEvents.map((e) => (
                  <EventListRow key={e.id} event={e} meId={meId} onPress={() => onSelectEvent(e)} />
                ))}
              </>
            )}
            {pastSelectedEvents.length > 0 && (
              <>
                <Text style={styles.dayListSubhead}>Past</Text>
                {pastSelectedEvents.map((e) => (
                  <EventListRow key={e.id} event={e} meId={meId} past onPress={() => onSelectEvent(e)} />
                ))}
              </>
            )}
          </>
        )}
      </ScrollView>
    </View>
  );
}

function EventListRow({
  event: e, meId, past = false, onPress,
}: {
  event: GroupEvent; meId: string | null; past?: boolean; onPress: () => void;
}) {
  const mine = e.participants.find((p) => p.owner === meId && p.status === 'joined');
  const joined = e.participants.filter((p) => p.status === 'joined').length;
  return (
    <Pressable onPress={onPress} style={[styles.eventRow, past && styles.eventRowPast]}>
      <Text style={[styles.eventIcon, past && styles.eventTextPast]}>🚗</Text>
      <View style={{ flex: 1 }}>
        <Text style={[styles.eventDest, past && styles.eventTextPast]} numberOfLines={1}>
          {e.title || e.destination.label || 'Group event'}
        </Text>
        {!!e.title?.trim() && (
          <Text style={[styles.eventTime, past && styles.eventTextPast]} numberOfLines={1}>
            {ICON_DEST} {e.destination.label}
          </Text>
        )}
        <Text style={[styles.eventTime, past && styles.eventTextPast]}>
          Arrive {hhmm(e.out_arrival_earliest)}–{hhmm(e.out_arrival_latest)}
          {e.two_way && e.ret_pickup_earliest ? ` · back from ${hhmm(e.ret_pickup_earliest)}` : ''}
        </Text>
        <Text style={[styles.eventTime, past && styles.eventTextPast]} numberOfLines={1}>
          {joined} famil{joined === 1 ? 'y' : 'ies'}{mine?.can_drive ? ' · you could drive' : ''}
        </Text>
      </View>
      <Text style={[styles.eventStatus, { color: past ? '#94a3b8' : '#3B6FF0' }]}>
        {past ? 'Past' : e.days.length > 0 ? 'Repeats' : 'One-time'}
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
