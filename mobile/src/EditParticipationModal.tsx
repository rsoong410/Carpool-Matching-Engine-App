/**
 * Edit your own participation in a group event — same fields as joining
 * (ParticipantFields, shared with GroupEventForm), just pre-filled from your
 * existing join and calling PATCH .../participation instead of a fresh join.
 */

import { useState } from 'react';
import { ActivityIndicator, Modal, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';

import { updateParticipation } from './api';
import { AddressField, ParticipantFields } from './GroupEventForm';
import { EMPTY_TIME, isoToTimeInput, timeInputToIso, TimeInput } from './TimeField';
import { GroupEvent, Location, Participant, ParticipantIn } from './types';

/** The event's own date as "M/D/YYYY" — the single times the user edits
 * must land on that calendar date when rebuilt into ISO datetimes. */
function eventDateStr(event: GroupEvent): string {
  const iso = event.out_arrive_by;
  return `${Number(iso.slice(5, 7))}/${Number(iso.slice(8, 10))}/${iso.slice(0, 4)}`;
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
  const [homeQuery, setHomeQuery] = useState('');
  const [home, setHome] = useState<Location | null>(mine.origin);
  const [earliestLeave, setEarliestLeave] = useState<TimeInput>(
    mine.out_earliest_leave ? isoToTimeInput(mine.out_earliest_leave) : EMPTY_TIME,
  );
  const [homeBy, setHomeBy] = useState<TimeInput>(
    mine.ret_home_by ? isoToTimeInput(mine.ret_home_by) : { ...EMPTY_TIME, ap: 'PM' },
  );
  const [canDriveOut, setCanDriveOut] = useState(mine.can_drive_out);
  const [canDriveRet, setCanDriveRet] = useState(mine.can_drive_ret);
  const [seats, setSeats] = useState(String(mine.seats));
  const [joinOutbound, setJoinOutbound] = useState(mine.join_outbound);
  const [joinReturn, setJoinReturn] = useState(mine.join_return);
  const [retSame, setRetSame] = useState(mine.ret_destination == null);
  const [retDestQuery, setRetDestQuery] = useState('');
  const [retDest, setRetDest] = useState<Location | null>(mine.ret_destination);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function save() {
    setError(null);
    if (!home) { setError('Set your home address'); return; }
    const dateStr = eventDateStr(event);
    const anyDriving = (joinOutbound && canDriveOut) || (joinReturn && canDriveRet);
    const body: ParticipantIn = {
      origin: home,
      can_drive_out: joinOutbound && canDriveOut,
      can_drive_ret: joinReturn && canDriveRet,
      seats: anyDriving ? Math.max(1, parseInt(seats, 10) || 1) : 1,
      join_outbound: joinOutbound,
      join_return: joinReturn,
    };
    if (joinOutbound) {
      const leave = timeInputToIso(dateStr, earliestLeave);
      if (!leave) { setError('Enter the earliest time you can leave'); return; }
      body.out_earliest_leave = leave;
    }
    if (joinReturn) {
      const by = timeInputToIso(dateStr, homeBy);
      if (!by) { setError('Enter the time you need to be home by'); return; }
      body.ret_home_by = by;
      if (!retSame) {
        if (!retDest) { setError('Pick your drop-off address for the way back'); return; }
        body.ret_destination = retDest;
      }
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
          <AddressField
            label="🏠 Your home" query={homeQuery} onQuery={setHomeQuery}
            picked={home} onPick={setHome}
          />
          <View style={{ marginTop: 12 }}>
            <ParticipantFields
            earliestLeave={earliestLeave} setEarliestLeave={setEarliestLeave}
            homeBy={homeBy} setHomeBy={setHomeBy}
            canDriveOut={canDriveOut} setCanDriveOut={setCanDriveOut}
            canDriveRet={canDriveRet} setCanDriveRet={setCanDriveRet}
            seats={seats} setSeats={setSeats}
            joinOutbound={joinOutbound} setJoinOutbound={setJoinOutbound}
            joinReturn={joinReturn} setJoinReturn={setJoinReturn}
            retSame={retSame} setRetSame={setRetSame}
            retDestQuery={retDestQuery} onRetDestQuery={setRetDestQuery}
            retDest={retDest} onRetDest={setRetDest}
            showReturn={event.two_way}
            />
          </View>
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
