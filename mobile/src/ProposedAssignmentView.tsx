/**
 * The read-only view of a group event's current driver assignment — who
 * drives, the pickup order, the route/ETA. Nobody chose their role here;
 * this is purely what the algorithm (group_matcher.assign_roles) decided
 * from everyone's own answers, so a seat is accepted automatically (see
 * GroupEventDetail's auto-accept effect) — the only action offered is
 * backing out of a seat that stops working.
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
          {m.response === 'declined' ? ' · backed out' : ''}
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
      {mine && mine.response !== 'declined' && (
        <Pressable onPress={() => onRespond('decline')} disabled={busy} style={styles.declineLink}>
          <Text style={styles.declineLinkText}>{busy ? '…' : "Can't do this ride"}</Text>
        </Pressable>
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

/** The current driver assignment for both legs — maintained automatically
 * by the server whenever anything changes (joins, edits, availability),
 * so there's no "run the algorithm" button. What YOU control is raising
 * your hand: "Volunteer to drive" per leg, which the solver honors
 * outright when your schedule works. */
export function ProposedAssignmentSection({
  outbound,
  returnLeg,
  meId,
  respondingId,
  onRespond,
  twoWay = false,
  volunteeringOut = false,
  volunteeringRet = false,
  volunteerBusy = false,
  onVolunteer = null,
}: {
  outbound: ProposedLeg | null;
  returnLeg: ProposedLeg | null;
  meId: string;
  respondingId: string | null;
  onRespond: (assignmentId: string, decision: 'accept' | 'decline') => void;
  twoWay?: boolean;
  volunteeringOut?: boolean;
  volunteeringRet?: boolean;
  volunteerBusy?: boolean;
  onVolunteer?: ((leg: 'outbound' | 'return', volunteering: boolean) => void) | null;
}) {
  const hasProposal = !!outbound || !!returnLeg;
  return (
    <View style={{ marginTop: 16 }}>
      <Text style={styles.sectionHeading}>Who's driving</Text>
      <Text style={styles.sectionSub}>
        The app assigns drivers automatically from everyone's schedule — the
        plan updates itself as people join or answers change.
      </Text>
      {onVolunteer && (
        <Text style={styles.sectionSub}>
          Volunteering below sets your default for every date. To change just
          one day, use the calendar further down instead.
        </Text>
      )}
      {onVolunteer && (
        <View style={{ flexDirection: 'row', gap: 8, marginTop: 10 }}>
          <Pressable
            onPress={() => onVolunteer('outbound', !volunteeringOut)}
            disabled={volunteerBusy}
            style={[styles.volunteerBtn, volunteeringOut && styles.volunteerBtnOn, volunteerBusy && { opacity: 0.6 }]}
          >
            <Text style={[styles.volunteerText, volunteeringOut && styles.volunteerTextOn]}>
              {volunteeringOut ? '🙋 Volunteering to drive there ✓' : '🙋 Volunteer to drive there'}
            </Text>
          </Pressable>
          {twoWay && (
            <Pressable
              onPress={() => onVolunteer('return', !volunteeringRet)}
              disabled={volunteerBusy}
              style={[styles.volunteerBtn, volunteeringRet && styles.volunteerBtnOn, volunteerBusy && { opacity: 0.6 }]}
            >
              <Text style={[styles.volunteerText, volunteeringRet && styles.volunteerTextOn]}>
                {volunteeringRet ? '🙋 Driving back ✓' : '🙋 Volunteer to drive back'}
              </Text>
            </Pressable>
          )}
        </View>
      )}
      {!hasProposal && (
        <Text style={styles.sectionSub}>No plan yet — it appears once someone who can drive joins.</Text>
      )}
      <ProposedLegView title="Getting there" leg={outbound} meId={meId} respondingId={respondingId} onRespond={onRespond} />
      <ProposedLegView title="Heading home" leg={returnLeg} meId={meId} respondingId={respondingId} onRespond={onRespond} />
    </View>
  );
}

const styles = StyleSheet.create({
  title: { fontSize: 13, color: '#94a3b8', fontFamily: 'Nunito_700Bold', fontWeight: '700', textTransform: 'uppercase', letterSpacing: 0.5, marginBottom: 6 },
  sectionHeading: { fontSize: 15, fontFamily: 'Nunito_800ExtraBold', fontWeight: '800', color: '#0f172a' },
  sectionSub: { fontSize: 13, color: '#64748b', marginTop: 4, lineHeight: 19 },
  volunteerBtn: {
    flex: 1, borderWidth: 1.5, borderColor: '#e2e8f0', borderRadius: 12,
    paddingVertical: 10, paddingHorizontal: 8, alignItems: 'center', backgroundColor: '#fff',
  },
  volunteerBtnOn: { borderColor: '#16a34a', backgroundColor: '#f0fdf4' },
  volunteerText: { fontSize: 13, color: '#334155', fontFamily: 'Nunito_700Bold', fontWeight: '700', textAlign: 'center' },
  volunteerTextOn: { color: '#15803d' },
  card: { backgroundColor: '#f8fafc', borderRadius: 10, padding: 12, marginTop: 8 },
  driverLine: { fontSize: 14, fontFamily: 'Nunito_700Bold', fontWeight: '700', color: '#0f172a' },
  riderLine: { fontSize: 13, color: '#334155', marginTop: 2 },
  eta: { fontSize: 13, color: '#16a34a', fontFamily: 'Nunito_700Bold', fontWeight: '700', marginTop: 6 },
  map: { marginTop: 6, borderRadius: 8, overflow: 'hidden' },
  declineLink: { marginTop: 10, alignSelf: 'flex-start' },
  declineLinkText: { fontSize: 13, color: '#b91c1c', fontFamily: 'Nunito_700Bold', fontWeight: '700' },
  unmatched: { fontSize: 13, color: '#b91c1c', marginTop: 8 },
});
