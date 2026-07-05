/**
 * Group event detail — the shared plan (place, days, times) plus every
 * family's own participation, an occurrence CALENDAR (tap a date to skip it
 * or answer "can you drive that day?"), and the current driver assignment
 * (maintained automatically by the server — nobody runs the algorithm by
 * hand; you can volunteer to drive a leg instead).
 */

import * as Clipboard from 'expo-clipboard';
import { useEffect, useState } from 'react';
import { Alert, Modal, Pressable, ScrollView, Share, StyleSheet, Text, View } from 'react-native';

import {
  clearAvailability,
  deleteGroupEvent,
  getGroupEventAssignments,
  respondAssignment,
  setAvailability,
  skipOccurrence,
  unskipOccurrence,
  volunteerToDrive,
} from './api';
import { MonthGrid } from './MonthGrid';
import { ProposedAssignmentSection } from './ProposedAssignmentView';
import { hhmm } from './theme';
import { GroupEvent, Participant, ProposedLeg } from './types';

/** The short, human name of where this event happens — the title if the
 * creator gave one, else just the first component of the geocoded address
 * ("McLean High School", not five comma-separated jurisdiction levels). */
export function eventPlaceName(e: GroupEvent): string {
  if (e.title?.trim()) return e.title.trim();
  const label = e.destination.label ?? '';
  return label.split(',')[0].trim() || 'Group event';
}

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

