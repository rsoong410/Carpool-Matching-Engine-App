/**
 * The main screen's live itinerary card — ONE card per imminent event, showing
 * BOTH legs of the day in a single box: "Drop off" (outbound) on top, a thin
 * divider, then "Pick up" (return). Each leg gets its own role pill (you can
 * drive one leg and ride the other) and its own timeline. A leg that's already
 * happened stays visible but grayed out — the day's plan doesn't vanish
 * halfway through, it fades. Once the whole day is over the occurrence rolls
 * to the next day automatically (App's occurrence end + grace), or immediately
 * via the "Done for today" button App wires in.
 */

import { useEffect, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { getGroupEventAssignments, myLegRoute } from './api';
import { eventEmoji, eventPlaceName } from './GroupEventDetail';
import { myRiderIndexIn, truncateReturnAtViewer } from './ProposedAssignmentView';
import { Timeline } from './Timeline';
import { Carpool, GroupEvent, ProposedCar, ProposedLeg, ProposeResult } from './types';

const driverNameOf = (car: ProposedCar) =>
  car.members.find((m) => m.seat_role === 'driver')?.username ?? 'Someone';

export function UpNextEventCard({
  ge,
  occStart,
  occLabel,
  occIso,
  ownerId,
  username,
  onDoneToday,
}: {
  ge: GroupEvent;
  occStart: number;   // this occurrence's arrive-by moment (ms)
  occLabel: string;   // "today" / "tomorrow" / "Mon, Jul 20" — flips on its own as days pass
  occIso: string;     // the occurrence's ISO date, for date-scoped plan/route fetches
  ownerId: string;
  username: string | null;
  onDoneToday: () => void; // App confirms + marks the occurrence done
}) {
  const [legs, setLegs] = useState<ProposeResult | null>(null);
  const [outRoute, setOutRoute] = useState<Carpool | null>(null);
  const [retRoute, setRetRoute] = useState<Carpool | null>(null);
  // A minute-ish tick so "done" graying happens while the screen sits open,
  // not only on the next data refresh.
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNowMs(Date.now()), 30_000);
    return () => clearInterval(t);
  }, []);

  // The occurrence's plan (both legs). Depends on `ge` by identity so App's
  // normal refresh cycle re-fetches it — same stance as the map's own fetch.
  useEffect(() => {
    let alive = true;
    getGroupEventAssignments(ownerId, ge.id, occIso)
      .then((r) => { if (alive) setLegs(r); })
      .catch(() => { if (alive) setLegs(null); });
    return () => { alive = false; };
  }, [ownerId, ge, occIso]);

  const myCarOn = (leg: ProposedLeg | null) =>
    leg?.cars.find((c) => c.members.some((m) => m.owner === ownerId)) ?? null;
  const myOutCar = legs ? myCarOn(legs.outbound) : null;
  const myRetCar = legs ? myCarOn(legs.return_leg) : null;

  // Accurate per-leg "my view" routes from the backend (return trimmed at my
  // own drop-off); while they load, the client-side trim below fills in.
  useEffect(() => {
    if (!myOutCar) { setOutRoute(null); return; }
    let alive = true;
    myLegRoute(ge.id, ownerId, 'outbound', occIso)
      .then((cp) => { if (alive) setOutRoute(cp); })
      .catch(() => { if (alive) setOutRoute(null); });
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ge.id, ownerId, occIso, JSON.stringify(myOutCar)]);
  useEffect(() => {
    if (!myRetCar) { setRetRoute(null); return; }
    let alive = true;
    myLegRoute(ge.id, ownerId, 'return', occIso)
      .then((cp) => { if (alive) setRetRoute(cp); })
      .catch(() => { if (alive) setRetRoute(null); });
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ge.id, ownerId, occIso, JSON.stringify(myRetCar)]);

  const outCp = outRoute ?? myOutCar?.carpool ?? null;
  const retCp = retRoute
    ?? (myRetCar?.carpool ? truncateReturnAtViewer(myRetCar.carpool, myRiderIndexIn(myRetCar, ownerId)) : null);

  // Which legs am I actually on? The participant row says so outright.
  // (NOT the out_earliest_leave/ret_home_by times — those are optional
  // "no preference" fields, blank for most families.)
  const mine = ge.participants.find((p) => p.owner === ownerId && p.status === 'joined');
  const onOut = mine?.join_outbound ?? false;
  const onRet = ge.two_way && (mine?.join_return ?? false);

  // "Done" per leg: outbound once the arrive-by moment passes; return once my
  // last stop's (latest) time does. Timeline times are compared on the
  // occurrence's own date (`occIso`) so a recurring event's template date
  // can't skew the math.
  const atOcc = (iso: string) => new Date(`${occIso}T${iso.slice(11)}`).getTime();
  const outDone = nowMs >= occStart;
  const retLast = retCp && retCp.timeline.length > 0 ? retCp.timeline[retCp.timeline.length - 1] : null;
  const retDone = retLast ? nowMs >= atOcc(retLast.time_latest ?? retLast.time) : false;

  // Nothing to show until the plan loads, or if I'm somehow on neither leg.
  if (!legs || (!onOut && !onRet)) return null;

  const highlight = (label: string) =>
    /(^|\b)You\b/.test(label) || (!!username && label.includes(username));

  function LegSection({ label, car, cp, done }: {
    label: string; car: ProposedCar | null; cp: Carpool | null; done: boolean;
  }) {
    const driving = car?.driver_owner === ownerId;
    return (
      <View style={done ? styles.legDone : null}>
        <View style={styles.legHeader}>
          <Text style={styles.legLabel}>{label}</Text>
          {car ? (
            <View style={[styles.legPill, driving ? styles.legPillDrive : styles.legPillRide]}>
              <Text style={[styles.legPillText, driving ? styles.legPillTextDrive : styles.legPillTextRide]}>
                {driving ? "🚗 You're driving" : `👤 ${driverNameOf(car)} drives · you ride`}
              </Text>
            </View>
          ) : null}
          {done && <Text style={styles.legDoneTag}>Done ✓</Text>}
        </View>
        {car && cp ? (
          <Timeline timeline={cp.timeline} highlightStop={highlight} destEmoji={eventEmoji(ge)} />
        ) : (
          <Text style={styles.legNoCar}>Looking for a driver</Text>
        )}
      </View>
    );
  }

  return (
    <View style={styles.card}>
      {/* Clean title: place · which day. occLabel flips "tomorrow" → "today"
          on its own once the calendar day arrives. */}
      <Text style={styles.title} numberOfLines={1}>
        {eventPlaceName(ge)} · {occLabel}
      </Text>
      {onOut && <LegSection label="Drop off" car={myOutCar} cp={outCp} done={outDone} />}
      {onOut && onRet && <View style={styles.divider} />}
      {onRet && <LegSection label="Pick up" car={myRetCar} cp={retCp} done={retDone} />}
      {/* Today only, once the day is under way: skip the auto-rollover wait.
          App confirms before actually hiding the occurrence. */}
      {occLabel === 'today' && outDone && (
        <Pressable onPress={onDoneToday} style={styles.doneBtn} hitSlop={6}>
          <Text style={styles.doneBtnText}>Done for today ✓</Text>
        </Pressable>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    marginTop: 4, marginBottom: 8, backgroundColor: '#fff', borderRadius: 16, padding: 14,
    borderWidth: 1, borderColor: '#e2e8f0',
  },
  title: { fontSize: 15, fontWeight: '800', color: '#0f172a' },
  legHeader: { flexDirection: 'row', alignItems: 'center', gap: 8, marginTop: 10, marginBottom: 4 },
  legLabel: { fontSize: 14, fontWeight: '800', color: '#0f172a' },
  legPill: { paddingHorizontal: 8, paddingVertical: 3, borderRadius: 8 },
  legPillDrive: { backgroundColor: '#eaf2fe' },
  legPillRide: { backgroundColor: '#eff6ff' },
  legPillText: { fontSize: 12, fontWeight: '800' },
  legPillTextDrive: { color: '#2F6FD6' },
  legPillTextRide: { color: '#4A90E2' },
  // A finished leg stays readable but clearly "over" — dimmed, not removed.
  legDone: { opacity: 0.45 },
  legDoneTag: { marginLeft: 'auto', fontSize: 12, fontWeight: '700', color: '#94a3b8' },
  legNoCar: { fontSize: 13, color: '#94a3b8', marginTop: 2 },
  divider: { height: 1, backgroundColor: '#eef2f7', marginTop: 12, marginBottom: 2 },
  doneBtn: {
    alignSelf: 'flex-end', marginTop: 10, backgroundColor: '#eaf2fe',
    paddingHorizontal: 12, paddingVertical: 7, borderRadius: 10,
  },
  doneBtnText: { color: '#2F6FD6', fontSize: 13, fontWeight: '800' },
});
