/**
 * The "what I bring to this event" fields — split out of GroupEventForm.tsx
 * (which had grown past 1000 lines) since these pieces (address search,
 * toggle rows, the per-family participation form) are reused as-is by
 * EditParticipationModal.tsx too. No behavior change from the move.
 */

import { useEffect, useState } from 'react';
import { Pressable, StyleSheet, Switch, Text, TextInput, View } from 'react-native';

import { geocode, GeocodeResult } from './api';
import { UI } from './theme';
import { TimeField, TimeInput } from './TimeField';
import { Location } from './types';

/** A single tap-to-flip control — used everywhere this form used to show a
 * ☐/☑ text checkbox. Reads as an on/off setting rather than a form you're
 * "filling out," and matches the rest of the app's Life360-style switches. */
export function ToggleRow({
  label, sub, value, onChange,
}: {
  label: string;
  sub?: string;
  value: boolean;
  onChange: (b: boolean) => void;
}) {
  return (
    <Pressable style={styles.toggleRow} onPress={() => onChange(!value)}>
      <View style={{ flex: 1, marginRight: 10 }}>
        <Text style={styles.toggleLabel}>{label}</Text>
        {sub && <Text style={styles.toggleSub}>{sub}</Text>}
      </View>
      <Switch
        value={value}
        onValueChange={onChange}
        trackColor={{ false: '#e2e8f0', true: UI.accent }}
        thumbColor="#fff"
      />
    </Pressable>
  );
}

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

export function AddressField({
  label, query, onQuery, picked, onPick, recents = [], invalid = false,
}: {
  label: string;
  query: string;
  onQuery: (s: string) => void;
  picked: Location | null;
  onPick: (loc: Location | null) => void;
  // Previously used places, shown above the live geocode results (and on
  // their own before the user has typed anything) — one tap re-picks them.
  recents?: Location[];
  invalid?: boolean;
}) {
  const suggestions = useSuggestions(picked ? '' : query);
  const q = query.trim().toLowerCase();
  const matchingRecents = picked ? [] : recents.filter(
    (r) => !q || (r.label ?? '').toLowerCase().includes(q),
  );
  return (
    <View style={{ marginTop: 10 }}>
      <Text style={styles.label}>{label}</Text>
      {picked ? (
        <Pressable
          style={styles.pickedBox}
          onPress={() => { onQuery(picked.label ?? ''); onPick(null); }}
        >
          <Text style={styles.pickedText} numberOfLines={1}>📍 {picked.label || 'Pinned location'}</Text>
          <Text style={styles.pickedChange}>Change</Text>
        </Pressable>
      ) : (
        <>
          <TextInput
            style={[styles.input, invalid && styles.inputInvalid]}
            placeholder="Search address…" value={query} onChangeText={onQuery}
          />
          {matchingRecents.map((r, i) => (
            <Pressable
              key={`recent-${i}`}
              style={styles.suggestion}
              onPress={() => { onPick(r); onQuery(''); }}
            >
              <Text numberOfLines={1}>🕘 {r.label}</Text>
            </Pressable>
          ))}
          {suggestions.map((s, i) => (
            <Pressable
              key={i}
              style={styles.suggestion}
              onPress={() => { onPick({ lat: s.lat, lng: s.lng, label: s.label }); onQuery(''); }}
            >
              <Text numberOfLines={1}>📍 {s.label}</Text>
            </Pressable>
          ))}
        </>
      )}
    </View>
  );
}

/** A small "No preference" link next to a time field's label — tapping it
 * blanks the field and marks it as intentionally unconstrained (the solver
 * then treats that side as wide open) instead of a validation error asking
 * the family to type SOME time. Tapping again while active re-opens the
 * field so a time can be typed. */
function NoPreferenceToggle({ active, onToggle }: { active: boolean; onToggle: () => void }) {
  return (
    <Pressable onPress={onToggle} hitSlop={6} style={{ marginLeft: 8 }}>
      <Text style={styles.noPrefLink}>{active ? 'Set a time' : 'No preference'}</Text>
    </Pressable>
  );
}

/** Shared "what I bring to this event" section — used when creating a new
 * event (the creator is just another participant), joining by code, or
 * accepting a friend's invite. What actually matters to most families is
 * whether they can drive and where they get dropped off; the per-family
 * time fields exist for the solver but default to a sensible offset from
 * the event's own times and only need a second look if that default is
 * wrong (`earliestLeaveTouched`/`homeByTouched` in the parent). */