function isoDate(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

const DOT = { skip: '#dc2626', yes: '#16a34a', no: '#9ca3af', unsure: '#d97706' } as const;

export function GroupEventDetail({
  event,
  meId,
  onEditMine,
  onLeave,
  onDelete = null,
  onEventChanged = null,
  onClose,
}: {
  event: GroupEvent;
  meId: string;
  onEditMine: () => void;
  onLeave: () => Promise<void>;
  // Present only for the event's creator — deleting removes it for everyone.
  onDelete?: (() => Promise<void>) | null;
  // Volunteer/skip/availability answers return a fresh event — let the
  // parent's list stay in sync.
  onEventChanged?: ((ge: GroupEvent) => void) | null;
  onClose: () => void;
}) {
  const mine = event.participants.find((p) => p.owner === meId);
  const isCreator = event.owner === meId;
  const [outboundLeg, setOutboundLeg] = useState<ProposedLeg | null>(null);
  const [returnLeg, setReturnLeg] = useState<ProposedLeg | null>(null);
  const [respondingId, setRespondingId] = useState<string | null>(null);
  const [volunteerBusy, setVolunteerBusy] = useState(false);

  async function refreshAssignments() {
    try {
      const r = await getGroupEventAssignments(meId, event.id);
      setOutboundLeg(r.outbound);
      setReturnLeg(r.return_leg);
    } catch { /* nothing assigned yet, or offline — leave the section empty */ }
  }

  // The server keeps the assignment current on its own — this is a plain
  // view, refreshed when the sheet opens and after any action below. A
  // seat you're given is accepted automatically (there's no reason to make
  // someone tap "Accept" on a plan the app already built from their own
  // answers) — the only action offered is backing out of a seat that
  // doesn't work, via `respond(..., 'decline')`.
  useEffect(() => {
    let alive = true;
    getGroupEventAssignments(meId, event.id)
      .then((r) => {
        if (!alive) return;
        setOutboundLeg(r.outbound);
        setReturnLeg(r.return_leg);
        for (const leg of [r.outbound, r.return_leg]) {
          for (const car of leg?.cars ?? []) {
            const mine = car.members.find((m) => m.owner === meId);
            if (mine && mine.response === 'pending') respondAssignment(meId, car.id, 'accept');
          }
        }
      })
      .catch(() => { /* see above */ });
    return () => { alive = false; };
  }, [event.id, meId]);

  async function respond(assignmentId: string, decision: 'accept' | 'decline') {
    setRespondingId(assignmentId);
    try {
      await respondAssignment(meId, assignmentId, decision);
      await refreshAssignments();
    } catch (e) {
      Alert.alert("Couldn't respond", e instanceof Error ? e.message : String(e));
    } finally {
      setRespondingId(null);
    }
  }

  async function volunteer(leg: 'outbound' | 'return', volunteering: boolean) {
    setVolunteerBusy(true);
    try {
      const ge = await volunteerToDrive(meId, event.id, leg, volunteering);
      onEventChanged?.(ge);
      await refreshAssignments();
    } catch (e) {
      Alert.alert("Couldn't update", e instanceof Error ? e.message : String(e));
    } finally {
      setVolunteerBusy(false);
    }
  }

  // --- the occurrence calendar: tap a date, then choose what changes -------
  const [dayAction, setDayAction] = useState<{ iso: string; label: string } | null>(null);
  const [dayLeg, setDayLeg] = useState<'outbound' | 'return' | 'both'>('both');
  const [dayBusy, setDayBusy] = useState(false);

  const mySkips = event.exceptions.filter((x) => x.owner === meId);
  const myAvail = event.availability.filter((a) => a.owner === meId);

  function occursOn(date: Date): boolean {
    if (event.days.length === 0) {
      const iso = event.out_arrive_by;
      return isoDate(date) === iso.slice(0, 10);
    }
    return event.days.includes(date.getDay());
  }

  function dotsFor(date: Date): string[] {
    const iso = isoDate(date);
    const dots: string[] = [];
    if (mySkips.some((x) => x.occ_date === iso)) dots.push(DOT.skip);
    const a = myAvail.find((x) => x.occ_date === iso);
    if (a) dots.push(DOT[a.state]);
    return dots.slice(0, 2);
  }

  async function runDayAction(action: () => Promise<GroupEvent | unknown | void>) {
    setDayBusy(true);
    try {
      await action();
      setDayAction(null);
    } catch (e) {
      Alert.alert("Couldn't save", e instanceof Error ? e.message : String(e));
    } finally {
      setDayBusy(false);
    }
  }

  async function share() {
    try {
      await Share.share({
        message: `Join "${eventPlaceName(event)}" on Carpool! Open the app, tap the 🔑 key, and enter: ${event.invite_code}`,
      });
    } catch { /* dismissed */ }
  }
  const [copied, setCopied] = useState(false);
  async function copyCode() {
    await Clipboard.setStringAsync(event.invite_code);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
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
  function confirmDelete() {
    Alert.alert(
      'Delete this event?',
      'It disappears for every family — participation, assignments, everything.',
      [
        { text: 'Cancel', style: 'cancel' },
        { text: 'Delete', style: 'destructive', onPress: () => onDelete?.() },
      ],
    );
  }

  const daySkipped = dayAction ? mySkips.some((x) => x.occ_date === dayAction.iso) : false;
  const dayAnswer = dayAction ? myAvail.find((a) => a.occ_date === dayAction.iso)?.state ?? null : null;

  return (
    <Modal visible animationType="slide" onRequestClose={onClose}>
      <View style={styles.screen}>
        <View style={styles.handleRow}>
          <Text style={styles.title} numberOfLines={1}>{eventPlaceName(event)}</Text>
          <Pressable onPress={onClose} hitSlop={10}><Text style={styles.close}>Close</Text></Pressable>
        </View>
        <ScrollView contentContainerStyle={{ paddingBottom: 32 }}>
          <View style={styles.summaryCard}>
            <Text style={styles.summaryPlace} numberOfLines={1}>🏁 {eventPlaceName(event)}</Text>
            <Text style={styles.summaryLine}>
              Everyone there by {hhmm(event.out_arrive_by)}
              {event.two_way && event.ret_leave_at ? ` · heads home at ${hhmm(event.ret_leave_at)}` : ''}
            </Text>
            <Text style={styles.summaryLine}>
              {event.days.length > 0 ? 'Repeats weekly' : 'One-time'} · {
                event.participants.filter((p) => p.status === 'joined').length
              } famil{event.participants.filter((p) => p.status === 'joined').length === 1 ? 'y' : 'ies'}
            </Text>
          </View>

          <View style={styles.mintedBox}>
            <Text style={styles.mintedLabel}>Invite code</Text>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 12, marginTop: 4 }}>
              <Text style={styles.mintedCode}>{event.invite_code}</Text>
              <Pressable onPress={copyCode}><Text style={styles.linkText}>{copied ? 'Copied ✓' : 'Copy'}</Text></Pressable>
              <Pressable onPress={share}><Text style={styles.linkText}>Share</Text></Pressable>
            </View>
          </View>

          {mine && (
            <View style={{ marginTop: 16 }}>
              <Text style={styles.sectionLabel}>Your participation</Text>
              <Text style={styles.mineLine}>{participantLine(mine)}</Text>
              {mine.out_earliest_leave && (
                <Text style={styles.mineSub}>Earliest you can leave: {hhmm(mine.out_earliest_leave)}</Text>
              )}
              {mine.ret_home_by && (
                <Text style={styles.mineSub}>
                  Home by {hhmm(mine.ret_home_by)}
                  {mine.ret_destination ? ` · dropped at ${(mine.ret_destination.label ?? '').split(',')[0] || 'a different address'}` : ''}
                </Text>
              )}
              <View style={{ flexDirection: 'row', gap: 16, marginTop: 8 }}>
                <Pressable onPress={onEditMine}><Text style={styles.linkText}>Edit</Text></Pressable>
                {!isCreator && (
                  <Pressable onPress={confirmLeave}><Text style={styles.dangerText}>Leave this event</Text></Pressable>
                )}
              </View>
            </View>
          )}

          {mine && (
            <View style={{ marginTop: 16 }}>
              <Text style={styles.sectionLabel}>Your days</Text>
              <Text style={styles.mineSub}>
                This is just for your own riding/driving answers on specific
                dates — tap a highlighted day to say you're not going that day,
                or whether you can drive it.
              </Text>
              <MonthGrid
                dotsForDate={dotsFor}
                isDayEnabled={occursOn}
                onPressDay={(date) => {
                  setDayLeg('both');
                  setDayAction({
                    iso: isoDate(date),
                    label: date.toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric' }),
                  });
                }}
              />
              <View style={styles.legendRow}>
                <Text style={[styles.legendItem, { color: DOT.skip }]}>● skipped</Text>
                <Text style={[styles.legendItem, { color: DOT.yes }]}>● can drive</Text>
                <Text style={[styles.legendItem, { color: DOT.no }]}>● can't</Text>
                <Text style={[styles.legendItem, { color: DOT.unsure }]}>● unsure</Text>
              </View>
            </View>
          )}

          <Text style={styles.sectionLabel}>
            {event.participants.filter((p) => p.status === 'joined').length} participant{event.participants.filter((p) => p.status === 'joined').length === 1 ? '' : 's'}
          </Text>
          {event.participants.filter((p) => p.status === 'joined').map((p) => (
            <View key={p.id} style={styles.row}>
              <Text style={styles.name} numberOfLines={1}>{p.owner === meId ? 'You' : p.username ?? 'Someone'}</Text>
              <Text style={styles.meta} numberOfLines={1}>{participantLine(p)}</Text>
            </View>
          ))}

          <ProposedAssignmentSection
            outbound={outboundLeg}
            returnLeg={returnLeg}
            meId={meId}
            respondingId={respondingId}
            onRespond={respond}
            twoWay={event.two_way}
            volunteeringOut={!!mine?.prefers_drive_out}
            volunteeringRet={!!mine?.prefers_drive_ret}
            volunteerBusy={volunteerBusy}
            onVolunteer={mine ? volunteer : null}
          />

          {isCreator && onDelete && (
            <Pressable onPress={confirmDelete} style={styles.deleteBtn}>
              <Text style={styles.deleteBtnText}>Delete this event</Text>
            </Pressable>
          )}
        </ScrollView>
      </View>

      {dayAction && (
        <Modal visible transparent animationType="fade" onRequestClose={() => setDayAction(null)}>
          <Pressable style={styles.dayBackdrop} onPress={() => setDayAction(null)}>
            <Pressable style={styles.dayCard} onPress={() => {}}>
              <Text style={styles.dayTitle}>{dayAction.label}</Text>

              {event.two_way && (
                <View style={styles.legToggleRow}>
                  {(['outbound', 'return', 'both'] as const).map((l) => (
                    <Pressable
                      key={l}
                      onPress={() => setDayLeg(l)}
                      style={[styles.legToggle, dayLeg === l && styles.legToggleOn]}
                    >
                      <Text style={[styles.legToggleText, dayLeg === l && styles.legToggleTextOn]}>
                        {l === 'outbound' ? 'There' : l === 'return' ? 'Back' : 'Both'}
                      </Text>
                    </Pressable>
                  ))}
                </View>
              )}

              <Text style={styles.dayHint}>
                Are you riding {dayLeg === 'return' ? 'back' : dayLeg === 'both' ? 'that day' : 'there'}?
              </Text>
              <View style={{ flexDirection: 'row', gap: 8 }}>
                <Pressable
                  disabled={dayBusy}
                  style={[styles.dayChipBtn, !daySkipped && styles.dayChipBtnOn]}
                  onPress={() => daySkipped && runDayAction(async () => {
                    for (const x of mySkips.filter((s) => s.occ_date === dayAction.iso)) {
                      await unskipOccurrence(meId, event.id, dayAction.iso, x.leg);
                    }
                  })}
                >
                  <Text style={[styles.dayChipText, !daySkipped && styles.dayChipTextOn]}>✓ Yes</Text>
                </Pressable>
                <Pressable
                  disabled={dayBusy}
                  style={[styles.dayChipBtn, daySkipped && styles.dayChipBtnOn]}
                  onPress={() => !daySkipped && runDayAction(
                    () => skipOccurrence(meId, event.id, dayAction.iso, event.two_way ? dayLeg : 'outbound'),
                  )}
                >
                  <Text style={[styles.dayChipText, daySkipped && styles.dayChipTextOn]}>✗ No, skip this day</Text>
                </Pressable>
              </View>

              {!daySkipped && (
                <>
                  <View style={styles.daySep} />
                  <Text style={styles.dayHint}>Can you drive that day?</Text>
                  <View style={{ flexDirection: 'row', gap: 8 }}>
                    {(['yes', 'no', 'unsure'] as const).map((s) => (
                      <Pressable
                        key={s}
                        disabled={dayBusy}
                        style={[styles.dayChipBtn, dayAnswer === s && styles.dayChipBtnOn]}
                        onPress={() => runDayAction(() => setAvailability(meId, event.id, dayAction.iso, s))}
                      >
                        <Text style={[styles.dayChipText, dayAnswer === s && styles.dayChipTextOn]}>
                          {s === 'yes' ? '✓ Can drive' : s === 'no' ? "✗ Can't" : '? Not sure'}
                        </Text>
                      </Pressable>
                    ))}
                  </View>
                </>
              )}
              {dayAnswer && (
                <Pressable
                  disabled={dayBusy}
                  style={[styles.dayActionBtn, { marginTop: 10 }]}
                  onPress={() => runDayAction(() => clearAvailability(meId, event.id, dayAction.iso))}
                >
                  <Text style={styles.dayActionText}>Clear drive answer</Text>
                </Pressable>
              )}
            </Pressable>
          </Pressable>
        </Modal>
      )}
    </Modal>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: '#fff', paddingHorizontal: 16, paddingTop: 56 },
  handleRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 },
  title: { fontSize: 18, fontFamily: 'Nunito_800ExtraBold', fontWeight: '800', color: '#111', flex: 1, marginRight: 12 },
  close: { fontSize: 15, color: '#3B6FF0', fontFamily: 'Nunito_600SemiBold', fontWeight: '600' },
  summaryCard: { backgroundColor: '#f8fafc', borderRadius: 16, padding: 14, borderWidth: 1, borderColor: '#e2e8f0' },
  summaryPlace: { fontSize: 16, fontFamily: 'Nunito_800ExtraBold', fontWeight: '800', color: '#0f172a' },
  summaryLine: { fontSize: 14, color: '#334155', marginTop: 4 },
  mintedBox: { marginTop: 12, backgroundColor: '#eef2ff', borderRadius: 16, padding: 14 },
  mintedLabel: { fontSize: 12, color: '#4338ca', fontFamily: 'Nunito_600SemiBold', fontWeight: '600' },
  mintedCode: { fontSize: 20, letterSpacing: 3, color: '#312e81', fontFamily: 'Nunito_800ExtraBold', fontWeight: '800' },
  linkText: { fontSize: 14, color: '#3B6FF0', fontFamily: 'Nunito_700Bold', fontWeight: '700' },
  dangerText: { fontSize: 14, color: '#dc2626', fontFamily: 'Nunito_700Bold', fontWeight: '700' },
  sectionLabel: {
    fontSize: 12, color: '#94a3b8', fontFamily: 'Nunito_700Bold', fontWeight: '700',
    textTransform: 'uppercase', letterSpacing: 0.5, marginTop: 20, marginBottom: 6,
  },
  mineLine: { fontSize: 14, color: '#0f172a', fontFamily: 'Nunito_700Bold', fontWeight: '700' },
  mineSub: { fontSize: 13, color: '#64748b', marginTop: 3 },
  legendRow: { flexDirection: 'row', gap: 14, marginTop: 6, flexWrap: 'wrap' },
  legendItem: { fontSize: 12, color: '#94a3b8' },
  row: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingVertical: 10,
    borderBottomWidth: 1, borderBottomColor: '#f1f5f9', gap: 10,
  },
  name: { fontSize: 14, fontFamily: 'Nunito_700Bold', fontWeight: '700', color: '#0f172a', flex: 1 },
  meta: { fontSize: 13, color: '#64748b' },
  deleteBtn: {
    marginTop: 24, borderWidth: 1.5, borderColor: '#fecaca', backgroundColor: '#fef2f2',
    borderRadius: 12, paddingVertical: 12, alignItems: 'center',
  },
  deleteBtnText: { color: '#b91c1c', fontSize: 14, fontFamily: 'Nunito_700Bold', fontWeight: '700' },

  dayBackdrop: { flex: 1, backgroundColor: 'rgba(15,23,42,0.45)', alignItems: 'center', justifyContent: 'center' },
  dayCard: { width: '88%', backgroundColor: '#fff', borderRadius: 18, padding: 18 },
  dayTitle: { fontSize: 16, fontFamily: 'Nunito_800ExtraBold', fontWeight: '800', color: '#111', marginBottom: 12 },
  legToggleRow: { flexDirection: 'row', gap: 8, marginBottom: 12 },
  legToggle: {
    flex: 1, borderWidth: 1.5, borderColor: '#e2e8f0', borderRadius: 10,
    paddingVertical: 8, alignItems: 'center',
  },
  legToggleOn: { borderColor: '#3B6FF0', backgroundColor: '#eff6ff' },
  legToggleText: { fontSize: 13, color: '#64748b', fontFamily: 'Nunito_700Bold', fontWeight: '700' },
  legToggleTextOn: { color: '#1d4ed8' },
  dayActionBtn: {
    borderWidth: 1, borderColor: '#e2e8f0', borderRadius: 12, paddingVertical: 11,
    alignItems: 'center', backgroundColor: '#f8fafc',
  },
  dayActionText: { fontSize: 14, color: '#0f172a', fontFamily: 'Nunito_700Bold', fontWeight: '700' },
  daySep: { height: 1, backgroundColor: '#f1f5f9', marginVertical: 14 },
  dayHint: { fontSize: 13, color: '#64748b', marginBottom: 8 },
  dayChipBtn: {
    flex: 1, borderWidth: 1.5, borderColor: '#e2e8f0', borderRadius: 10,
    paddingVertical: 9, alignItems: 'center', backgroundColor: '#fff',
  },
  dayChipBtnOn: { borderColor: '#3B6FF0', backgroundColor: '#eff6ff' },
  dayChipText: { fontSize: 12, color: '#334155', fontFamily: 'Nunito_700Bold', fontWeight: '700' },
  dayChipTextOn: { color: '#1d4ed8' },
});
