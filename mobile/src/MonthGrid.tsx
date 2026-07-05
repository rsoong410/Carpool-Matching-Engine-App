/**
 * A reusable Apple-Calendar-style month grid: header with ‹ month ›
 * navigation, weekday row, 42 fixed cells with small status dots. The
 * caller decides what the dots mean (`dotsForDate`) and what tapping a day
 * does — CalendarTab shows that day's events; an event's detail sheet opens
 * a skip/can-drive action menu for that occurrence.
 */

import { useMemo, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { DAY_NAMES, MONTH_NAMES } from './theme';

export function startOfMonth(d: Date): Date {
  return new Date(d.getFullYear(), d.getMonth(), 1);
}
function addMonths(d: Date, n: number): Date {
  return new Date(d.getFullYear(), d.getMonth() + n, 1);
}
export function sameDay(a: Date, b: Date): boolean {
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

export function MonthGrid({
  dotsForDate,
  onPressDay,
  selectedDate = null,
  isDayEnabled,
  onToday,
}: {
  dotsForDate: (date: Date) => string[];
  onPressDay: (date: Date) => void;
  selectedDate?: Date | null;
  // When given, days it rejects render dimmed and aren't tappable — e.g.
  // an event detail only enables the event's own occurrence days.
  isDayEnabled?: (date: Date) => boolean;
  // Fired when the Today button snaps the view back — callers that track a
  // selected day usually want it snapped back too.
  onToday?: () => void;
}) {
  const today = useMemo(() => new Date(), []);
  const [visibleMonth, setVisibleMonth] = useState(() => startOfMonth(today));
  const grid = useMemo(() => buildGrid(visibleMonth), [visibleMonth]);

  return (
    <View>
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
            onPress={() => { setVisibleMonth(startOfMonth(today)); onToday?.(); }}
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
          const isSelected = selectedDate != null && sameDay(date, selectedDate);
          const enabled = isDayEnabled ? isDayEnabled(date) : true;
          return (
            <Pressable
              key={date.toDateString()}
              onPress={enabled ? () => onPressDay(date) : undefined}
              style={[styles.dayCell, !enabled && { opacity: 0.35 }]}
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
                {dotsForDate(date).map((color, i) => (
                  <View key={i} style={[styles.dot, { backgroundColor: color }]} />
                ))}
              </View>
            </Pressable>
          );
        })}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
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
});