export function ParticipantFields({
  earliestLeave, setEarliestLeave,
  earliestNoPref, setEarliestNoPref,
  homeBy, setHomeBy,
  homeByNoPref, setHomeByNoPref,
  canDriveOut, setCanDriveOut, canDriveRet, setCanDriveRet,
  seats, setSeats,
  partySize, setPartySize,
  joinOutbound, setJoinOutbound, joinReturn, setJoinReturn,
  retSame, setRetSame, retDestQuery, onRetDestQuery, retDest, onRetDest,
  retLeaveAt, setRetLeaveAt,
  retLeaveDefault, setRetLeaveDefault,
  defaultRetLabel = null,
  showReturn,
  invalidField = null,
}: {
  earliestLeave: TimeInput; setEarliestLeave: (t: TimeInput) => void;
  earliestNoPref: boolean; setEarliestNoPref: (b: boolean) => void;
  homeBy: TimeInput; setHomeBy: (t: TimeInput) => void;
  homeByNoPref: boolean; setHomeByNoPref: (b: boolean) => void;
  canDriveOut: boolean; setCanDriveOut: (b: boolean) => void;
  canDriveRet: boolean; setCanDriveRet: (b: boolean) => void;
  seats: string; setSeats: (s: string) => void;
  partySize: string; setPartySize: (s: string) => void;
  joinOutbound: boolean; setJoinOutbound: (b: boolean) => void; joinReturn: boolean; setJoinReturn: (b: boolean) => void;
  retSame: boolean; setRetSame: (b: boolean) => void;
  retDestQuery: string; onRetDestQuery: (s: string) => void;
  retDest: Location | null; onRetDest: (l: Location | null) => void;
  // MY family's return pickup time ("my kid gets out at 6:00") — return
  // times vary per family now. `retLeaveDefault` = ride whenever the event
  // itself lets out; setting a custom time may put this family in a
  // different (later/earlier) car than the default-time families.
  retLeaveAt: TimeInput; setRetLeaveAt: (t: TimeInput) => void;
  retLeaveDefault: boolean; setRetLeaveDefault: (b: boolean) => void;
  // "5:00 PM" — the event's default lets-out time, for the hint text.
  defaultRetLabel?: string | null;
  showReturn: boolean;
  invalidField?: string | null;  // 'home' | 'earliestLeave' | 'homeBy' | 'retDest' | 'retLeaveAt'
}) {
  const seatsField = (
    <View style={{ marginTop: 10 }}>
      <Text style={styles.label}>Seats available for others</Text>
      <Text style={styles.fieldHint}>Not counting your own family</Text>
      <TextInput style={styles.input} keyboardType="number-pad" value={seats} onChangeText={setSeats} />
    </View>
  );
  return (
    <>
      {/* How many of YOU need the ride. Separate from the seats you'd offer if
          you drive — the app picks your role, so these are different numbers. */}
      <View style={{ marginBottom: 4 }}>
        <Text style={styles.label}>How many riders in your family?</Text>
        <Text style={styles.fieldHint}>The people who need this ride</Text>
        <TextInput
          style={styles.input}
          keyboardType="number-pad"
          value={partySize}
          onChangeText={setPartySize}
          maxLength={2}
        />
      </View>
      <View style={[{ marginTop: 4 }, joinOutbound ? styles.legCard : null]}>
        <ToggleRow label="Riding there" value={joinOutbound} onChange={setJoinOutbound} />
        {joinOutbound && (
          <>
            <ToggleRow
              label="I can drive there"
              sub="Volunteers everyone else on this leg"
              value={canDriveOut}
              onChange={setCanDriveOut}
            />
            {canDriveOut && seatsField}
            <View style={{ marginTop: 10 }}>
              <View style={{ flexDirection: 'row', alignItems: 'center' }}>
                <Text style={[styles.label, { marginBottom: 0, flex: 1 }]}>Earliest I can leave home</Text>
                <NoPreferenceToggle active={earliestNoPref} onToggle={() => setEarliestNoPref(!earliestNoPref)} />
              </View>
              {earliestNoPref ? (
                <Text style={styles.noPrefValue}>No preference</Text>
              ) : (
                <>
                  <TimeField
                    label=""
                    value={earliestLeave}
                    onChange={setEarliestLeave}
                    invalid={invalidField === 'earliestLeave'}
                  />
                  <Text style={styles.timeHint}>We filled this in — only change it if it's wrong.</Text>
                </>
              )}
            </View>
          </>
        )}
      </View>
      {showReturn && (
        <View style={[{ marginTop: 10 }, joinReturn ? styles.legCard : undefined]}>
          <ToggleRow label="Riding back" value={joinReturn} onChange={setJoinReturn} />
          {joinReturn && (
            <>
              <ToggleRow
                label="I can drive back"
                sub="Volunteers everyone else on this leg"
                value={canDriveRet}
                onChange={setCanDriveRet}
              />
              {canDriveRet && seatsField}
              <View style={{ marginTop: 10 }}>
                <View style={{ flexDirection: 'row', alignItems: 'center' }}>
                  <Text style={[styles.label, { marginBottom: 0, flex: 1 }]}>When we get picked up</Text>
                  <Pressable
                    onPress={() => setRetLeaveDefault(!retLeaveDefault)}
                    hitSlop={6}
                    style={{ marginLeft: 8 }}
                  >
                    <Text style={styles.noPrefLink}>
                      {retLeaveDefault ? 'Set our own time' : 'Use the event time'}
                    </Text>
                  </Pressable>
                </View>
                {retLeaveDefault ? (
                  <Text style={styles.noPrefValue}>
                    When the event lets out{defaultRetLabel ? ` (${defaultRetLabel})` : ''}
                  </Text>
                ) : (
                  <>
                    <TimeField
                      label=""
                      value={retLeaveAt}
                      onChange={setRetLeaveAt}
                      invalid={invalidField === 'retLeaveAt'}
                    />
                    <Text style={styles.timeHint}>
                      If your kid finishes at a different time, we'll plan a car around it.
                    </Text>
                  </>
                )}
              </View>
              <ToggleRow
                label="Drop me off where I left from"
                value={retSame}
                onChange={setRetSame}
              />
              {!retSame && (
                <AddressField
                  label="Drop-off address on the way home"
                  query={retDestQuery}
                  onQuery={onRetDestQuery}
                  picked={retDest}
                  onPick={onRetDest}
                />
              )}
              <View style={{ marginTop: 10 }}>
                <View style={{ flexDirection: 'row', alignItems: 'center' }}>
                  <Text style={[styles.label, { marginBottom: 0, flex: 1 }]}>I need to be home by</Text>
                  <NoPreferenceToggle active={homeByNoPref} onToggle={() => setHomeByNoPref(!homeByNoPref)} />
                </View>
                {homeByNoPref ? (
                  <Text style={styles.noPrefValue}>No preference</Text>
                ) : (
                  <>
                    <TimeField
                      label=""
                      value={homeBy}
                      onChange={setHomeBy}
                      invalid={invalidField === 'homeBy'}
                    />
                    <Text style={styles.timeHint}>We filled this in — only change it if it's wrong.</Text>
                  </>
                )}
              </View>
            </>
          )}
        </View>
      )}
    </>
  );
}

