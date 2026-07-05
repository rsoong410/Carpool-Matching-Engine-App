/**
 * Group event detail — the shared spine (destination, days, windows) plus
 * every participant's own join: origin, whether they could drive, and which
 * leg(s) they're in. No one here has a "role" yet — an algorithm proposes
 * who actually drives once enough people have joined (a later phase); this
 * screen just shows/edits/leaves your own participation.
 */

import { useEffect, useState } from 'react';
import { Alert, Modal, Pressable, ScrollView, Share, StyleSheet, Text, TextInput, View } from 'react-native';

import { clearAvailability, getGroupEventAssignments, proposeGroupEvent, respondAssignment, setAvailability, skipOccurrence, unskipOccurrence } from './api';
import { ProposedAssignmentSection } from './ProposedAssignmentView';
import { hhmm } from './theme';
import { AvailabilityEntry, GroupEvent, Participant, ProposedLeg } from './types';

function participantLine(p: Participant): string {
  const legs = p.join_outbound && p.join_return ? 'Riding both ways'
    : p.join_outbound ? 'Riding there only'
    : p.join_return ? 'Riding back only'
    : 'Not riding';
  const drives = [p.can_drive_out ? 'there' : null, p.can_drive_ret ? 'back' : null].filter(Boolean);
  const drive = drives.length > 0
    ? ` · can drive ${drives.length === 2 ? 'both ways' : drives[0]} (${p.seats} seat${p.seats === 1 ? '' : 's'})`
    : '';
  return `${legs}${drive}`;
}

