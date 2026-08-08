/**
 * Creator-only editing of an event's OWN plan — its place, weekdays, times,
 * and whether it's two-way. Deliberately NOT the multi-step create form
 * (GroupEventForm): editing an existing event touches none of the join /
 * share / participation flow, so a focused single-page form is clearer and
 * can't destabilize creation. Participants keep their participation; the
 * backend re-solves after a save (a changed time/place can change who fits).
 *
 * Saving asks for confirmation first — an edit reshapes everyone's plan, so
 * it shouldn't happen on a stray tap.
 */

import { useState } from 'react';
import { Alert, Modal, Pressable, ScrollView, StyleSheet, Switch, Text, TextInput, View } from 'react-native';

import { updateGroupEvent } from './api';
import { EVENT_EMOJIS } from './GroupEventForm';
import { AddressField, ToggleRow } from './ParticipantFields';
import { DAY_NAMES } from './theme';
import { EMPTY_TIME, isoToTimeInput, TimeField, TimeInput, timeInputToIso } from './TimeField';
import { GroupEvent, Location } from './types';

/** "2026-06-23T07:30:00" -> "6/23/2026" — the calendar date portion of an ISO
 * timestamp, kept as-is so an edit preserves whatever date the event carries
 * (a real date for one-time events, the shared anchor for recurring ones). */
function isoToDateStr(iso: string): string {
  const y = Number(iso.slice(0, 4));
  const mo = Number(iso.slice(5, 7));
  const d = Number(iso.slice(8, 10));
  return `${mo}/${d}/${y}`;
}