const styles = StyleSheet.create({
  label: { fontSize: 13, color: '#64748b', fontWeight: '600', marginBottom: 4 },
  fieldHint: { fontSize: 11.5, color: '#94a3b8', marginTop: -2, marginBottom: 4 },
  input: {
    borderWidth: 1, borderColor: '#e2e8f0', borderRadius: 10,
    paddingHorizontal: 12, paddingVertical: 10, fontSize: 15,
  },
  inputInvalid: { borderColor: '#dc2626', borderWidth: 1.5 },
  suggestion: { paddingVertical: 8, borderBottomWidth: 1, borderBottomColor: '#f1f5f9' },
  pickedBox: {
    flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center',
    borderWidth: 1, borderColor: '#bcd6fb', backgroundColor: '#eff6ff', borderRadius: 10, padding: 10,
  },
  pickedText: { flex: 1, fontSize: 14, color: '#1e3a8a' },
  pickedChange: { fontSize: 13, color: '#4A90E2', fontWeight: '700' },
  toggleRow: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between',
    paddingVertical: 8,
  },
  toggleLabel: { fontSize: 15, fontWeight: '700', color: '#0f172a' },
  toggleSub: { fontSize: 12, color: '#94a3b8', marginTop: 2 },
  timeHint: { fontSize: 12, color: '#94a3b8', marginTop: 4 },
  noPrefLink: { fontSize: 12, color: '#4A90E2', fontWeight: '700' },
  noPrefValue: { fontSize: 14, color: '#94a3b8', fontStyle: 'italic', marginTop: 2 },
  legCard: {
    backgroundColor: '#f8fafc', borderRadius: 12, padding: 12,
    borderWidth: 1, borderColor: '#e2e8f0',
  },
});
