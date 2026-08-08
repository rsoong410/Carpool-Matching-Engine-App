/**
 * The main screen's incoming-request cards — split out of App.tsx (which had
 * grown past 2,200 lines). Each card owns its own collapsed/expanded state
 * and lazily fetches its route preview on first expand (per-instance state;
 * the cards are keyed by request id, so it survives the 8s poll re-render):
 *
 *  - IncomingJoinCard:  someone asked to join a leg I drive (or created) —
 *    expand to see their would-be route inline, then Reject / Accept.
 *  - IncomingDriveCard: someone asked to take over driving my leg — expand
 *    to see the full post-switch route, then No / Accept switch.
 */

import { useRef, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { drivePreview, joinPreview } from './api';
import { CarpoolMap } from './CarpoolMap';
import { eventPlaceName } from './GroupEventDetail';
import { dateLabel, hhmm, nextOccurrenceLabel } from './theme';
import { Timeline } from './Timeline';
import { Carpool, DriveRequest, GroupEvent, JoinRequest } from './types';

/** The occurrence's LAST relevant time (lets-out for two-way, else arrive-by)
 * — lets the "next occurrence" label skip today once the ride is over. */
function geLastTime(ge: GroupEvent): string {
  return ge.two_way && ge.ret_leave_at ? ge.ret_leave_at : ge.out_arrive_by;
}

export function IncomingJoinCard({
  ge, req, occLabel, meId, busy, onRespond,
}: {
  ge: GroupEvent;
  req: JoinRequest;
  // "today"/"tomorrow"/…, computed by the caller from the next live
  // occurrence (null when the event has none coming up).
  occLabel: string | null;
  meId: string;
  busy: boolean;
  onRespond: (decision: 'approve' | 'reject') => void;
}) {
  const [open, setOpen] = useState(false);
  const [cp, setCp] = useState<Carpool | null>(null);
  const [tried, setTried] = useState(false);
  const fetched = useRef(false);
  function toggle() {
    setOpen((v) => !v);
    if (fetched.current) return;
    fetched.current = true;
    joinPreview(ge.id, {
      owner: req.requester_owner, leg: req.leg,
      out_earliest_leave: req.out_earliest_leave ?? null,
      ret_home_by: req.ret_home_by ?? null,
      ret_leave_at: req.ret_leave_at ?? null,
      seats: req.seats, party_size: req.party_size ?? 1, can_drive: req.can_drive,
    })
      .then((c) => setCp(c ?? null))
      .catch(() => setCp(null))
      .finally(() => setTried(true));
  }
  const legTime = req.leg === 'outbound' ? ge.out_arrive_by : ge.ret_leave_at;
  return (
    <View style={styles.joinReqCard}>
      <Text style={styles.joinReqText}>
        🙋 {req.requester_username ?? 'Someone'} wants to join the {req.leg === 'outbound' ? 'drop-off' : 'pick-up'} for {eventPlaceName(ge)}
        {occLabel ? ` on ${occLabel}` : ''}
        {legTime ? ` at ${hhmm(legTime)}` : ''}
      </Text>
      <Text style={styles.joinReqSub}>
        {req.seats} rider{req.seats === 1 ? '' : 's'}{req.can_drive ? ' · can drive' : ''}
      </Text>
      {/* Expand the would-be route/itinerary INLINE (like the drive-switch
          card) instead of navigating to the event. */}
      <Pressable onPress={toggle} style={{ marginTop: 8 }} hitSlop={6}>
        <Text style={styles.joinReqViewText}>{open ? 'Hide route ▴' : 'See their route ▾'}</Text>
      </Pressable>
      {open && (
        tried ? (
          cp ? (
            <View style={{ marginTop: 8 }}>
              <View style={{ borderRadius: 10, overflow: 'hidden' }}>
                <CarpoolMap
                  trips={[cp.driver, ...cp.riders]}
                  carpools={[cp]}
                  meId={meId}
                  selectedId={null}
                  onSelect={() => {}}
                  height={160}
                />
              </View>
              <Timeline
                timeline={cp.timeline}
                highlightStop={(label) => !!req.requester_username && label.includes(req.requester_username)}
              />
            </View>
          ) : (
            <Text style={styles.joinReqSub}>Couldn't work out their route.</Text>
          )
        ) : (
          <Text style={styles.joinReqSub}>Working out their route…</Text>
        )
      )}
      {/* Reject on the LEFT, Accept on the RIGHT. */}
      <View style={{ flexDirection: 'row', gap: 10, marginTop: 8 }}>
        <Pressable onPress={() => onRespond('reject')} disabled={busy} style={[styles.joinReqReject, { flex: 1, alignItems: 'center' }]}>
          <Text style={styles.joinReqRejectText}>Reject</Text>
        </Pressable>
        <Pressable onPress={() => onRespond('approve')} disabled={busy} style={[styles.joinReqApprove, { flex: 1, alignItems: 'center' }]}>
          <Text style={styles.joinReqApproveText}>Accept</Text>
        </Pressable>
      </View>
    </View>
  );
}

export function IncomingDriveCard({
  ge, req, meId, username, busy, onRespond,
}: {
  ge: GroupEvent;
  req: DriveRequest;
  meId: string;
  username: string | null; // MY username — highlights my own stop in the preview
  busy: boolean;
  onRespond: (decision: 'approve' | 'reject') => void;
}) {
  const [open, setOpen] = useState(false);
  const [cp, setCp] = useState<Carpool | null>(null);
  const [tried, setTried] = useState(false);
  const fetched = useRef(false);
  function toggle() {
    setOpen((v) => !v);
    if (fetched.current) return;
    fetched.current = true;
    drivePreview(ge.id, req.id)
      .then((c) => setCp(c ?? null))
      .catch(() => setCp(null))
      .finally(() => setTried(true));
  }
  return (
    <View style={styles.driveReqCard}>
      <Text style={styles.driveReqTitle} numberOfLines={1}>{eventPlaceName(ge)}</Text>
      <Text style={styles.joinReqSub}>
        {ge.days.length > 0 ? nextOccurrenceLabel(ge.days, geLastTime(ge)) : dateLabel(ge.out_arrive_by)}
        {' · '}
        {req.leg === 'outbound'
          ? `there by ${hhmm(ge.out_arrive_by)}`
          : `departure at ${ge.ret_leave_at ? hhmm(ge.ret_leave_at) : ''}`}
      </Text>
      <Text style={[styles.joinReqText, { marginTop: 6 }]} numberOfLines={2}>
        🔁 {req.requester_username ?? 'Someone'} requested to switch {req.leg === 'outbound' ? 'on the way there' : 'on the way back'}
      </Text>
      {req.from_now_on && (
        <Text style={styles.joinReqSub}>They'd become the default driver from now on</Text>
      )}
      {/* The FULL post-switch route + itinerary — the whole car with my own
          drop-off highlighted green, same as the event detail. Collapsed by
          default; tap to reveal. */}
      <Pressable onPress={toggle} hitSlop={6} style={{ marginTop: 6 }}>
        <Text style={styles.joinReqViewText}>{open ? 'Hide new route ▴' : 'See the new route ▾'}</Text>
      </Pressable>
      {open && (
        tried ? (
          cp ? (
            <View style={{ marginTop: 8 }}>
              <View style={{ borderRadius: 10, overflow: 'hidden' }}>
                <CarpoolMap
                  trips={[cp.driver, ...cp.riders]}
                  carpools={[cp]}
                  meId={meId}
                  selectedId={null}
                  onSelect={() => {}}
                  height={160}
                />
              </View>
              <Timeline
                timeline={cp.timeline}
                highlightStop={(label) => /(^|\b)You\b/.test(label) || (!!username && label.includes(username))}
              />
            </View>
          ) : (
            <Text style={styles.joinReqSub}>Couldn't work out the new route.</Text>
          )
        ) : (
          <Text style={styles.joinReqSub}>Working out the new route…</Text>
        )
      )}
      {/* No on the LEFT, Accept on the RIGHT — same order as the join-request
          card (confirm-on-the-right convention). */}
      <View style={{ flexDirection: 'row', gap: 10, marginTop: 8 }}>
        <Pressable onPress={() => onRespond('reject')} disabled={busy} style={[styles.joinReqReject, { flex: 1, alignItems: 'center' }]}>
          <Text style={styles.joinReqRejectText}>No</Text>
        </Pressable>
        <Pressable onPress={() => onRespond('approve')} disabled={busy} style={[styles.joinReqApprove, { flex: 1, alignItems: 'center' }]}>
          <Text style={styles.joinReqApproveText}>Accept switch</Text>
        </Pressable>
      </View>
    </View>
  );
}

// Copied verbatim from App.tsx's StyleSheet when these cards moved here.
const styles = StyleSheet.create({
  // White + hairline like every other informational card on the main page —
  // the ask reads from the words and the two buttons, not a tinted fill.
  joinReqCard: {
    backgroundColor: '#fff', borderRadius: 18, padding: 14, marginBottom: 8,
    borderWidth: 1, borderColor: '#e2e8f0',
  },
  joinReqText: { fontSize: 15, color: '#0f172a', fontWeight: '800' },
  joinReqSub: { fontSize: 12, color: '#64748b', marginTop: 2 },
  // Quiet, low-saturation pills (not a loud solid green / red) — a soft tinted
  // fill with colored text. Mirrored by the event-detail ApprovalCard.
  joinReqApprove: { backgroundColor: '#eaf2fe', borderRadius: 10, paddingVertical: 9, paddingHorizontal: 18 },
  joinReqApproveText: { color: '#2F6FD6', fontSize: 14, fontWeight: '700' },
  joinReqReject: { backgroundColor: '#fef2f2', borderRadius: 10, paddingVertical: 9, paddingHorizontal: 18 },
  joinReqRejectText: { color: '#ef4444', fontSize: 14, fontWeight: '700' },
  joinReqViewText: { color: '#4A90E2', fontSize: 14, fontWeight: '700' },
  driveReqCard: {
    backgroundColor: '#fff', borderRadius: 18, padding: 14, marginBottom: 8,
    borderWidth: 1, borderColor: '#e2e8f0',
  },
  driveReqTitle: { fontSize: 16, color: '#0f172a', fontWeight: '800' },
});
