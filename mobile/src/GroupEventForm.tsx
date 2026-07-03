/**
 * Group event creation + join-by-code.
 *
 * Unlike the standalone AddTripForm, nobody picks "I am a driver/rider"
 * here — each person (including the creator) just submits their OWN
 * origin, preferred windows, and whether they COULD drive. An algorithm
 * (phase 4) later proposes who actually drives; this screen only collects
 * the raw participant data.
 *
 * Times/dates are plain text fields here (e.g. "7:30 AM", "7/10/2026") —
 * simpler than AddTripForm's scroll-picker/calendar widgets, which are
 * private to that file. Good enough to prove the join/leave/opt-in data
 * model end-to-end; a shared time-picker component is a reasonable follow-up
 * polish item, not required for this phase.
 */

import { useEffect, useState } from 'react';
import { ActivityIndicator, Modal, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';

import { createGroupEvent, CreateGroupEventInput, geocode, GeocodeResult, redeemGroupEvent } from './api';
import { DAY_NAMES } from './theme';
import { GroupEvent, Location, ParticipantIn } from './types';

/** Debounced address suggestions — re-query ~400ms after typing stops. Same
 * idea as AddTripForm's private useSuggestions, kept local here rather than
 * exported/shared to avoid coupling the two forms' modules together. */
function useSuggestions(query: string): GeocodeResult[] {
  const [results, setResults] = useState<GeocodeResult[]>([]);
  useEffect(() => {
    const q = query.trim();
    if (q.length < 3) { setResults([]); return; }
    const handle = setTimeout(() => {
      geocode(q).then(setResults).catch(() => setResults([]));
    }, 400);
    return () => clearTimeout(handle);
  }, [query]);
  return results;
}

function AddressField({
  label, query, onQuery, picked, onPick,
}: {
  label: string;
  query: string;
  onQuery: (s: string) => void;
  picked: Location | null;
  onPick: (loc: Location) => void;
}) {
  const suggestions = useSuggestions(picked ? '' : query);
  return (
    <View style={{ marginTop: 10 }}>
      <Text style={styles.label}>{label}</Text>
      {picked ? (
        <Pressable style={styles.pickedBox} onPress={() => onPick({ ...picked, label: '' })}>
          <Text style={styles.pickedText} numberOfLines={1}>📍 {picked.label || 'Pinned location'}</Text>
          <Text style={styles.pickedChange}>Change</Text>
        </Pressable>
      ) : (
        <>
          <TextInput style={styles.input} placeholder="Search address…" value={query} onChangeText={onQuery} />
          {suggestions.map((s, i) => (
            <Pressable
              key={i}
              style={styles.suggestion}
              onPress={() => { onPick({ lat: s.lat, lng: s.lng, label: s.label }); onQuery(''); }}
            >
              <Text numberOfLines={1}>{s.label}</Text>
            </Pressable>
          ))}
        </>
      )}
    </View>
  );
}

function TimeField({ label, value, onChange }: { label: string; value: string; onChange: (s: string) => void }) {
  return (
    <View style={{ flex: 1 }}>
      <Text style={styles.label}>{label}</Text>
      <TextInput style={styles.input} placeholder="e.g. 7:30 AM" value={value} onChangeText={onChange} />
    </View>
  );
}

/** Parse "7:30 AM" / "07:30" style text + a date string into an ISO datetime,
 * or null if unparseable — lenient, since this is a v1 text field, not a
 * picker that can only ever produce valid values. */
export function toIso(dateStr: string, timeStr: string): string | null {
  const d = dateStr.trim();
  const t = timeStr.trim();
  const dm = d.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  const tm = t.match(/^(\d{1,2}):(\d{2})\s*([AaPp][Mm])?$/);
  if (!dm || !tm) return null;
  const [, mo, day, yr] = dm;
  let [, h, min, ap] = tm;
  let hour = parseInt(h, 10);
  if (ap) {
    const isPm = ap.toLowerCase() === 'pm';
    hour = (hour % 12) + (isPm ? 12 : 0);
  }
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${yr}-${pad(parseInt(mo, 10))}-${pad(parseInt(day, 10))}T${pad(hour)}:${min}:00`;
}

export function todayPlus1(): string {
  const d = new Date();
  d.setDate(d.getDate() + 1);
  return `${d.getMonth() + 1}/${d.getDate()}/${d.getFullYear()}`;
}

/** Shared "what I bring to this event" section — used both when creating a
 * new group event (the creator is just another participant) and when
 * joining an existing one by code. */
export function ParticipantFields({
  homeQuery, onHomeQuery, home, onHome,
  outEarliest, setOutEarliest, outLatest, setOutLatest,
  retEarliest, setRetEarliest, retLatest, setRetLatest,
  canDrive, setCanDrive, seats, setSeats,
  joinOutbound, setJoinOutbound, joinReturn, setJoinReturn,
  showReturn,
}: {
  homeQuery: string; onHomeQuery: (s: string) => void; home: Location | null; onHome: (l: Location | null) => void;
  outEarliest: string; setOutEarliest: (s: string) => void; outLatest: string; setOutLatest: (s: string) => void;
  retEarliest: string; setRetEarliest: (s: string) => void; retLatest: string; setRetLatest: (s: string) => void;
  canDrive: boolean; setCanDrive: (b: boolean) => void; seats: string; setSeats: (s: string) => void;
  joinOutbound: boolean; setJoinOutbound: (b: boolean) => void; joinReturn: boolean; setJoinReturn: (b: boolean) => void;
  showReturn: boolean;
}) {
  return (
    <>
      <AddressField label="🏠 Your home" query={homeQuery} onQuery={onHomeQuery} picked={home} onPick={onHome} />
      <View style={{ flexDirection: 'row', gap: 16, marginTop: 12 }}>
        <Pressable style={styles.checkRow} onPress={() => setJoinOutbound(!joinOutbound)}>
          <Text style={styles.checkbox}>{joinOutbound ? '☑' : '☐'}</Text>
          <Text style={styles.checkLabel}>Ride there</Text>
        </Pressable>
        {showReturn && (
          <Pressable style={styles.checkRow} onPress={() => setJoinReturn(!joinReturn)}>
            <Text style={styles.checkbox}>{joinReturn ? '☑' : '☐'}</Text>
            <Text style={styles.checkLabel}>Ride back</Text>
          </Pressable>
        )}
      </View>
      {joinOutbound && (
        <View style={{ flexDirection: 'row', gap: 10, marginTop: 8 }}>
          <TimeField label="Leave home from" value={outEarliest} onChange={setOutEarliest} />
          <TimeField label="to" value={outLatest} onChange={setOutLatest} />
        </View>
      )}
      {showReturn && joinReturn && (
        <View style={{ flexDirection: 'row', gap: 10, marginTop: 8 }}>
          <TimeField label="Be home by (from)" value={retEarliest} onChange={setRetEarliest} />
          <TimeField label="to" value={retLatest} onChange={setRetLatest} />
        </View>
      )}
      <Pressable style={[styles.checkRow, { marginTop: 14 }]} onPress={() => setCanDrive(!canDrive)}>
        <Text style={styles.checkbox}>{canDrive ? '☑' : '☐'}</Text>
        <Text style={styles.checkLabel}>I could drive</Text>
      </Pressable>
      {canDrive && (
        <View style={{ marginTop: 8 }}>
          <Text style={styles.label}>Seats available for others</Text>
          <TextInput style={styles.input} keyboardType="number-pad" value={seats} onChangeText={setSeats} />
        </View>
      )}
    </>
  );
}

export function GroupEventForm({
  owner,
  mode,
  groupId = null,
  onDone,
  onClose,
}: {
  owner: string;
  mode: 'create' | 'join';
  groupId?: string | null;
  onDone: (ge: GroupEvent) => void;
  onClose: () => void;
}) {
  const [code, setCode] = useState('');
  const [title, setTitle] = useState('');
  const [destQuery, setDestQuery] = useState('');
  const [dest, setDest] = useState<Location | null>(null);
  const [days, setDays] = useState<number[]>([]);
  const [twoWay, setTwoWay] = useState(false);
  const [dateStr, setDateStr] = useState(todayPlus1());
  const [arrEarliest, setArrEarliest] = useState('');
  const [arrLatest, setArrLatest] = useState('');
  const [retPickupEarliest, setRetPickupEarliest] = useState('');
  const [retPickupLatest, setRetPickupLatest] = useState('');

  const [homeQuery, setHomeQuery] = useState('');
  const [home, setHome] = useState<Location | null>(null);
  const [outEarliest, setOutEarliest] = useState('');
  const [outLatest, setOutLatest] = useState('');
  const [retEarliest, setRetEarliest] = useState('');
  const [retLatest, setRetLatest] = useState('');
  const [canDrive, setCanDrive] = useState(false);
  const [seats, setSeats] = useState('1');
  const [joinOutbound, setJoinOutbound] = useState(true);
  const [joinReturn, setJoinReturn] = useState(false);

  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  function toggleDay(d: number) {
    setDays((cur) => (cur.includes(d) ? cur.filter((x) => x !== d) : [...cur, d]));
  }

  function buildParticipant(): ParticipantIn | null {
    if (!home) { setError('Set your home address'); return null; }
    const p: ParticipantIn = {
      origin: home, can_drive: canDrive, seats: canDrive ? Math.max(1, parseInt(seats, 10) || 1) : 1,
      join_outbound: joinOutbound, join_return: mode === 'create' ? (twoWay && joinReturn) : joinReturn,
    };
    if (p.join_outbound) {
      const oe = toIso(dateStr, outEarliest);
      const ol = toIso(dateStr, outLatest);
      if (!oe || !ol) { setError('Enter a valid "leave home" time range'); return null; }
      p.out_pickup_earliest = oe;
      p.out_pickup_latest = ol;
    }
    if (p.join_return) {
      const re = toIso(dateStr, retEarliest);
      const rl = toIso(dateStr, retLatest);
      if (!re || !rl) { setError('Enter a valid "be home by" time range'); return null; }
      p.ret_arrival_earliest = re;
      p.ret_arrival_latest = rl;
    }
    return p;
  }

  async function submitCreate() {
    setError(null);
    if (!dest) { setError('Search and choose a destination'); return; }
    const arrE = toIso(dateStr, arrEarliest);
    const arrL = toIso(dateStr, arrLatest);
    if (!arrE || !arrL) { setError('Enter a valid arrival time range'); return; }
    const participant = buildParticipant();
    if (!participant) return;
    const body: CreateGroupEventInput = {
      owner, group_id: groupId, title: title.trim() || null, destination: dest, days,
      two_way: twoWay, out_arrival_earliest: arrE, out_arrival_latest: arrL, participant,
    };
    if (twoWay) {
      const rpE = toIso(dateStr, retPickupEarliest);
      const rpL = toIso(dateStr, retPickupLatest);
      if (!rpE || !rpL) { setError('Enter a valid return departure time range'); return; }
      body.ret_pickup_earliest = rpE;
      body.ret_pickup_latest = rpL;
    }
    setSubmitting(true);
    try {
      onDone(await createGroupEvent(body));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSubmitting(false);
    }
  }

  async function submitJoin() {
    setError(null);
    if (!code.trim()) { setError('Enter the invite code'); return; }
    const participant = buildParticipant();
    if (!participant) return;
    setSubmitting(true);
    try {
      onDone(await redeemGroupEvent(owner, code.trim(), participant));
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
          <Text style={styles.title}>{mode === 'create' ? 'New group event' : 'Join with a code'}</Text>
          <Pressable onPress={onClose} hitSlop={10}><Text style={styles.close}>Cancel</Text></Pressable>
        </View>
        <ScrollView contentContainerStyle={{ paddingBottom: 32 }}>
          {mode === 'join' && (
            <View style={{ marginTop: 4 }}>
              <Text style={styles.label}>Invite code</Text>
              <TextInput
                style={[styles.input, { textTransform: 'uppercase' }]}
                placeholder="e.g. AB23CD" value={code} onChangeText={setCode}
                autoCapitalize="characters" autoCorrect={false} maxLength={6}
              />
            </View>
          )}
          {mode === 'create' && (
            <>
              <Text style={styles.label}>Title (optional)</Text>
              <TextInput style={styles.input} placeholder="e.g. Soccer practice carpool" value={title} onChangeText={setTitle} />
              <AddressField label="🏁 Destination" query={destQuery} onQuery={setDestQuery} picked={dest} onPick={setDest} />
              <Text style={[styles.label, { marginTop: 12 }]}>Date</Text>
              <TextInput style={styles.input} placeholder="M/D/YYYY" value={dateStr} onChangeText={setDateStr} />
              <Text style={[styles.label, { marginTop: 4 }]}>Repeats (optional)</Text>
              <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6, marginTop: 4 }}>
                {DAY_NAMES.map((n, i) => (
                  <Pressable key={i} onPress={() => toggleDay(i)} style={[styles.dayChip, days.includes(i) && styles.dayChipOn]}>
                    <Text style={[styles.dayChipText, days.includes(i) && styles.dayChipTextOn]}>{n}</Text>
                  </Pressable>
                ))}
              </View>
              <View style={{ flexDirection: 'row', gap: 10, marginTop: 12 }}>
                <TimeField label="Arrive by (from)" value={arrEarliest} onChange={setArrEarliest} />
                <TimeField label="to" value={arrLatest} onChange={setArrLatest} />
              </View>
              <Pressable style={[styles.checkRow, { marginTop: 14 }]} onPress={() => setTwoWay(!twoWay)}>
                <Text style={styles.checkbox}>{twoWay ? '☑' : '☐'}</Text>
                <Text style={styles.checkLabel}>Two-way (also need a ride back)</Text>
              </Pressable>
              {twoWay && (
                <View style={{ flexDirection: 'row', gap: 10, marginTop: 8 }}>
                  <TimeField label="Leave there from" value={retPickupEarliest} onChange={setRetPickupEarliest} />
                  <TimeField label="to" value={retPickupLatest} onChange={setRetPickupLatest} />
                </View>
              )}
              <Text style={[styles.sectionLabel]}>Your own participation</Text>
            </>
          )}
          <ParticipantFields
            homeQuery={homeQuery} onHomeQuery={setHomeQuery} home={home} onHome={setHome}
            outEarliest={outEarliest} setOutEarliest={setOutEarliest} outLatest={outLatest} setOutLatest={setOutLatest}
            retEarliest={retEarliest} setRetEarliest={setRetEarliest} retLatest={retLatest} setRetLatest={setRetLatest}
            canDrive={canDrive} setCanDrive={setCanDrive} seats={seats} setSeats={setSeats}
            joinOutbound={joinOutbound} setJoinOutbound={setJoinOutbound}
            joinReturn={joinReturn} setJoinReturn={setJoinReturn}
            showReturn={mode === 'create' ? twoWay : true}
          />
          {error && <Text style={styles.error}>{error}</Text>}
          <Pressable
            onPress={mode === 'create' ? submitCreate : submitJoin}
            disabled={submitting}
            style={[styles.submitBtn, submitting && { opacity: 0.6 }]}
          >
            {submitting ? <ActivityIndicator color="#fff" /> : (
              <Text style={styles.submitBtnText}>{mode === 'create' ? 'Create event' : 'Join event'}</Text>
            )}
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
  label: { fontSize: 13, color: '#64748b', fontFamily: 'Nunito_600SemiBold', fontWeight: '600', marginBottom: 4 },
  sectionLabel: {
    fontSize: 12, color: '#94a3b8', fontFamily: 'Nunito_700Bold', fontWeight: '700',
    textTransform: 'uppercase', letterSpacing: 0.5, marginTop: 20, marginBottom: 4,
  },
  input: {
    borderWidth: 1, borderColor: '#e2e8f0', borderRadius: 10,
    paddingHorizontal: 12, paddingVertical: 10, fontSize: 15,
  },
  suggestion: { paddingVertical: 8, borderBottomWidth: 1, borderBottomColor: '#f1f5f9' },
  pickedBox: {
    flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center',
    borderWidth: 1, borderColor: '#bbf7d0', backgroundColor: '#f0fdf4', borderRadius: 10, padding: 10,
  },
  pickedText: { flex: 1, fontSize: 14, color: '#166534' },
  pickedChange: { fontSize: 13, color: '#3B6FF0', fontFamily: 'Nunito_700Bold', fontWeight: '700' },
  checkRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  checkbox: { fontSize: 18, color: '#0f172a' },
  checkLabel: { fontSize: 14, color: '#0f172a' },
  dayChip: { paddingHorizontal: 10, paddingVertical: 6, borderRadius: 8, borderWidth: 1, borderColor: '#e2e8f0' },
  dayChipOn: { backgroundColor: '#0f172a', borderColor: '#0f172a' },
  dayChipText: { fontSize: 13, color: '#0f172a' },
  dayChipTextOn: { color: '#fff' },
  error: { color: '#dc2626', fontSize: 13, marginTop: 12 },
  submitBtn: { backgroundColor: '#3B6FF0', borderRadius: 12, paddingVertical: 14, alignItems: 'center', marginTop: 20 },
  submitBtnText: { color: '#fff', fontSize: 16, fontFamily: 'Nunito_700Bold', fontWeight: '700' },
});
