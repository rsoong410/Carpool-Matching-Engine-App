/**
 * Edit your own participation in a group event — same fields as joining
 * (ParticipantFields, shared with GroupEventForm), just pre-filled from your
 * existing join and calling PATCH .../participation instead of a fresh join.
 */

import { useState } from 'react';
import { ActivityIndicator, Modal, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';

import { updateParticipation } from './api';
import { ParticipantFields, toIso } from './GroupEventForm';
import { GroupEvent, Location, Participant } from './types';

/** Split an ISO datetime back into ("M/D/YYYY", "h:mm AM/PM") for prefilling
 * the same free-text fields ParticipantFields/toIso already work with. */
function fromIso(iso: string): { date: string; time: string } {
  const d = new Date(iso);
  const date = `${d.getMonth() + 1}/${d.getDate()}/${d.getFullYear()}`;
  let h = d.getHours();
  const ap = h < 12 ? 'AM' : 'PM';
  h = ((h + 11) % 12) + 1;
  const time = `${h}:${String(d.getMinutes()).padStart(2, '0')} ${ap}`;
  return { date, time };
}

export function EditParticipationModal({
  owner,
  event,
  mine,
  onSaved,
  onClose,
}: {
  owner: string;
  event: GroupEvent;
  mine: Participant;
  onSaved: (ge: GroupEvent) => void;
  onClose: () => void;
}) {
  const seed = mine.out_pickup_earliest ? fromIso(mine.out_pickup_earliest)
    : mine.ret_arrival_earliest ? fromIso(mine.ret_arrival_earliest)
    : { date: '', time: '' };

  const [homeQuery, setHomeQuery] = useState('');
  const [home, setHome] = useState<Location | null>(mine.origin);
  const [outEarliest, setOutEarliest] = useState(mine.out_pickup_earliest ? fromIso(mine.out_pickup_earliest).time : '');
  const [outLatest, setOutLatest] = useState(mine.out_pickup_latest ? fromIso(mine.out_pickup_latest).time : '');
  const [retEarliest, setRetEarliest] = useState(mine.ret_arrival_earliest ? fromIso(mine.ret_arrival_earliest).time : '');
  const [retLatest, setRetLatest] = useState(mine.ret_arrival_latest ? fromIso(mine.ret_arrival_latest).time : '');
  const [canDrive, setCanDrive] = useState(mine.can_drive);
  const [seats, setSeats] = useState(String(mine.seats));
  const [joinOutbound, setJoinOutbound] = useState(mine.join_outbound);
  const [joinReturn, setJoinReturn] = useState(mine.join_return);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function save() {
    setError(null);
    if (!home) { setError('Set your home address'); return; }
    const dateStr = seed.date || (new Date(Date.now() + 86400000)).toLocaleDateString();
    const body = {
      origin: home, can_drive: canDrive, seats: canDrive ? Math.max(1, parseInt(seats, 10) || 1) : 1,
      join_outbound: joinOutbound, join_return: joinReturn,
    } as Parameters<typeof updateParticipation>[2];
    if (joinOutbound) {
      const oe = toIso(dateStr, outEarliest);
      const ol = toIso(dateStr, outLatest);
      if (!oe || !ol) { setError('Enter a valid "leave home" time range'); return; }
      body.out_pickup_earliest = oe;
      body.out_pickup_latest = ol;
    }
    if (joinReturn) {
      const re = toIso(dateStr, retEarliest);
      const rl = toIso(dateStr, retLatest);
      if (!re || !rl) { setError('Enter a valid "be home by" time range'); return; }
      body.ret_arrival_earliest = re;
      body.ret_arrival_latest = rl;
    }
    setSubmitting(true);
    try {
      onSaved(await updateParticipation(owner, event.id, body));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Modal visible animationType="slide" onRequestClose={onClose}>
      <View style={styles.screen}>
        <View style={styles.handleRow}>
          <Text style={styles.title}>Edit your participation</Text>
          <Pressable onPress={onClose} hitSlop={10}><Text style={styles.close}>Cancel</Text></Pressable>
        </View>
        <ScrollView contentContainerStyle={{ paddingBottom: 32 }}>
          <ParticipantFields
            homeQuery={homeQuery} onHomeQuery={setHomeQuery} home={home} onHome={setHome}
            outEarliest={outEarliest} setOutEarliest={setOutEarliest} outLatest={outLatest} setOutLatest={setOutLatest}
            retEarliest={retEarliest} setRetEarliest={setRetEarliest} retLatest={retLatest} setRetLatest={setRetLatest}
            canDrive={canDrive} setCanDrive={setCanDrive} seats={seats} setSeats={setSeats}
            joinOutbound={joinOutbound} setJoinOutbound={setJoinOutbound}
            joinReturn={joinReturn} setJoinReturn={setJoinReturn}
            showReturn={event.two_way}
          />
          {error && <Text style={styles.error}>{error}</Text>}
          <Pressable onPress={save} disabled={submitting} style={[styles.submitBtn, submitting && { opacity: 0.6 }]}>
            {submitting ? <ActivityIndicator color="#fff" /> : <Text style={styles.submitBtnText}>Save</Text>}
          </Pressable>
        </ScrollView>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: '#fff', paddingHorizontal: 16, paddingTop: 56 },
  handleRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 },
  title: { fontSize: 18, fontFamily: 'Nunito_800ExtraBold', fontWeight: '800', color: '#111' },
  close: { fontSize: 15, color: '#3B6FF0', fontFamily: 'Nunito_600SemiBold', fontWeight: '600' },
  error: { color: '#dc2626', fontSize: 13, marginTop: 12 },
  submitBtn: { backgroundColor: '#3B6FF0', borderRadius: 12, paddingVertical: 14, alignItems: 'center', marginTop: 20 },
  submitBtnText: { color: '#fff', fontSize: 16, fontFamily: 'Nunito_700Bold', fontWeight: '700' },
});