export function EventEditModal({
  event,
  meId,
  onSaved,
  onClose,
}: {
  event: GroupEvent;
  meId: string;
  onSaved: (ge: GroupEvent) => void;
  onClose: () => void;
}) {
  const [title, setTitle] = useState(event.title ?? '');
  const [emoji, setEmoji] = useState<string | null>(event.emoji ?? null);
  const [destQuery, setDestQuery] = useState('');
  const [dest, setDest] = useState<Location | null>(event.destination);
  const [days, setDays] = useState<number[]>(event.days);
  const [twoWay, setTwoWay] = useState(event.two_way);
  const [arriveBy, setArriveBy] = useState<TimeInput>(isoToTimeInput(event.out_arrive_by));
  const [leaveAt, setLeaveAt] = useState<TimeInput>(
    event.ret_leave_at ? isoToTimeInput(event.ret_leave_at) : EMPTY_TIME,
  );
  const [busy, setBusy] = useState(false);

  // Keep the event's existing calendar date; only the time-of-day is edited
  // here (the date field itself isn't part of this focused edit).
  const dateStr = isoToDateStr(event.out_arrive_by);

  function toggleDay(i: number) {
    setDays((cur) => (cur.includes(i) ? cur.filter((d) => d !== i) : [...cur, i].sort()));
  }

  async function doSave() {
    if (!dest) { Alert.alert('Pick a destination'); return; }
    const arrive = timeInputToIso(dateStr, arriveBy);
    if (!arrive) { Alert.alert('Enter a valid arrival time'); return; }
    let ret: string | null = null;
    if (twoWay) {
      ret = timeInputToIso(dateStr, leaveAt);
      if (!ret) { Alert.alert('Enter when the event lets out'); return; }
    }
    setBusy(true);
    try {
      const ge = await updateGroupEvent(event.id, {
        owner: meId,
        title: title.trim() || null,
        emoji,
        destination: dest,
        days,
        two_way: twoWay,
        out_arrive_by: arrive,
        ret_leave_at: ret,
      });
      onSaved(ge);
      onClose();
    } catch (e) {
      Alert.alert("Couldn't save", e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  function confirmSave() {
    Alert.alert(
      'Update this event?',
      "Everyone's plan is re-worked around the new details. Participants stay in, but who drives may change.",
      [
        { text: 'Cancel', style: 'cancel' },
        { text: 'Update', onPress: () => void doSave() },
      ],
    );
  }

  return (
    <Modal visible animationType="slide" onRequestClose={onClose}>
      <View style={styles.screen}>
        <View style={styles.handleRow}>
          <Text style={styles.title} numberOfLines={1}>Edit event</Text>
          <Pressable onPress={onClose} hitSlop={10}><Text style={styles.close}>Close</Text></Pressable>
        </View>
        <ScrollView contentContainerStyle={{ paddingBottom: 40 }} keyboardShouldPersistTaps="handled">
          <Text style={styles.label}>Title (optional)</Text>
          <TextInput
            style={styles.input}
            placeholder="e.g. Soccer practice carpool"
            value={title}
            onChangeText={setTitle}
          />

          <Text style={[styles.label, { marginTop: 12 }]}>Icon (optional)</Text>
          <View style={styles.emojiRow}>
            {EVENT_EMOJIS.map((e) => (
              <Pressable
                key={e}
                onPress={() => setEmoji((cur) => (cur === e ? null : e))}
                style={[styles.emojiChip, emoji === e && styles.emojiChipOn]}
              >
                <Text style={styles.emojiChipText}>{e}</Text>
              </Pressable>
            ))}
          </View>

          <View style={{ marginTop: 12 }}>
            <AddressField
              label={`${emoji ?? '🏁'} Destination`} query={destQuery} onQuery={setDestQuery}
              picked={dest} onPick={setDest}
            />
          </View>

          <Text style={[styles.label, { marginTop: 12 }]}>Repeats (optional)</Text>
          <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6, marginTop: 4 }}>
            {DAY_NAMES.map((n, i) => (
              <Pressable key={i} onPress={() => toggleDay(i)} style={[styles.dayChip, days.includes(i) && styles.dayChipOn]}>
                <Text style={[styles.dayChipText, days.includes(i) && styles.dayChipTextOn]}>{n}</Text>
              </Pressable>
            ))}
          </View>

          <View style={{ marginTop: 14 }}>
            <TimeField label="Arrive by (latest)" value={arriveBy} onChange={setArriveBy} />
          </View>

          <View style={{ marginTop: 14 }}>
            <ToggleRow
              label="Two-way"
              sub="Also plan a ride home from this event"
              value={twoWay}
              onChange={setTwoWay}
            />
          </View>
          {twoWay && (
            <View style={{ marginTop: 8 }}>
              <TimeField label="Event lets out (earliest)" value={leaveAt} onChange={setLeaveAt} />
            </View>
          )}

          <Pressable onPress={confirmSave} disabled={busy} style={[styles.saveBtn, busy && { opacity: 0.6 }]}>
            <Text style={styles.saveBtnText}>{busy ? 'Saving…' : 'Save changes'}</Text>
          </Pressable>
        </ScrollView>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: '#fff', paddingHorizontal: 16, paddingTop: 56 },
  handleRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 },
  title: { fontSize: 18, fontWeight: '800', color: '#111' },
  close: { fontSize: 15, color: '#4A90E2', fontWeight: '600' },
  label: { fontSize: 13, color: '#334155', fontWeight: '700', marginBottom: 4 },
  input: {
    borderWidth: 1, borderColor: '#e2e8f0', borderRadius: 10, paddingHorizontal: 12, paddingVertical: 10,
    fontSize: 15, color: '#0f172a',
  },
  emojiRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginBottom: 4 },
  emojiChip: {
    width: 46, height: 46, borderRadius: 12, alignItems: 'center', justifyContent: 'center',
    borderWidth: 1, borderColor: '#e2e8f0', backgroundColor: '#f8fafc',
  },
  emojiChipOn: { borderColor: '#4A90E2', borderWidth: 2, backgroundColor: '#eff6ff' },
  emojiChipText: { fontSize: 24 },
  dayChip: { paddingHorizontal: 12, paddingVertical: 8, borderRadius: 10, borderWidth: 1, borderColor: '#e2e8f0' },
  dayChipOn: { backgroundColor: '#eff6ff', borderColor: '#4A90E2' },
  dayChipText: { fontSize: 13, color: '#64748b', fontWeight: '700' },
  dayChipTextOn: { color: '#4A90E2' },
  saveBtn: { backgroundColor: '#e6effc', borderRadius: 14, paddingVertical: 14, alignItems: 'center', marginTop: 28 },
  saveBtnText: { color: '#2F6FD6', fontSize: 15, fontWeight: '700' },
});
