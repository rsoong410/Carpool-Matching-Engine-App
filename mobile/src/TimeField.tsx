/**
 * The app's one way to enter a clock time: a text box that parses whatever
 * you type ("8" → 8:00, "745" or "7:45" → 7:45, "1330" → 1:30 + auto-PM)
 * next to an AM/PM toggle button. The raw text is the source of truth —
 * we never rewrite it under the user's keystrokes; parsing happens on every
 * change only to keep the AM/PM toggle honest (typing a 24-hour time flips
 * it for you), and real validation happens at submit via `timeInputToIso`.
 */

import { Pressable, StyleSheet, Text, TextInput, View } from 'react-native';

export type Meridiem = 'AM' | 'PM';

export interface TimeInput {
  text: string;   // exactly what the user typed
  ap: Meridiem;
}

/** Lenient digit parse: "8"→8:00, "745"→7:45, "7:45"→7:45, "1330"→13:30.
 * Returns hours on a 12-hour clock plus `forcedAp` when the input itself
 * dictates AM/PM (24-hour entry like "1330", or "0"→12 AM). Null = not a
 * time (yet). */
export function parseTimeParts(text: string): { h: number; m: number; forcedAp: Meridiem | null } | null {
  const digits = text.replace(/[^0-9]/g, '');
  if (!digits || digits.length > 4) return null;
  let h: number;
  let m: number;
  if (digits.length <= 2) {
    h = parseInt(digits, 10);
    m = 0;
  } else if (digits.length === 3) {
    h = parseInt(digits.slice(0, 1), 10);
    m = parseInt(digits.slice(1), 10);
  } else {
    h = parseInt(digits.slice(0, 2), 10);
    m = parseInt(digits.slice(2), 10);
  }
  if (m > 59 || h > 23) return null;
  let forcedAp: Meridiem | null = null;
  if (h === 0) {
    h = 12;
    forcedAp = 'AM';
  } else if (h > 12) {
    h -= 12;
    forcedAp = 'PM';
  }
  return { h, m, forcedAp };
}

/** ("M/D/YYYY", TimeInput) -> ISO datetime, or null when either part is
 * unusable — callers turn null into a field-level validation error. */
export function timeInputToIso(dateStr: string, t: TimeInput): string | null {
  const dm = dateStr.trim().match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  const parts = parseTimeParts(t.text);
  if (!dm || !parts) return null;
  const ap = parts.forcedAp ?? t.ap;
  const hour = (parts.h % 12) + (ap === 'PM' ? 12 : 0);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${dm[3]}-${pad(parseInt(dm[1], 10))}-${pad(parseInt(dm[2], 10))}T${pad(hour)}:${pad(parts.m)}:00`;
}

/** ISO datetime -> a prefilled TimeInput ("7:45" + PM). */
export function isoToTimeInput(iso: string): TimeInput {
  const h24 = parseInt(iso.slice(11, 13), 10);
  const m = iso.slice(14, 16);
  const ap: Meridiem = h24 < 12 ? 'AM' : 'PM';
  const h = ((h24 + 11) % 12) + 1;
  return { text: `${h}:${m}`, ap };
}

export const EMPTY_TIME: TimeInput = { text: '', ap: 'AM' };

/** Minutes-since-midnight for a TimeInput, or null while it's unusable —
 * used to auto-suggest a per-family time a fixed offset from a shared spine
 * time (e.g. "earliest leave" defaulting to 45 min before "arrive by") so
 * most people never have to think about these fields. */
export function timeInputToMinutes(t: TimeInput): number | null {
  const parts = parseTimeParts(t.text);
  if (!parts) return null;
  const ap = parts.forcedAp ?? t.ap;
  const hour = (parts.h % 12) + (ap === 'PM' ? 12 : 0);
  return hour * 60 + parts.m;
}

export function isoToMinutes(iso: string): number {
  return parseInt(iso.slice(11, 13), 10) * 60 + parseInt(iso.slice(14, 16), 10);
}

/** Inverse of timeInputToMinutes, clamped to a single day. */
export function minutesToTimeInput(minutes: number): TimeInput {
  const m = Math.max(0, Math.min(24 * 60 - 1, Math.round(minutes)));
  const ap: Meridiem = m < 12 * 60 ? 'AM' : 'PM';
  const h24 = Math.floor(m / 60);
  const h = ((h24 + 11) % 12) + 1;
  return { text: `${h}:${String(m % 60).padStart(2, '0')}`, ap };
}

export function TimeField({
  label,
  value,
  onChange,
  invalid = false,
}: {
  label: string;
  value: TimeInput;
  onChange: (t: TimeInput) => void;
  invalid?: boolean;
}) {
  function onText(text: string) {
    const parsed = parseTimeParts(text);
    onChange({ text, ap: parsed?.forcedAp ?? value.ap });
  }
  return (
    <View style={{ flex: 1 }}>
      <Text style={styles.label}>{label}</Text>
      <View style={styles.row}>
        <TextInput
          style={[styles.input, invalid && styles.inputInvalid]}
          placeholder="7:45"
          value={value.text}
          onChangeText={onText}
          keyboardType="numbers-and-punctuation"
          autoCorrect={false}
        />
        <Pressable
          onPress={() => onChange({ ...value, ap: value.ap === 'AM' ? 'PM' : 'AM' })}
          style={styles.apBtn}
          hitSlop={4}
        >
          <Text style={styles.apText}>{value.ap}</Text>
        </Pressable>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  label: { fontSize: 13, color: '#64748b', fontFamily: 'Nunito_600SemiBold', fontWeight: '600', marginBottom: 4 },
  row: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  input: {
    flex: 1, borderWidth: 1, borderColor: '#e2e8f0', borderRadius: 10,
    paddingHorizontal: 12, paddingVertical: 10, fontSize: 15, backgroundColor: '#fff',
  },
  inputInvalid: { borderColor: '#dc2626', borderWidth: 1.5 },
  apBtn: {
    borderWidth: 1, borderColor: '#cbd5e1', borderRadius: 10,
    paddingHorizontal: 12, paddingVertical: 10, backgroundColor: '#f8fafc',
  },
  apText: { fontSize: 14, fontFamily: 'Nunito_700Bold', fontWeight: '700', color: '#0f172a' },
});
