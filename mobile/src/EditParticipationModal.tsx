/**
 * Edit your own STANDING participation in a group event — same fields as
 * joining (ParticipantFields, shared with GroupEventForm), pre-filled from
 * your existing join, calling PATCH .../participation. Presented as the same
 * bottom sheet the per-day change sheet uses, so "Your plan → Edit" and
 * "double-tap a calendar day" read as two views of one thing.
 */

import { useState } from 'react';
import {
  ActivityIndicator, KeyboardAvoidingView, Modal, Platform, Pressable, ScrollView, StyleSheet, Text, View,
} from 'react-native';

import { updateParticipation } from './api';
import { AddressField, ParticipantFields } from './ParticipantFields';
import { hhmm } from './theme';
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
  const [earliestNoPref, setEarliestNoPref] = useState(!mine.out_earliest_leave);
  const [homeBy, setHomeBy] = useState<TimeInput>(
    mine.ret_home_by ? isoToTimeInput(mine.ret_home_by) : { ...EMPTY_TIME, ap: 'PM' },
  );
  const [homeByNoPref, setHomeByNoPref] = useState(!mine.ret_home_by);
  const [canDriveOut, setCanDriveOut] = useState(mine.can_drive_out);
  const [canDriveRet, setCanDriveRet] = useState(mine.can_drive_ret);
  const [seats, setSeats] = useState(String(mine.seats));
  const [partySize, setPartySize] = useState(String(mine.party_size ?? 1));
  const [joinOutbound, setJoinOutbound] = useState(mine.join_outbound);
  const [joinReturn, setJoinReturn] = useState(mine.join_return);
  const [retSame, setRetSame] = useState(mine.ret_destination == null);
  const [retDestQuery, setRetDestQuery] = useState('');
  const [retDest, setRetDest] = useState<Location | null>(mine.ret_destination);
  // My family's own return pickup time — null means "when the event lets out".
  const [retLeaveAt, setRetLeaveAt] = useState<TimeInput>(
    mine.ret_leave_at ? isoToTimeInput(mine.ret_leave_at) : { ...EMPTY_TIME, ap: 'PM' },
  );
  const [retLeaveDefault, setRetLeaveDefault] = useState(!mine.ret_leave_at);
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
      party_size: Math.max(1, parseInt(partySize, 10) || 1),
      join_outbound: joinOutbound,
      join_return: joinReturn,
    };
    if (joinOutbound && !earliestNoPref) {
      const leave = timeInputToIso(dateStr, earliestLeave);
      if (!leave) { setError('Enter the earliest time you can leave, or choose "No preference"'); return; }
      body.out_earliest_leave = leave;
    }
    if (joinReturn) {
      if (!retLeaveDefault) {
        const lv = timeInputToIso(dateStr, retLeaveAt);
        if (!lv) { setError('Enter your pickup time, or use the event time'); return; }
        body.ret_leave_at = lv;
      } else {
        body.ret_leave_at = null; // back to "when the event lets out"
      }
      if (!homeByNoPref) {
        const by = timeInputToIso(dateStr, homeBy);
        if (!by) { setError('Enter the time you need to be home by, or choose "No preference"'); return; }
        body.ret_home_by = by;
      }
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
    <Modal visible transparent animationType="fade" onRequestClose={onClose}>
      <KeyboardAvoidingView style={{ flex: 1 }} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
      <Pressable style={styles.backdrop} onPress={onClose}>
        <Pressable style={styles.sheet} onPress={() => {}}>
        <View style={styles.handleRow}>
          <Text style={styles.title}>Your plan</Text>
          <Pressable onPress={onClose} hitSlop={10}><Text style={styles.close}>Cancel</Text></Pressable>
        </View>
        <ScrollView contentContainerStyle={{ paddingBottom: 24 }} keyboardShouldPersistTaps="handled">
          <AddressField
            label="🏠 Your home" query={homeQuery} onQuery={setHomeQuery}
            picked={home} onPick={setHome}
          />
          <View style={{ marginTop: 12 }}>
            <ParticipantFields
            earliestLeave={earliestLeave} setEarliestLeave={setEarliestLeave}
            earliestNoPref={earliestNoPref} setEarliestNoPref={setEarliestNoPref}
            homeBy={homeBy} setHomeBy={setHomeBy}
            homeByNoPref={homeByNoPref} setHomeByNoPref={setHomeByNoPref}
            canDriveOut={canDriveOut} setCanDriveOut={setCanDriveOut}
            canDriveRet={canDriveRet} setCanDriveRet={setCanDriveRet}
            seats={seats} setSeats={setSeats}
            partySize={partySize} setPartySize={setPartySize}
            joinOutbound={joinOutbound} setJoinOutbound={setJoinOutbound}
            joinReturn={joinReturn} setJoinReturn={setJoinReturn}
            retSame={retSame} setRetSame={setRetSame}
            retDestQuery={retDestQuery} onRetDestQuery={setRetDestQuery}
            retDest={retDest} onRetDest={setRetDest}
            retLeaveAt={retLeaveAt} setRetLeaveAt={setRetLeaveAt}
            retLeaveDefault={retLeaveDefault} setRetLeaveDefault={setRetLeaveDefault}
            defaultRetLabel={event.ret_leave_at ? hhmm(event.ret_leave_at) : null}
            showReturn={event.two_way}
            />
          </View>
          {error && <Text style={styles.error}>{error}</Text>}
          <Pressable onPress={save} disabled={submitting} style={[styles.submitBtn, submitting && { opacity: 0.6 }]}>
            {submitting ? <ActivityIndicator color="#2F6FD6" /> : <Text style={styles.submitBtnText}>Save</Text>}
          </Pressable>
        </ScrollView>
        </Pressable>
      </Pressable>
      </KeyboardAvoidingView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  // The same bottom-sheet shell as the per-day change sheet.
  backdrop: { flex: 1, backgroundColor: 'rgba(15,23,42,0.45)', justifyContent: 'flex-end' },
  sheet: {
    width: '100%', maxHeight: '90%', backgroundColor: '#fff',
    borderTopLeftRadius: 18, borderTopRightRadius: 18, padding: 18,
  },
  handleRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 },
  title: { fontSize: 19, fontWeight: '800', color: '#0f172a' },
  close: { fontSize: 15, color: '#4A90E2', fontWeight: '600' },
  error: { color: '#dc2626', fontSize: 13, marginTop: 12 },
  submitBtn: { backgroundColor: '#e6effc', borderRadius: 14, paddingVertical: 14, alignItems: 'center', marginTop: 20 },
  submitBtnText: { color: '#2F6FD6', fontSize: 15, fontWeight: '700' },
});
