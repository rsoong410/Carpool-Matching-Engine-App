/**
 * The "propose-then-confirm" review screen for a group event's solver
 * output — who drives, the pickup order, the route/ETA, and each person's
 * own accept/decline on their assigned seat. Nobody chose their role here;
 * this is purely what the algorithm (group_matcher.assign_roles) decided,
 * shown for confirmation, same shape as the app's existing request
 * accept/decline cards.
 */

import { useState } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from 'react-native';

import { CarpoolMap } from './CarpoolMap';
import { Timeline } from './Timeline';
import { Carpool, ProposedCar, ProposedLeg } from './types';

/** CarpoolMap plots each person at their `origin` and threads its straight-
 * line fallback through rider origins — correct for pickup legs. On a
 * DROPOFF leg (ride home) every rider's origin is the event itself, so pins
 * would stack there and homes would vanish. Swap each rider's origin and
 * destination for display only: the interesting point on a dropoff leg is
 * where they get out. Route geometry (when present) is server-computed and
 * already correct either way. */
export function displayCarpool(cp: Carpool): Carpool {
  if (cp.leg_mode !== 'dropoff') return cp;
  return {
    ...cp,
    riders: cp.riders.map((r) => ({ ...r, origin: r.destination, destination: r.origin })),
  };
}

function CarCard({
  car,
  meId,
  busy,
  onRespond,
}: {
  car: ProposedCar;
  meId: string;
  busy: boolean;
  onRespond: (decision: 'accept' | 'decline') => void;
}) {
  const mine = car.members.find((m) => m.owner === meId);
  const driverIsMe = car.driver_owner === meId;
  const driverMember = car.members.find((m) => m.seat_role === 'driver');
  const riderMembers = car.members.filter((m) => m.seat_role === 'rider').sort(
    (a, b) => (a.pickup_order ?? 0) - (b.pickup_order ?? 0),
  );
  return (
    <View style={styles.card}>
      <Text style={styles.driverLine}>
        🚗 {driverIsMe ? 'You' : driverMember?.username ?? 'Someone'} driving
        {riderMembers.length > 0 ? ` · ${riderMembers.length} rider${riderMembers.length === 1 ? '' : 's'}` : ' · alone'}
      </Text>
      {riderMembers.map((m) => (
        <Text key={m.owner} style={styles.riderLine}>
          {m.owner === meId ? 'You' : m.username ?? 'Someone'}
          {m.response === 'accepted' ? ' · ✓ accepted' : m.response === 'declined' ? ' · declined' : ' · pending'}
        </Text>
      ))}
      {car.carpool && (() => {
        const cp = displayCarpool(car.carpool);
        return (
          <>
            {cp.estimated_arrival && (
              <Text style={styles.eta}>
                ETA {cp.estimated_arrival.slice(11, 16)}
                {cp.total_detour_minutes != null ? ` · +${Math.round(cp.total_detour_minutes)} min detour` : ''}
              </Text>
            )}
            <View style={styles.map}>
              <CarpoolMap
                trips={[cp.driver, ...cp.riders]}
                carpools={[cp]}
                meId={meId}
                selectedId={null}
                onSelect={() => {}}
                height={160}
              />
            </View>
            <Timeline timeline={cp.timeline} />
          </>
        );
      })()}
      {mine && mine.response === 'pending' && (
        <View style={styles.respondRow}>
          <Pressable onPress={() => onRespond('decline')} disabled={busy} style={[styles.btn, styles.declineBtn]}>
            <Text style={styles.declineText}>Decline</Text>
          </Pressable>
          <Pressable onPress={() => onRespond('accept')} disabled={busy} style={[styles.btn, styles.acceptBtn]}>
            <Text style={styles.acceptText}>{busy ? '…' : 'Accept'}</Text>
          </Pressable>
        </View>
      )}
    </View>
  );
}

