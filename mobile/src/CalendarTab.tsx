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

import { useEffect, useMemo, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';

import { getGroupEventAssignments } from './api';
import { eventPlaceName } from './GroupEventDetail';
import { MonthGrid, sameDay } from './MonthGrid';
import { DAY_NAMES, MONTH_NAMES, SUBHEAD } from './theme';
import { GroupEvent, ProposedLeg } from './types';

export function eventOccursOn(e: GroupEvent, date: Date): boolean {
  if (e.days.length === 0) {
    const iso = e.out_arrive_by;
    return Number(iso.slice(0, 4)) === date.getFullYear()
      && Number(iso.slice(5, 7)) - 1 === date.getMonth()
      && Number(iso.slice(8, 10)) === date.getDate();
  }
  // A recurring series doesn't exist before it was created — don't light up
  // matching weekdays stretching back in time forever, only from creation on.
  if (e.created_at && isoOf(date) < e.created_at.slice(0, 10)) return false;
  return e.days.includes(date.getDay());
}

/** Has this event's window on THIS SPECIFIC calendar date already gone by?
 * Uses the shared arrive-by upper bound (or the return departure's, if
 * two-way — the day isn't over until the ride home leaves). */
function eventTimePassedOn(e: GroupEvent, date: Date): boolean {
  const t = (e.two_way && e.ret_leave_at ? e.ret_leave_at : e.out_arrive_by).slice(11);
  const [h, m, s] = t.split(':').map(Number);
  const at = new Date(date.getFullYear(), date.getMonth(), date.getDate(), h, m, s || 0);
  return at.getTime() < Date.now();
}

const DOT_COLOR = { past: '#94a3b8', upcoming: '#4A90E2' } as const;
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

function isoOf(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** My actual scheduled role + times on one leg, from the current assignment —
 * "driving there" vs "riding back," and when I leave / arrive. `null` if I'm not
 * placed in a car on this leg. */
type LegRole = { role: 'driver' | 'rider'; depart: string | null; arrive: string | null };
function myLegRole(
  leg: ProposedLeg | null, meId: string, myName: string | null,
  which: 'outbound' | 'return', e: GroupEvent,
): LegRole | null {
  if (!leg) return null;
  for (const car of leg.cars) {
    const m = car.members.find((mm) => mm.owner === meId && mm.response !== 'declined');
    if (!m) continue;
    const tl = car.carpool?.timeline ?? [];
    const stopTime = (needle: string) => tl.find((s) => s.label.includes(needle))?.time ?? null;
    if (which === 'outbound') {
      // Leave = my pickup (or, if I drive, when the car departs); arrive = ETA at
      // the event.
      const depart = m.seat_role === 'driver'
        ? (tl[0]?.time ?? null)
        : ((myName && stopTime('Pick up ' + myName)) || tl[0]?.time || null);
      const arrive = car.carpool?.estimated_arrival ?? e.out_arrive_by;
      return { role: m.seat_role, depart, arrive };
    }
    // Return: leave = when the car departs the event; arrive = my drop-off (or,
    // if I drive, when I reach my own home).
    const depart = tl[0]?.time ?? e.ret_leave_at ?? null;
    const arrive = m.seat_role === 'driver'
      ? (car.carpool?.estimated_arrival ?? null)
      : ((myName && stopTime('Drop off ' + myName)) || car.carpool?.estimated_arrival || null);
    return { role: m.seat_role, depart, arrive };
  }
  return null;
}

export function CalendarTab({
  events,
  meId,
  onSelectEvent,
}: {
  events: GroupEvent[];
  meId: string | null;
  onSelectEvent: (event: GroupEvent, date: Date) => void;
}) {
  const today = useMemo(() => new Date(), []);
  const [selectedDate, setSelectedDate] = useState(today);

  // Only the upcoming week shows real plans — schedules change, so anything
  // further out is honest-to-goodness PENDING, not a promise. No dots there,
  // and tapping such a day says so instead of showing a stale plan.
  const horizonMs = useMemo(() => {
    const h = new Date(today.getFullYear(), today.getMonth(), today.getDate() + 7);
    return h.getTime();
  }, [today]);
  const isPending = (date: Date) => date.getTime() >= horizonMs;

  const selectedEvents = events.filter((e) => eventOccursOn(e, selectedDate))
    .slice()
    .sort((a, b) => a.out_arrive_by.slice(11, 16).localeCompare(b.out_arrive_by.slice(11, 16)));
  const upcomingEvents = selectedEvents.filter((e) => !eventTimePassedOn(e, selectedDate));
  const pastSelectedEvents = selectedEvents.filter((e) => eventTimePassedOn(e, selectedDate));

  return (
    <View style={styles.wrap}>
      <MonthGrid
        dotsForDate={(date) => (isPending(date) ? [] : dayDotColors(events.filter((e) => eventOccursOn(e, date)), date))}
        onPressDay={setSelectedDate}
        selectedDate={selectedDate}
        onToday={() => setSelectedDate(today)}
      />

      <ScrollView style={styles.dayList} contentContainerStyle={{ paddingBottom: 24 }}>
        <Text style={styles.dayListTitle}>
          {sameDay(selectedDate, today) ? 'Today' : `${DAY_NAMES[selectedDate.getDay()]}, ${MONTH_NAMES[selectedDate.getMonth()]} ${selectedDate.getDate()}`}
        </Text>
        {isPending(selectedDate) ? (
          <Text style={styles.pendingNote}>
            Pending — plans this far out firm up the week before, once families
            set their schedules.
          </Text>
        ) : selectedEvents.length === 0 ? (
          <Text style={styles.emptyText}>No events this day.</Text>
        ) : (
          <>
            {upcomingEvents.length > 0 && (
              <>
                {pastSelectedEvents.length > 0 && <Text style={styles.dayListSubhead}>Upcoming</Text>}
                {upcomingEvents.map((e) => (
                  <EventListRow key={e.id} event={e} meId={meId} occDate={isoOf(selectedDate)} onPress={() => onSelectEvent(e, selectedDate)} />
                ))}
              </>
            )}
            {pastSelectedEvents.length > 0 && (
              <>
                <Text style={styles.dayListSubhead}>Past</Text>
                {pastSelectedEvents.map((e) => (
                  <EventListRow key={e.id} event={e} meId={meId} past occDate={isoOf(selectedDate)} onPress={() => onSelectEvent(e, selectedDate)} />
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
  event: e, meId, past = false, occDate, onPress,
}: {
  event: GroupEvent; meId: string | null; past?: boolean; occDate?: string; onPress: (leg: 'outbound' | 'return') => void;
}) {
  const mine = e.participants.find((p) => p.owner === meId && p.status === 'joined');
  const myName = mine?.username ?? null;

  // My ACTUAL scheduled role per leg, from the current assignment for this date —
  // "driving there / riding back" with real leave/arrive times, not the static
  // "you could drive" flag. Skipped for past days (the plan's just history) and
  // when I'm not in the event.
  const [outRole, setOutRole] = useState<LegRole | null>(null);
  const [retRole, setRetRole] = useState<LegRole | null>(null);
  useEffect(() => {
    if (past || !meId || !mine) { setOutRole(null); setRetRole(null); return; }
    let alive = true;
    getGroupEventAssignments(meId, e.id, occDate)
      .then((r) => {
        if (!alive) return;
        setOutRole(myLegRole(r.outbound, meId, myName, 'outbound', e));
        setRetRole(myLegRole(r.return_leg, meId, myName, 'return', e));
      })
      .catch(() => { if (alive) { setOutRole(null); setRetRole(null); } });
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [e.id, meId, occDate, past]);

  const status = past ? 'Past' : e.days.length > 0 ? 'Repeats' : 'One-time';

  // One tappable card PER leg I'm on — "Going there" and "Coming back" are shown
  // as separate rows, each opening the event on this date. Times live on their own
  // line so they never get cut off.
  const legCard = (
    key: string, icon: string, dir: string, role: LegRole, leg: 'outbound' | 'return',
  ) => {
    const arriveWord = leg === 'return' ? (role.role === 'driver' ? 'Home' : 'Dropoff') : 'Arrive';
    return (
      <Pressable key={key} onPress={() => onPress(leg)} style={[styles.eventRow, past && styles.eventRowPast]}>
        <Text style={[styles.eventIcon, past && styles.eventTextPast]}>{icon}</Text>
        <View style={{ flex: 1 }}>
          <Text style={[styles.eventDest, past && styles.eventTextPast]} numberOfLines={1}>{eventPlaceName(e)}</Text>
          <Text style={[styles.eventLeg, past && styles.eventTextPast]} numberOfLines={1}>
            {dir} · {role.role === 'driver' ? '🚗 Driving' : '🧍 Riding'}
          </Text>
          {(role.depart || role.arrive) && (
            <Text style={[styles.eventTime, past && styles.eventTextPast]} numberOfLines={1}>
              {role.depart ? `Leave ${hhmm(role.depart)}` : ''}
              {role.depart && role.arrive ? '  →  ' : ''}
              {role.arrive ? `${arriveWord} ${hhmm(role.arrive)}` : ''}
            </Text>
          )}
        </View>
        <Text style={[styles.eventStatus, { color: past ? '#94a3b8' : '#4A90E2' }]}>{status}</Text>
      </Pressable>
    );
  };

  if (outRole || retRole) {
    return (
      <>
        {outRole && legCard('out', '🚗', 'Going there', outRole, 'outbound')}
        {retRole && legCard('ret', '🏠', 'Coming back', retRole, 'return')}
      </>
    );
  }

  // Fallback (loading, past, or I'm unassigned): one plain card with the event's
  // own times on their own line.
  return (
    <Pressable onPress={() => onPress('outbound')} style={[styles.eventRow, past && styles.eventRowPast]}>
      <Text style={[styles.eventIcon, past && styles.eventTextPast]}>🚗</Text>
      <View style={{ flex: 1 }}>
        <Text style={[styles.eventDest, past && styles.eventTextPast]} numberOfLines={1}>{eventPlaceName(e)}</Text>
        <Text style={[styles.eventTime, past && styles.eventTextPast]} numberOfLines={1}>
          There by {hhmm(e.out_arrive_by)}
          {e.two_way && e.ret_leave_at ? `  →  Departure at ${hhmm(e.ret_leave_at)}` : ''}
        </Text>
      </View>
      <Text style={[styles.eventStatus, { color: past ? '#94a3b8' : '#4A90E2' }]}>{status}</Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  // 32 + the month header's own 12 = the same standardized ~44 top inset the
  // other tabs use.
  wrap: { flex: 1, paddingHorizontal: 16, paddingTop: 32 },
  dayList: { flex: 1, marginTop: 10, borderTopWidth: 1, borderTopColor: '#eef0f5', paddingTop: 10 },
  dayListTitle: { fontSize: 14, color: '#64748b', fontWeight: '700', marginBottom: 6 },
  dayListSubhead: {
    ...SUBHEAD,
    marginTop: 10, marginBottom: 2,
  },
  emptyText: { fontSize: 13, color: '#94a3b8', paddingVertical: 12 },
  pendingNote: { fontSize: 13, color: '#94a3b8', paddingVertical: 12, lineHeight: 19 },
  eventRow: {
    flexDirection: 'row', alignItems: 'center', gap: 10,
    paddingVertical: 12, borderBottomWidth: 1, borderBottomColor: '#f1f5f9',
  },
  eventRowPast: { opacity: 0.55 },
  eventIcon: { fontSize: 18 },
  eventDest: { fontSize: 15, color: '#111', fontWeight: '700' },
  eventTime: { fontSize: 12, color: '#64748b', marginTop: 1 },
  eventLeg: { fontSize: 12, color: '#334155', marginTop: 2, fontWeight: '600' },
  eventTextPast: { color: '#94a3b8' },
  eventStatus: { fontSize: 11, fontWeight: '700' },
});