export function GroupEventDetail({
  event,
  meId,
  onEditMine,
  onLeave,
  onClose,
}: {
  event: GroupEvent;
  meId: string;
  onEditMine: () => void;
  onLeave: () => Promise<void>;
  onClose: () => void;
}) {
  const mine = event.participants.find((p) => p.owner === meId);
  const [outboundLeg, setOutboundLeg] = useState<ProposedLeg | null>(null);
  const [returnLeg, setReturnLeg] = useState<ProposedLeg | null>(null);
  const [proposing, setProposing] = useState(false);
  const [respondingId, setRespondingId] = useState<string | null>(null);

  // Load whatever's already been proposed (if anything) when the sheet
  // opens — this is a plain view, it never triggers a fresh solve on its own.
  useEffect(() => {
    let alive = true;
    getGroupEventAssignments(meId, event.id)
      .then((r) => { if (alive) { setOutboundLeg(r.outbound); setReturnLeg(r.return_leg); } })
      .catch(() => { /* nothing proposed yet, or offline — leave the section empty */ });
    return () => { alive = false; };
  }, [event.id, meId]);

  async function propose() {
    setProposing(true);
    try {
      const r = await proposeGroupEvent(meId, event.id);
      setOutboundLeg(r.outbound);
      setReturnLeg(r.return_leg);
    } catch (e) {
      Alert.alert("Couldn't propose", e instanceof Error ? e.message : String(e));
    } finally {
      setProposing(false);
    }
  }

  // Re-fetch BOTH legs after any response rather than trying to patch local
  // state in place — a declined driver role re-proposes server-side, and the
  // response body doesn't say which leg it belongs to, so a full re-fetch is
  // both simpler and unambiguous.
  async function respond(assignmentId: string, decision: 'accept' | 'decline') {
    setRespondingId(assignmentId);
    try {
      await respondAssignment(meId, assignmentId, decision);
      const r = await getGroupEventAssignments(meId, event.id);
      setOutboundLeg(r.outbound);
      setReturnLeg(r.return_leg);
    } catch (e) {
      Alert.alert("Couldn't respond", e instanceof Error ? e.message : String(e));
    } finally {
      setRespondingId(null);
    }
  }

  // "Not this Tuesday" without leaving the recurring series. Tracked locally
  // per session (there's no "list my skips" endpoint yet — un-skip works by
  // entering the same date again, same as skip does) rather than persisted
  // UI state; the actual skip/unskip itself is fully server-side and durable.
  const [skipDate, setSkipDate] = useState('');
  const [skippedDates, setSkippedDates] = useState<string[]>([]);
  const [skipBusy, setSkipBusy] = useState(false);
  const [skipError, setSkipError] = useState<string | null>(null);

  function parseSkipDate(): string | null {
    const m = skipDate.trim().match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
    if (!m) return null;
    const [, mo, day, yr] = m;
    return `${yr}-${mo.padStart(2, '0')}-${day.padStart(2, '0')}`;
  }

  async function doSkip() {
    const iso = parseSkipDate();
    if (!iso) { setSkipError('Enter a date like 7/15/2026'); return; }
    setSkipBusy(true);
    setSkipError(null);
    try {
      await skipOccurrence(meId, event.id, iso, 'both');
      setSkippedDates((cur) => (cur.includes(iso) ? cur : [...cur, iso]));
    } catch (e) {
      setSkipError(e instanceof Error ? e.message : String(e));
    } finally {
      setSkipBusy(false);
    }
  }

  async function doUnskip(iso: string) {
    setSkipBusy(true);
    try {
      await unskipOccurrence(meId, event.id, iso, 'both');
      setSkippedDates((cur) => cur.filter((d) => d !== iso));
    } catch (e) {
      setSkipError(e instanceof Error ? e.message : String(e));
    } finally {
      setSkipBusy(false);
    }
  }

  // Per-date "can you drive?" — overrides the static can_drive for one
  // occurrence ('unsure' = don't count on me; the app asks again the day
  // before). Seeded from the server's answers, updated in place as I answer.
  const [availDate, setAvailDate] = useState('');
  const [myAvail, setMyAvail] = useState<AvailabilityEntry[]>(
    event.availability.filter((a) => a.owner === meId),
  );
  const [availBusy, setAvailBusy] = useState(false);
  const [availError, setAvailError] = useState<string | null>(null);

  function parseAvailDate(): string | null {
    const m = availDate.trim().match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
    if (!m) return null;
    const [, mo, day, yr] = m;
    return `${yr}-${mo.padStart(2, '0')}-${day.padStart(2, '0')}`;
  }

  async function answerAvailability(state: 'yes' | 'no' | 'unsure') {
    const iso = parseAvailDate();
    if (!iso) { setAvailError('Enter a date like 7/15/2026'); return; }
    setAvailBusy(true);
    setAvailError(null);
    try {
      await setAvailability(meId, event.id, iso, state);
      setMyAvail((cur) => [
        ...cur.filter((a) => a.occ_date !== iso),
        { owner: meId, occ_date: iso, state },
      ].sort((x, y) => x.occ_date.localeCompare(y.occ_date)));
    } catch (e) {
      setAvailError(e instanceof Error ? e.message : String(e));
    } finally {
      setAvailBusy(false);
    }
  }

  async function undoAvailability(iso: string) {
    setAvailBusy(true);
    try {
      await clearAvailability(meId, event.id, iso);
      setMyAvail((cur) => cur.filter((a) => a.occ_date !== iso));
    } catch (e) {
      setAvailError(e instanceof Error ? e.message : String(e));
    } finally {
      setAvailBusy(false);
    }
  }

  async function share() {
    try {
      await Share.share({
        message: `Join "${event.title ?? event.destination.label ?? 'this ride'}" on Carpool! Open the app, go to Groups, and enter: ${event.invite_code}`,
      });
    } catch { /* dismissed */ }
  }
  function confirmLeave() {
    Alert.alert(
      'Leave this event?',
      "You can rejoin later with the event's code.",
      [
        { text: 'Cancel', style: 'cancel' },
        { text: 'Leave', style: 'destructive', onPress: onLeave },
      ],
    );
  }
  return (
    <Modal visible animationType="slide" onRequestClose={onClose}>
      <View style={styles.screen}>
        <View style={styles.handleRow}>
          <Text style={styles.title} numberOfLines={1}>{event.title || event.destination.label || 'Group event'}</Text>
          <Pressable onPress={onClose} hitSlop={10}><Text style={styles.close}>Close</Text></Pressable>
        </View>
        <ScrollView contentContainerStyle={{ paddingBottom: 32 }}>
          <View style={styles.summaryCard}>
            <Text style={styles.summaryLine}>🏁 {event.destination.label || 'Destination'}</Text>
            <Text style={styles.summaryLine}>
              Arrive by {hhmm(event.out_arrive_by)}
              {event.days.length > 0 ? ' · repeats' : ' · one-time'}
            </Text>
            {event.two_way && event.ret_leave_at && (
              <Text style={styles.summaryLine}>
                Heads home at {hhmm(event.ret_leave_at)}
              </Text>
            )}
          </View>

          <View style={styles.mintedBox}>
            <Text style={styles.mintedLabel}>Invite code</Text>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10, marginTop: 4 }}>
              <Text style={styles.mintedCode}>{event.invite_code}</Text>
              <Pressable onPress={share}><Text style={styles.linkText}>Share</Text></Pressable>
            </View>
          </View>

          {mine && (
            <View style={{ marginTop: 16 }}>
              <Text style={styles.sectionLabel}>Your participation</Text>
              <Text style={styles.mineLine}>{participantLine(mine)}</Text>
              <View style={{ flexDirection: 'row', gap: 16, marginTop: 8 }}>
                <Pressable onPress={onEditMine}><Text style={styles.linkText}>Edit</Text></Pressable>
                <Pressable onPress={confirmLeave}><Text style={styles.leaveText}>Leave this event</Text></Pressable>
              </View>
            </View>
          )}

          {mine && event.days.length > 0 && (
            <View style={{ marginTop: 16 }}>
              <Text style={styles.sectionLabel}>Skip a single date</Text>
              <Text style={styles.mineLine}>
                Change of plans just this once? Drop out of one occurrence without leaving the series.
              </Text>
              <View style={{ flexDirection: 'row', gap: 8, marginTop: 8 }}>
                <TextInput
                  style={styles.dateInput}
                  placeholder="M/D/YYYY"
                  value={skipDate}
                  onChangeText={setSkipDate}
                />
                <Pressable onPress={doSkip} disabled={skipBusy} style={[styles.skipBtn, skipBusy && { opacity: 0.6 }]}>
                  <Text style={styles.skipBtnText}>{skipBusy ? '…' : 'Skip'}</Text>
                </Pressable>
              </View>
              {skipError && <Text style={styles.error}>{skipError}</Text>}
              {skippedDates.map((d) => (
                <View key={d} style={styles.row}>
                  <Text style={styles.name}>Skipped {d}</Text>
                  <Pressable onPress={() => doUnskip(d)} disabled={skipBusy}>
                    <Text style={styles.linkText}>Undo</Text>
                  </Pressable>
                </View>
              ))}
            </View>
          )}

          {mine && event.days.length > 0 && (
            <View style={{ marginTop: 16 }}>
              <Text style={styles.sectionLabel}>Can you drive on a specific date?</Text>
              <Text style={styles.mineLine}>
                Overrides your usual answer for one occurrence — the assignment for that day is redone.
              </Text>
              <View style={{ flexDirection: 'row', gap: 8, marginTop: 8 }}>
                <TextInput
                  style={styles.dateInput}
                  placeholder="M/D/YYYY"
                  value={availDate}
                  onChangeText={setAvailDate}
                />
              </View>
              <View style={{ flexDirection: 'row', gap: 8, marginTop: 8 }}>
                {(['yes', 'no', 'unsure'] as const).map((s) => (
                  <Pressable
                    key={s}
                    onPress={() => answerAvailability(s)}
                    disabled={availBusy}
                    style={[styles.availBtn, availBusy && { opacity: 0.6 }]}
                  >
                    <Text style={styles.availBtnText}>
                      {s === 'yes' ? '✓ Can drive' : s === 'no' ? "✗ Can't drive" : '? Not sure'}
                    </Text>
                  </Pressable>
                ))}
              </View>
              {availError && <Text style={styles.error}>{availError}</Text>}
              {myAvail.map((a) => (
                <View key={a.occ_date} style={styles.row}>
                  <Text style={styles.name}>
                    {a.occ_date}: {a.state === 'yes' ? 'can drive' : a.state === 'no' ? "can't drive" : 'not sure'}
                  </Text>
                  <Pressable onPress={() => undoAvailability(a.occ_date)} disabled={availBusy}>
                    <Text style={styles.linkText}>Undo</Text>
                  </Pressable>
                </View>
              ))}
            </View>
          )}

          <Text style={styles.sectionLabel}>
            {event.participants.length} participant{event.participants.length === 1 ? '' : 's'}
          </Text>
          {event.participants.map((p) => (
            <View key={p.id} style={styles.row}>
              <Text style={styles.name} numberOfLines={1}>{p.owner === meId ? 'You' : p.username ?? 'Someone'}</Text>
              <Text style={styles.meta} numberOfLines={1}>{participantLine(p)}</Text>
            </View>
          ))}

          <ProposedAssignmentSection
            outbound={outboundLeg}
            returnLeg={returnLeg}
            meId={meId}
            proposing={proposing}
            respondingId={respondingId}
            onPropose={propose}
            onRespond={respond}
          />
        </ScrollView>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: '#fff', paddingHorizontal: 16, paddingTop: 56 },
  handleRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 },
  title: { fontSize: 18, fontFamily: 'Nunito_800ExtraBold', fontWeight: '800', color: '#111', flex: 1, marginRight: 12 },
  close: { fontSize: 15, color: '#3B6FF0', fontFamily: 'Nunito_600SemiBold', fontWeight: '600' },
  summaryCard: { backgroundColor: '#f8fafc', borderRadius: 10, padding: 12 },
  summaryLine: { fontSize: 14, color: '#334155', marginTop: 2 },
  mintedBox: { marginTop: 12, backgroundColor: '#eef2ff', borderRadius: 10, padding: 12 },
  mintedLabel: { fontSize: 12, color: '#4338ca', fontFamily: 'Nunito_600SemiBold', fontWeight: '600' },
  mintedCode: { fontSize: 20, letterSpacing: 3, color: '#312e81', fontFamily: 'Nunito_800ExtraBold', fontWeight: '800' },
  linkText: { fontSize: 14, color: '#3B6FF0', fontFamily: 'Nunito_700Bold', fontWeight: '700' },
  leaveText: { fontSize: 14, color: '#dc2626', fontFamily: 'Nunito_700Bold', fontWeight: '700' },
  dateInput: {
    flex: 1, borderWidth: 1, borderColor: '#e2e8f0', borderRadius: 10,
    paddingHorizontal: 12, paddingVertical: 8, fontSize: 14,
  },
  skipBtn: { backgroundColor: '#0f172a', borderRadius: 10, paddingHorizontal: 16, justifyContent: 'center' },
  skipBtnText: { color: '#fff', fontSize: 13, fontFamily: 'Nunito_700Bold', fontWeight: '700' },
  availBtn: {
    flex: 1, borderWidth: 1, borderColor: '#cbd5e1', borderRadius: 10,
    paddingVertical: 8, alignItems: 'center', backgroundColor: '#f8fafc',
  },
  availBtnText: { fontSize: 13, color: '#0f172a', fontFamily: 'Nunito_700Bold', fontWeight: '700' },
  error: { color: '#dc2626', fontSize: 13, marginTop: 6 },
  sectionLabel: {
    fontSize: 12, color: '#94a3b8', fontFamily: 'Nunito_700Bold', fontWeight: '700',
    textTransform: 'uppercase', letterSpacing: 0.5, marginTop: 20, marginBottom: 6,
  },
  mineLine: { fontSize: 14, color: '#0f172a' },
  row: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingVertical: 10,
    borderBottomWidth: 1, borderBottomColor: '#f1f5f9', gap: 10,
  },
  name: { fontSize: 14, fontFamily: 'Nunito_700Bold', fontWeight: '700', color: '#0f172a', flex: 1 },
  meta: { fontSize: 13, color: '#64748b' },
});
