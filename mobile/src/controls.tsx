/**
 * Shared small controls for the planning surfaces — the iOS-style segmented
 * track (light track, selected option raised on a white pill) and the −/＋
 * stepper row. Used by the weekly planner AND the per-day change sheet so
 * both read as the same product.
 */

import { Pressable, StyleSheet, Text, View } from 'react-native';

/** A clean segmented control. `clearable` re-taps back to null; pickers that
 * always need a selection pass clearable={false}. */
export function Segmented<T extends string>({ options, value, onChange, clearable = true }: {
  options: { v: T; label: string }[];
  value: T | null;
  onChange: (v: T | null) => void;
  clearable?: boolean;
}) {
  return (
    <View style={styles.segTrack}>
      {options.map((o) => {
        const on = value === o.v;
        return (
          <Pressable
            key={o.v}
            onPress={() => onChange(on ? (clearable ? null : o.v) : o.v)}
            style={[styles.segItem, on && styles.segItemOn]}
            hitSlop={4}
          >
            <Text style={[styles.segText, on && styles.segTextOn]} numberOfLines={1}>{o.label}</Text>
          </Pressable>
        );
      })}
    </View>
  );
}

/** A label with a compact −/＋ stepper on the right (riders / open seats). */
export function StepRow({ label, value, min, max, onChange }: {
  label: string; value: number; min: number; max: number; onChange: (v: number) => void;
}) {
  return (
    <View style={styles.stepRow}>
      <Text style={styles.stepLabel}>{label}</Text>
      <View style={styles.stepper}>
        <Pressable onPress={() => onChange(Math.max(min, value - 1))} disabled={value <= min} hitSlop={6} style={styles.stepBtn}>
          <Text style={[styles.stepBtnText, value <= min && styles.stepBtnOff]}>－</Text>
        </Pressable>
        <Text style={styles.stepValue}>{value}</Text>
        <Pressable onPress={() => onChange(Math.min(max, value + 1))} disabled={value >= max} hitSlop={6} style={styles.stepBtn}>
          <Text style={[styles.stepBtnText, value >= max && styles.stepBtnOff]}>＋</Text>
        </Pressable>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  segTrack: { flexDirection: 'row', backgroundColor: '#eef1f6', borderRadius: 12, padding: 3, gap: 3 },
  segItem: { flex: 1, paddingVertical: 8, alignItems: 'center', borderRadius: 9 },
  segItemOn: {
    backgroundColor: '#fff',
    shadowColor: '#1e293b', shadowOpacity: 0.12, shadowRadius: 3, shadowOffset: { width: 0, height: 1 }, elevation: 2,
  },
  segText: { fontSize: 13, color: '#64748b', fontWeight: '700' },
  segTextOn: { color: '#2F6FD6', fontWeight: '800' },
  stepRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  stepLabel: { fontSize: 13.5, color: '#64748b', fontWeight: '700' },
  stepper: { flexDirection: 'row', alignItems: 'center', backgroundColor: '#eef1f6', borderRadius: 12, padding: 3 },
  stepBtn: { width: 34, height: 30, alignItems: 'center', justifyContent: 'center', borderRadius: 9 },
  stepBtnText: { fontSize: 18, color: '#2F6FD6', fontWeight: '800' },
  stepBtnOff: { color: '#cbd5e1' },
  stepValue: { minWidth: 26, textAlign: 'center', fontSize: 16, color: '#0f172a', fontWeight: '800' },
});