export function ProposedLegView({
  title,
  leg,
  meId,
  respondingId,
  onRespond,
}: {
  title: string;
  leg: ProposedLeg | null;
  meId: string;
  respondingId: string | null;
  onRespond: (assignmentId: string, decision: 'accept' | 'decline') => void;
}) {
  if (!leg) return null;
  return (
    <View style={{ marginTop: 16 }}>
      <Text style={styles.title}>{title}</Text>
      {leg.cars.map((car) => (
        <CarCard
          key={car.id}
          car={car}
          meId={meId}
          busy={respondingId === car.id}
          onRespond={(decision) => onRespond(car.id, decision)}
        />
      ))}
      {leg.unmatched_owners.length > 0 && (
        <Text style={styles.unmatched}>
          {leg.unmatched_owners.length} joined but nobody could be carried this way.
        </Text>
      )}
    </View>
  );
}

/** The full propose+review flow for a group event: a "Propose" button (or,
 * once a proposal exists, "Re-propose") plus both legs' review cards. */
export function ProposedAssignmentSection({
  outbound,
  returnLeg,
  meId,
  proposing,
  respondingId,
  onPropose,
  onRespond,
}: {
  outbound: ProposedLeg | null;
  returnLeg: ProposedLeg | null;
  meId: string;
  proposing: boolean;
  respondingId: string | null;
  onPropose: () => void;
  onRespond: (assignmentId: string, decision: 'accept' | 'decline') => void;
}) {
  const hasProposal = !!outbound || !!returnLeg;
  return (
    <View style={{ marginTop: 16 }}>
      <Pressable onPress={onPropose} disabled={proposing} style={[styles.proposeBtn, proposing && { opacity: 0.6 }]}>
        {proposing ? <ActivityIndicator color="#fff" /> : (
          <Text style={styles.proposeBtnText}>{hasProposal ? 'Re-run assignment' : 'Propose who drives'}</Text>
        )}
      </Pressable>
      <ProposedLegView title="Outbound" leg={outbound} meId={meId} respondingId={respondingId} onRespond={onRespond} />
      <ProposedLegView title="Return" leg={returnLeg} meId={meId} respondingId={respondingId} onRespond={onRespond} />
    </View>
  );
}

const styles = StyleSheet.create({
  title: { fontSize: 13, color: '#94a3b8', fontFamily: 'Nunito_700Bold', fontWeight: '700', textTransform: 'uppercase', letterSpacing: 0.5, marginBottom: 6 },
  proposeBtn: { backgroundColor: '#3B6FF0', borderRadius: 12, paddingVertical: 12, alignItems: 'center' },
  proposeBtnText: { color: '#fff', fontSize: 14, fontFamily: 'Nunito_700Bold', fontWeight: '700' },
  card: { backgroundColor: '#f8fafc', borderRadius: 10, padding: 12, marginTop: 8 },
  driverLine: { fontSize: 14, fontFamily: 'Nunito_700Bold', fontWeight: '700', color: '#0f172a' },
  riderLine: { fontSize: 13, color: '#334155', marginTop: 2 },
  eta: { fontSize: 13, color: '#16a34a', fontFamily: 'Nunito_700Bold', fontWeight: '700', marginTop: 6 },
  map: { marginTop: 6, borderRadius: 8, overflow: 'hidden' },
  respondRow: { flexDirection: 'row', gap: 10, marginTop: 10 },
  btn: { flex: 1, paddingVertical: 8, borderRadius: 8, alignItems: 'center' },
  acceptBtn: { backgroundColor: '#16a34a' },
  acceptText: { color: '#fff', fontFamily: 'Nunito_700Bold', fontWeight: '700' },
  declineBtn: { backgroundColor: '#fff', borderWidth: 1, borderColor: '#cbd5e1' },
  declineText: { color: '#334155', fontFamily: 'Nunito_700Bold', fontWeight: '700' },
  unmatched: { fontSize: 13, color: '#b91c1c', marginTop: 8 },
});
