/**
 * The read-only view of a group event's current driver assignment — who
 * drives, the pickup order, the route/ETA. Nobody chose their role here;
 * this is purely what the algorithm (group_matcher.assign_roles) decided
 * from everyone's own answers, so a seat is accepted automatically (see
 * GroupEventDetail's auto-accept effect) — the only action offered is
 * backing out of a seat that stops working.
 */

import { ReactNode, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { CarpoolMap } from './CarpoolMap';
import { OtherRidesSheet } from './OtherRidesSheet';
import { Timeline } from './Timeline';
import { SUBHEAD_SM, hhmm } from './theme';
import { Carpool, ProposedCar, ProposedLeg, Trip } from './types';

/** From ONE rider's point of view, a return (dropoff) leg's route/itinerary
 * should stop at THEIR own drop-off — "school → my house" — not carry on to
 * everyone else's homes. `myRiderIndex` is the viewer's position in the drop
 * order (a rider member's `pickup_order`); pass null/negative for the driver
 * (their route legitimately ends at their own home) or when the viewer isn't a
 * rider on this leg — both are no-ops, as is a pickup leg. */
export function truncateReturnAtViewer(cp: Carpool, myRiderIndex: number | null): Carpool {
  if (cp.leg_mode !== 'dropoff' || myRiderIndex == null || myRiderIndex < 0) return cp;
  const k = Math.min(myRiderIndex, cp.riders.length - 1);
  if (k < 0 || cp.timeline.length <= k + 1) return cp;
  const myHome = cp.riders[k].destination;
  // Keep the REAL road geometry, just cut it at my drop-off: the full route is
  // event -> r0 -> ... -> driver home; slice it at the polyline point nearest
  // my house so the drawn line still follows actual roads and stops at my stop
  // (removing the tail that continues to the driver's own home).
  let geometry = cp.route_geometry;
  if (geometry && geometry.length > 1) {
    let bestIdx = geometry.length - 1;
    let bestD = Infinity;
    for (let i = 0; i < geometry.length; i++) {
      const dLat = geometry[i][0] - myHome.lat;
      const dLng = geometry[i][1] - myHome.lng;
      const d = dLat * dLat + dLng * dLng; // planar squared distance — fine for "closest point"
      if (d < bestD) { bestD = d; bestIdx = i; }
    }
    geometry = geometry.slice(0, bestIdx + 1);
  }
  return {
    ...cp,
    // NO rider pins — the single home marker at my house IS my stop, so I don't
    // also want my own person pin stacked on it (that's the duplicate the old
    // shape drew). The itinerary is just "depart" + "drop off me."
    riders: [],
    driver: { ...cp.driver, destination: myHome },
    timeline: [cp.timeline[0], cp.timeline[k + 1]],
    route_geometry: geometry,
    estimated_arrival: cp.timeline[k + 1].time,
  };
}

/** The viewer's drop index on a leg from their member row: a rider's
 * `pickup_order`, or null if they drive / aren't in the car. */
export function myRiderIndexIn(car: ProposedCar, meId: string): number | null {
  const m = car.members.find((mm) => mm.owner === meId);
  return m && m.seat_role === 'rider' ? (m.pickup_order ?? 0) : null;
}

function CarCard({
  car,
  meId,
  busy,
  onRespond,
  readOnly = false,
  onRequestDrive = null,
  drivePending = false,
  onCancelDrive = null,
  pinnedByMe = false,
  onUnpin = null,
  destEmoji,
}: {
  car: ProposedCar;
  meId: string;
  busy: boolean;
  onRespond: (decision: 'accept' | 'decline') => void;
  destEmoji?: string;
  // A past occurrence — show the plan, but no backing out of a ride that
  // already happened.
  readOnly?: boolean;
  // Opens the "request to drive this leg" sheet — rendered as a green action
  // next to "Can't do this ride" when I'm a RIDER in this car.
  onRequestDrive?: (() => void) | null;
  // I already asked the driver to hand over — show the waiting note instead.
  drivePending?: boolean;
  // Withdraw that pending drive request (shown right under the waiting note).
  onCancelDrive?: (() => void) | null;
  // I chose this car myself (a live pin targets its driver) — show that, and
  // offer the way back to automatic assignment.
  pinnedByMe?: boolean;
  onUnpin?: (() => void) | null;
}) {
  const mine = car.members.find((m) => m.owner === meId);
  const driverIsMe = car.driver_owner === meId;
  // "My ride" = I'm listed in this car, full stop. Previously this ALSO
  // required response !== 'declined', but a lingering 'declined' response
  // (churn guard preserving it across a re-solve, or a transient pre-refresh
  // state) then grayed the card as "Not your ride" even though the current
  // plan has me in it — the reported "it thinks I'm not in the event / grays
  // out a leg I'm actually on." A genuine back-out removes me from the car
  // entirely (I won't be a member at all), which still grays correctly.
  const iAmInThisCar = !!mine;
  // Whether I'm the DRIVER or a RIDER in this car — used to green-highlight the
  // one line I'm on (like the timeline highlights my own stop), instead of
  // tinting the whole card.
  const iDriveMine = driverIsMe && iAmInThisCar;
  const iRideMine = !!mine && mine.seat_role === 'rider' && iAmInThisCar;
  const driverMember = car.members.find((m) => m.seat_role === 'driver');
  const driverName = driverMember?.username ?? 'Someone';
  const cp = car.carpool;
  const tl = cp?.timeline ?? [];
  // One quiet "6:01 – 6:06 pm"-style range under the title (Life360's trip
  // card look); the stop-by-stop times live in the timeline below.
  const timeRange = tl.length > 1 ? `${hhmm(tl[0].time)} – ${hhmm(tl[tl.length - 1].time)}` : null;
  // Highlight the stop that concerns ME: my pickup (getting there) or my
  // drop-off (heading home). Match by the stop label carrying my name, or "You".
  const myName = mine ? (mine.username ?? undefined) : undefined;
  const isMyStop = (label: string) =>
    /(^|\b)You\b/.test(label) || (!!myName && label.includes(myName));
  return (
    <View style={styles.card}>
      {/* Life360-style trip card: the map rides FULL-BLEED across the top of a
          white card; all the words sit on white beneath it. */}
      {cp && (
        <CarpoolMap
          trips={[cp.driver, ...cp.riders]}
          carpools={[cp]}
          meId={meId}
          selectedId={null}
          onSelect={() => {}}
          height={170}
          destEmoji={destEmoji}
        />
      )}
      <View style={styles.cardBody}>
        <Text style={styles.cardTitle}>
          {iDriveMine ? "You're driving" : iRideMine ? `You're riding with ${driverName}` : `${driverName} is driving`}
        </Text>
        {timeRange && <Text style={styles.cardTimes}>{timeRange}</Text>}
        {pinnedByMe && iAmInThisCar && (
          <Text style={styles.pinnedNote}>
            📌 You chose this car
            {onUnpin && !readOnly ? '  ·  ' : ''}
            {onUnpin && !readOnly && (
              <Text onPress={onUnpin} style={styles.cancelInline}>back to automatic</Text>
            )}
          </Text>
        )}
        {cp && <Timeline timeline={cp.timeline} highlightStop={isMyStop} destEmoji={destEmoji} />}
        {!readOnly && mine && mine.response !== 'declined' && (
          <View style={styles.actionRow}>
            <Pressable onPress={() => onRespond('decline')} disabled={busy} style={styles.declineLink}>
              <Text style={styles.declineLinkText}>{busy ? '…' : "Can't do this ride"}</Text>
            </Pressable>
            {/* Riders can ask to take the wheel — opens the request sheet
                (route preview + send). */}
            {onRequestDrive && iRideMine && !drivePending && (
              <Pressable onPress={onRequestDrive} hitSlop={6}>
                <Text style={styles.driveLinkText}>+ Request to drive ›</Text>
              </Pressable>
            )}
          </View>
        )}
        {drivePending && iRideMine && (
          <Text style={styles.drivePendingNote}>
            ⏳ Asked to take over driving
            {onCancelDrive ? '  ·  ' : ''}
            {onCancelDrive && (
              <Text onPress={onCancelDrive} style={styles.cancelInline}>cancel this request</Text>
            )}
          </Text>
        )}
      </View>
    </View>
  );
}

export function ProposedLegView({
  title,
  leg,
  meId,
  respondingId,
  onRespond,
  onRequestJoin,
  joinPending = false,
  readOnly = false,
  onRequestDrive = null,
  drivePending = false,
  onCancelDrive = null,
  onOfferDrive = null,
  makeWaitingTrips = null,
  onHopCar = null,
  myPinTarget = null,
  onUnpin = null,
  pendingJoinCard = null,
  destEmoji,
}: {
  title: string;
  leg: ProposedLeg | null;
  destEmoji?: string;
  meId: string;
  respondingId: string | null;
  onRespond: (assignmentId: string, decision: 'accept' | 'decline') => void;
  // When given and I'm not in any car on THIS leg, a small "Request to join"
  // link renders inside this leg's box — so joining "getting there" vs
  // "heading home" is a separate, clearly-placed choice.
  onRequestJoin?: (() => void) | null;
  // I've already asked to join this leg and am waiting on the driver's yes.
  joinPending?: boolean;
  readOnly?: boolean;
  // Opens the request-to-drive sheet for this leg (rendered inside the car I
  // ride in, next to "Can't do this ride").
  onRequestDrive?: (() => void) | null;
  // My drive request for this leg is pending — show the waiting note.
  drivePending?: boolean;
  // Withdraw that pending drive request.
  onCancelDrive?: (() => void) | null;
  // "I can drive this leg" from the looking-for-a-driver box (volunteer).
  onOfferDrive?: (() => void) | null;
  // Builds map pins for the "looking for a driver" state (each waiting
  // family's home + the destination) — provided by the caller, which knows
  // the participants' homes. Null = render the waiting text without a map.
  makeWaitingTrips?: ((owners: string[]) => Trip[]) | null;
  // Manual car hop: pin me to `driverOwner`'s car on this leg (re-solves).
  onHopCar?: ((driverOwner: string) => void) | null;
  // Whose car my live pin targets on this leg (null = automatic).
  myPinTarget?: string | null;
  // Clear my pin on this leg — back to automatic assignment.
  onUnpin?: (() => void) | null;
  // MY pending ask for THIS leg ("waiting for the driver…") — rendered
  // directly beneath the leg it's about, not in some separate pile.
  pendingJoinCard?: ReactNode;
}) {
  // Other carpools on this leg open in a swipeable "other rides" sheet (each
  // card = that ride's map + itinerary + who's in it), so the screen can lead
  // with your own ride and keep the rest one tap away.
  const [othersSheet, setOthersSheet] = useState(false);
  // Show the leg's header + join button even when there's no proposal yet
  // (leg === null) — someone has to be able to join an empty leg too.
  // A member whose response is 'declined' has BACKED OUT — they're not in the
  // leg anymore, and hiding the join button on them left no way back in.
  const meInLeg = !!leg?.cars.some((c) =>
    c.members.some((m) => m.owner === meId && m.response !== 'declined'),
  );
  const meWaiting = !!leg?.unmatched_owners.includes(meId);
  // MY car renders as the one full card; every other car lives in the swipeable
  // "other rides" sheet opened from the "View other rides" button.
  const myCar = (leg?.cars ?? []).find((c) => c.members.some((m) => m.owner === meId)) ?? null;
  const otherCars = (leg?.cars ?? []).filter((c) => c !== myCar);
  // Nobody could drive: everyone joined to the leg is waiting for a driver.
  const waitingForDriver = !!leg && leg.cars.length === 0 && leg.unmatched_owners.length > 0;
  const waitingTrips = waitingForDriver && makeWaitingTrips ? makeWaitingTrips(leg!.unmatched_owners) : [];
  // Nobody's on the leg at all — offer to START it rather than "join" a ride
  // that doesn't exist yet.
  const legEmpty = !leg || (leg.cars.length === 0 && leg.unmatched_owners.length === 0);
  if (!leg && (!onRequestJoin || readOnly)) return null;
  return (
    <View style={[{ marginTop: 16 }, readOnly && styles.legPast]}>
      <View style={styles.legBar}>
        <Text style={[styles.title, { marginBottom: 0 }]}>{title}</Text>
        {readOnly && <Text style={styles.legPastTag}>Past</Text>}
      </View>
      {myCar && (
        <CarCard
          car={myCar}
          meId={meId}
          busy={respondingId === myCar.id}
          onRespond={(decision) => onRespond(myCar.id, decision)}
          readOnly={readOnly}
          onRequestDrive={onRequestDrive}
          drivePending={drivePending}
          onCancelDrive={onCancelDrive}
          pinnedByMe={myPinTarget === myCar.driver_owner}
          onUnpin={onUnpin}
          destEmoji={destEmoji}
        />
      )}
      {/* My pending join ask shows ONLY while I'm not placed on this leg —
          once a car carries me (the trip card above), a leftover "waiting for
          approval" note is stale noise, not information. */}
      {!meInLeg && pendingJoinCard}
      {waitingForDriver ? (
        readOnly ? (
          // It already happened — state it quietly, no call to action.
          <Text style={styles.noCarpoolRan}>No carpool ran this way — nobody could drive.</Text>
        ) : (
          <View style={styles.waitingBox}>
            <Text style={styles.waitingTitle}>⏳ Looking for a driver</Text>
            <Text style={styles.waitingSub}>
              {leg!.unmatched_owners.length} famil{leg!.unmatched_owners.length === 1 ? 'y needs' : 'ies need'} a
              ride this way — nobody who joined can drive it yet.
            </Text>
            {waitingTrips.length > 0 && (
              <View style={styles.waitingMap}>
                <CarpoolMap
                  trips={waitingTrips}
                  carpools={[]}
                  meId={meId}
                  selectedId={null}
                  onSelect={() => {}}
                  height={160}
                  destEmoji={destEmoji}
                />
              </View>
            )}
            {/* If I'm one of the families waiting, I can step up to drive. */}
            {onOfferDrive && meWaiting && (
              <Pressable onPress={onOfferDrive} style={styles.offerDriveBtn}>
                <Text style={styles.offerDriveText}>🚗 I can drive this leg</Text>
              </Pressable>
            )}
          </View>
        )
      ) : (
        leg && leg.unmatched_owners.length > 0 && (
          <Text style={styles.unmatched}>
            {leg.unmatched_owners.length} joined but nobody could be carried this way.
          </Text>
        )
      )}
      {/* Every OTHER carpool on this leg opens in a swipeable card sheet — each
          card is that ride's map, itinerary, and who's already in it. */}
      {otherCars.length > 0 && (
        <Pressable onPress={() => setOthersSheet(true)} style={styles.viewOtherBtn}>
          <Text style={styles.viewOtherText}>
            {meInLeg ? `View other rides (${otherCars.length})` : `See who's already going (${otherCars.length})`} ›
          </Text>
        </Pressable>
      )}
      <OtherRidesSheet
        visible={othersSheet}
        legTitle={title}
        cars={otherCars}
        meId={meId}
        destEmoji={destEmoji}
        pinnedDriverOwner={myPinTarget}
        onHop={onHopCar && meInLeg && !readOnly ? (driverOwner) => { onHopCar(driverOwner); setOthersSheet(false); } : null}
        onClose={() => setOthersSheet(false)}
      />
      {/* Not on this leg yet? One clear button: give your details and the
          app matches you into the right car automatically. */}
      {!readOnly && onRequestJoin && !meInLeg && !meWaiting && !joinPending && (
        <Pressable onPress={onRequestJoin} style={styles.joinBtnBig}>
          {/* An empty leg has no ride to "join" — starting it is the honest verb. */}
          <Text style={styles.joinBtnBigText}>{legEmpty ? '＋ Start this leg' : '＋ Join this leg'}</Text>
        </Pressable>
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
  onVolunteer = null,
  onRequestJoin = null,
  pendingJoinLegs = [],
  readOnly = false,
  readOnlyOutbound,
  readOnlyReturn,
  onRequestDrive = null,
  drivePendingLegs = [],
  onCancelDrive = null,
  makeWaitingTrips = null,
  onHopCar = null,
  pinTargetOutbound = null,
  pinTargetReturn = null,
  onUnpin = null,
  renderPendingJoin = null,
  destEmoji,
}: {
  outbound: ProposedLeg | null;
  returnLeg: ProposedLeg | null;
  meId: string;
  respondingId: string | null;
  onRespond: (assignmentId: string, decision: 'accept' | 'decline') => void;
  twoWay?: boolean;
  // "I can drive this leg" from the looking-for-a-driver box (volunteer).
  onVolunteer?: ((leg: 'outbound' | 'return', volunteering: boolean) => void) | null;
  // Open the join form for a specific leg (outbound / return). When given, a
  // per-leg "Request to join" link shows inside any leg I'm not already in.
  onRequestJoin?: ((leg: 'outbound' | 'return') => void) | null;
  // Legs I've already requested to join (waiting on the driver) — show a
  // pending note instead of the join link.
  pendingJoinLegs?: ('outbound' | 'return')[];
  // Past occurrence — render the plan but disable every action. Can be set
  // PER LEG (a two-way event's "getting there" is over well before "heading
  // home"); each leg falls back to `readOnly` when its own flag is omitted.
  readOnly?: boolean;
  readOnlyOutbound?: boolean;
  readOnlyReturn?: boolean;
  // Opens the request-to-drive sheet for a leg — the green "+ Request to
  // drive ›" action inside the car I ride in.
  onRequestDrive?: ((leg: 'outbound' | 'return') => void) | null;
  // Legs where my drive request is already pending (waiting note instead).
  drivePendingLegs?: ('outbound' | 'return')[];
  // Withdraw my pending drive request for a leg.
  onCancelDrive?: ((leg: 'outbound' | 'return') => void) | null;
  // The event's chosen destination emoji (🏁 by default).
  destEmoji?: string;
  // Map pins for a leg's "looking for a driver" state (waiting families'
  // homes + the destination) — the caller knows everyone's addresses.
  makeWaitingTrips?: ((leg: 'outbound' | 'return', owners: string[]) => Trip[]) | null;
  // Manual car hop ("ride with them instead"): pin + re-solve, per leg.
  onHopCar?: ((leg: 'outbound' | 'return', driverOwner: string) => void) | null;
  // Whose car my live pin targets on each leg (null = automatic).
  pinTargetOutbound?: string | null;
  pinTargetReturn?: string | null;
  // Clear my pin for a leg.
  onUnpin?: ((leg: 'outbound' | 'return') => void) | null;
  // My own pending join ask for a leg — rendered directly under that leg.
  renderPendingJoin?: ((leg: 'outbound' | 'return') => ReactNode) | null;
}) {
  const hasProposal = !!outbound || !!returnLeg;
  // The "Who's driving" heading/blurb + series-wide volunteer buttons were
  // removed for good (per explicit feedback) — driving commitments are made
  // per-date from the occurrence calendar sheet; `onVolunteer` survives only
  // as the waiting box's "I can drive this leg" action.
  const outboundRO = readOnlyOutbound ?? readOnly;
  const returnRO = readOnlyReturn ?? readOnly;
  return (
    <View style={{ marginTop: 16 }}>
      {!hasProposal && !onRequestJoin && (
        <Text style={styles.sectionSub}>No plan yet — it appears once someone who can drive joins.</Text>
      )}
      <ProposedLegView
        title="Drop-off" leg={outbound} meId={meId} respondingId={respondingId}
        onRespond={onRespond} readOnly={outboundRO}
        onRequestJoin={onRequestJoin ? () => onRequestJoin('outbound') : null}
        joinPending={pendingJoinLegs.includes('outbound')}
        onRequestDrive={onRequestDrive ? () => onRequestDrive('outbound') : null}
        drivePending={drivePendingLegs.includes('outbound')}
        onCancelDrive={onCancelDrive ? () => onCancelDrive('outbound') : null}
        onOfferDrive={onVolunteer ? () => onVolunteer('outbound', true) : null}
        makeWaitingTrips={makeWaitingTrips ? (owners) => makeWaitingTrips('outbound', owners) : null}
        onHopCar={onHopCar ? (driverOwner) => onHopCar('outbound', driverOwner) : null}
        myPinTarget={pinTargetOutbound}
        onUnpin={onUnpin ? () => onUnpin('outbound') : null}
        pendingJoinCard={renderPendingJoin ? renderPendingJoin('outbound') : null}
        destEmoji={destEmoji}
      />
      {(twoWay || returnLeg) && (
        <ProposedLegView
          title="Pick-up" leg={returnLeg} meId={meId} respondingId={respondingId}
          onRespond={onRespond} readOnly={returnRO}
          onRequestJoin={onRequestJoin ? () => onRequestJoin('return') : null}
          joinPending={pendingJoinLegs.includes('return')}
          onRequestDrive={onRequestDrive ? () => onRequestDrive('return') : null}
          drivePending={drivePendingLegs.includes('return')}
          onCancelDrive={onCancelDrive ? () => onCancelDrive('return') : null}
          onOfferDrive={onVolunteer ? () => onVolunteer('return', true) : null}
          makeWaitingTrips={makeWaitingTrips ? (owners) => makeWaitingTrips('return', owners) : null}
          onHopCar={onHopCar ? (driverOwner) => onHopCar('return', driverOwner) : null}
          myPinTarget={pinTargetReturn}
          onUnpin={onUnpin ? () => onUnpin('return') : null}
          pendingJoinCard={renderPendingJoin ? renderPendingJoin('return') : null}
          destEmoji={destEmoji}
        />
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  title: { ...SUBHEAD_SM, marginBottom: 6 },
  sectionSub: { fontSize: 13, color: '#64748b', marginTop: 4, lineHeight: 19 },
  // The Life360-style trip card: white, big corners, the map clipped
  // full-bleed at the top and the words on white beneath.
  card: {
    backgroundColor: '#fff', borderRadius: 20, overflow: 'hidden', marginTop: 8,
    borderWidth: 1, borderColor: '#e2e8f0',
  },
  cardBody: { padding: 14 },
  cardTitle: { fontSize: 16, fontWeight: '800', color: '#0f172a' },
  cardTimes: { fontSize: 13, color: '#64748b', marginTop: 2, marginBottom: 6 },
  // "You chose this car" — the manual pin's presence, in the accent blue.
  pinnedNote: { fontSize: 13, color: '#4A90E2', fontWeight: '700', marginTop: 8 },
  // "Can't do this ride" (red) and "+ Request to drive" (green) sitting right
  // next to each other (left-aligned), not pushed to opposite edges.
  actionRow: {
    flexDirection: 'row', alignItems: 'center', gap: 18,
    marginTop: 10,
  },
  declineLink: {},
  declineLinkText: { fontSize: 13, color: '#b91c1c', fontWeight: '700' },
  driveLinkText: { fontSize: 13, color: '#4A90E2', fontWeight: '700' },
  // Pending drive-request note — blue (matches the app accent), not orange.
  drivePendingNote: { fontSize: 13, color: '#4A90E2', fontWeight: '700', marginTop: 10 },
  // Inline "cancel this request" — blue + bold, right after the pending note.
  cancelInline: { color: '#4A90E2', fontWeight: '800' },
  unmatched: { fontSize: 13, color: '#64748b', marginTop: 8 },
  // "Waiting for a driver" — a plain white card (no tinted boxes), with a
  // homes-relative-to-the-event map so the gap is concrete.
  waitingBox: {
    backgroundColor: '#fff', borderRadius: 18, padding: 14, marginTop: 8,
    borderWidth: 1, borderColor: '#e2e8f0',
  },
  waitingTitle: { fontSize: 15, color: '#0f172a', fontWeight: '800' },
  waitingSub: { fontSize: 13, color: '#64748b', marginTop: 4, lineHeight: 18 },
  waitingMap: { marginTop: 8, borderRadius: 8, overflow: 'hidden' },
  // "I can drive this leg" — the primary azure action inside the waiting box.
  offerDriveBtn: { marginTop: 10, backgroundColor: '#e6effc', borderRadius: 12, paddingVertical: 12, alignItems: 'center' },
  offerDriveText: { fontSize: 14, color: '#2F6FD6', fontWeight: '700' },
  noCarpoolRan: { fontSize: 13, color: '#64748b', marginTop: 8 },
  // "View other rides" — a quiet pill that opens the swipeable other-carpools
  // sheet (each card = that ride's map + itinerary + who's in it).
  viewOtherBtn: {
    marginTop: 10, alignSelf: 'flex-start',
    backgroundColor: '#eef4fe', borderRadius: 999, paddingHorizontal: 14, paddingVertical: 9,
  },
  viewOtherText: { fontSize: 13, color: '#2F6FD6', fontWeight: '700' },
  // "Join this leg" — the one clear entry point when you're not on it yet:
  // fill in your details, the app matches you into the right car.
  joinBtnBig: {
    marginTop: 10, backgroundColor: '#e6effc', borderRadius: 14,
    paddingVertical: 14, alignItems: 'center',
  },
  joinBtnBigText: { fontSize: 15, color: '#2F6FD6', fontWeight: '700' },
  // The tappable leg header bar — full width, flat. Selected = a plain blue
  // tint (not a raised card); past = dimmed with a "Past" tag.
  legBar: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between',
    paddingVertical: 8, paddingHorizontal: 10, borderRadius: 8, marginBottom: 6,
  },
  legPast: { opacity: 0.5 },
  legPastTag: {
    fontSize: 11, color: '#94a3b8', fontWeight: '700',
    textTransform: 'uppercase', letterSpacing: 0.5,
  },
});
