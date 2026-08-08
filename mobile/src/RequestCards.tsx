/**
 * The three request/approval cards shown inside a group event's detail —
 * split out of GroupEventDetail.tsx (which had grown past 1,800 lines).
 * Each is self-contained: it fetches its own preview and reports the
 * decision back through `onRespond`.
 *
 *  - ApprovalCard:      a pending JOIN awaiting MY yes (I'm the affected
 *                       driver / the creator), with the would-be route.
 *  - MyRequestCard:     MY OWN pending join — "waiting for the driver",
 *                       with a collapsible route preview.
 *  - DriveApprovalCard: a drive-SWITCH awaiting my yes, with the new route.
 */

import { useEffect, useRef, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { drivePreview, joinPreview } from './api';
import { CarpoolMap } from './CarpoolMap';
import { hhmm } from './theme';
import { Timeline } from './Timeline';
import { Carpool, DriveRequest, JoinRequest } from './types';

/** A pending join request the current user must approve — shows who's asking,
 * the would-be route (fetched from /join-preview with the requester's own
 * inputs, so the driver sees the impact BEFORE saying yes), and Approve/Reject. */
export function ApprovalCard({
  request, eventId, meId, busy, onRespond,
}: {
  request: JoinRequest;
  eventId: string;
  meId: string;
  busy: boolean;
  onRespond: (requestId: string, decision: 'approve' | 'reject') => void;
}) {
  const [cp, setCp] = useState<Carpool | null>(null);
  useEffect(() => {
    let alive = true;
    joinPreview(eventId, {
      owner: request.requester_owner,
      leg: request.leg,
      out_earliest_leave: request.out_earliest_leave,
      ret_home_by: request.ret_home_by,
      ret_leave_at: request.ret_leave_at,
      seats: request.seats,
      party_size: request.party_size ?? 1,
      can_drive: request.can_drive,
    })
      .then((c) => { if (alive) setCp(c ?? null); })
      .catch(() => { if (alive) setCp(null); });
    return () => { alive = false; };
  }, [eventId, request]);

  // Does the previewed plan put the REQUESTER behind the wheel? (their trip's
  // family name equals their username on the previewed car's driver).
  const theyWouldDrive = !!cp && cp.driver.family === (request.requester_username ?? '');
  return (
    <View style={styles.approveCard}>
      <Text style={styles.approveTitle}>
        {request.requester_username ?? 'Someone'} wants to join the {request.leg === 'outbound' ? 'drop-off' : 'pick-up'}
      </Text>
      <Text style={styles.approveSub}>
        {request.seats} rider{request.seats === 1 ? '' : 's'}{request.can_drive ? ' · can drive' : ''}
      </Text>
      {theyWouldDrive && (
        <Text style={styles.approveDriveNote}>🚗 They'd become the driver for this leg</Text>
      )}
      {cp && (
        <>
          {cp.estimated_arrival && (
            <Text style={styles.approveEta}>
              ETA {hhmm(cp.estimated_arrival)}
              {cp.total_detour_minutes != null ? ` · +${Math.round(cp.total_detour_minutes)} min detour` : ''}
            </Text>
          )}
          <View style={styles.approveMapWrap}>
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
      )}
      {/* Reject on the LEFT, Approve on the RIGHT. */}
      <View style={{ flexDirection: 'row', gap: 12, marginTop: 10 }}>
        <Pressable onPress={() => onRespond(request.id, 'reject')} disabled={busy} style={[styles.rejectBtn, { flex: 1, alignItems: 'center' }]}>
          <Text style={styles.rejectBtnText}>Reject</Text>
        </Pressable>
        <Pressable onPress={() => onRespond(request.id, 'approve')} disabled={busy} style={[styles.approveBtn, { flex: 1, alignItems: 'center' }]}>
          <Text style={styles.approveBtnText}>Approve</Text>
        </Pressable>
      </View>
    </View>
  );
}

/** The REQUESTER's own view of a pending join they sent — "waiting for the
 * driver" plus a collapsible preview of the route/itinerary they'd get if it's
 * approved (fetched on first expand). */
export function MyRequestCard({ request, eventId, meId }: { request: JoinRequest; eventId: string; meId: string }) {
  const [open, setOpen] = useState(false);
  const [cp, setCp] = useState<Carpool | null>(null);
  const [loading, setLoading] = useState(false);
  const fetched = useRef(false);
  function toggle() {
    setOpen((v) => !v);
    if (fetched.current) return;
    fetched.current = true;
    setLoading(true);
    joinPreview(eventId, {
      owner: request.requester_owner, leg: request.leg,
      out_earliest_leave: request.out_earliest_leave, ret_home_by: request.ret_home_by,
      ret_leave_at: request.ret_leave_at,
      seats: request.seats, party_size: request.party_size ?? 1, can_drive: request.can_drive,
    })
      .then((c) => setCp(c ?? null))
      .catch(() => setCp(null))
      .finally(() => setLoading(false));
  }
  return (
    <View style={styles.myReqCard}>
      <Text style={styles.myReqText}>
        ⏳ You asked to join the {request.leg === 'outbound' ? 'drop-off' : 'pick-up'} — waiting for the driver to approve
      </Text>
      <Pressable onPress={toggle} hitSlop={6} style={{ marginTop: 6 }}>
        <Text style={styles.linkText}>{open ? 'Hide details ▴' : 'See details ▾'}</Text>
      </Pressable>
      {open && (
        cp ? (
          <>
            {cp.estimated_arrival && (
              <Text style={styles.approveEta}>
                ETA {hhmm(cp.estimated_arrival)}
                {cp.total_detour_minutes != null ? ` · +${Math.round(cp.total_detour_minutes)} min detour` : ''}
              </Text>
            )}
            <View style={styles.approveMapWrap}>
              <CarpoolMap
                trips={[cp.driver, ...cp.riders]}
                carpools={[cp]}
                meId={meId}
                selectedId={null}
                onSelect={() => {}}
                height={160}
              />
            </View>
            <Timeline timeline={cp.timeline} highlightStop={(l) => /(^|\b)You\b/.test(l)} />
          </>
        ) : (
          <Text style={styles.approveSub}>{loading ? 'Working out the route…' : "Couldn't preview the route yet."}</Text>
        )
      )}
    </View>
  );
}

/** A drive-switch request awaiting MY yes (I'm the current driver or the
 * creator): a collapsible preview of the whole car if they drove, plus
 * No / Accept. Mirrors the main-screen incomingDrives card so the request is
 * actionable from inside the event too, not only the home screen. */
export function DriveApprovalCard({
  request, eventId, meId, busy, onRespond,
}: {
  request: DriveRequest;
  eventId: string;
  meId: string;
  busy: boolean;
  onRespond: (requestId: string, decision: 'approve' | 'reject') => void;
}) {
  const [open, setOpen] = useState(false);
  const [cp, setCp] = useState<Carpool | null>(null);
  const [loading, setLoading] = useState(false);
  const fetched = useRef(false);
  function toggle() {
    setOpen((v) => !v);
    if (fetched.current) return;
    fetched.current = true;
    setLoading(true);
    drivePreview(eventId, request.id)
      .then((c) => setCp(c ?? null))
      .catch(() => setCp(null))
      .finally(() => setLoading(false));
  }
  return (
    <View style={styles.approveCard}>
      <Text style={styles.approveTitle}>
        🔁 {request.requester_username ?? 'Someone'} wants to drive the {request.leg === 'outbound' ? 'drop-off' : 'pick-up'}
      </Text>
      {request.from_now_on && (
        <Text style={styles.approveSub}>They'd become the default driver from now on</Text>
      )}
      <Pressable onPress={toggle} hitSlop={6} style={{ marginTop: 6 }}>
        <Text style={styles.linkText}>{open ? 'Hide new route ▴' : 'See the new route ▾'}</Text>
      </Pressable>
      {open && (
        cp ? (
          <>
            <View style={styles.approveMapWrap}>
              <CarpoolMap
                trips={[cp.driver, ...cp.riders]}
                carpools={[cp]}
                meId={meId}
                selectedId={null}
                onSelect={() => {}}
                height={160}
              />
            </View>
            <Timeline timeline={cp.timeline} highlightStop={(l) => /(^|\b)You\b/.test(l)} />
          </>
        ) : (
          <Text style={styles.approveSub}>{loading ? 'Working out the new route…' : "Couldn't preview the new route."}</Text>
        )
      )}
      {/* No on the LEFT, Accept on the RIGHT. */}
      <View style={{ flexDirection: 'row', gap: 12, marginTop: 10 }}>
        <Pressable onPress={() => onRespond(request.id, 'reject')} disabled={busy} style={[styles.rejectBtn, { flex: 1, alignItems: 'center' }]}>
          <Text style={styles.rejectBtnText}>No</Text>
        </Pressable>
        <Pressable onPress={() => onRespond(request.id, 'approve')} disabled={busy} style={[styles.approveBtn, { flex: 1, alignItems: 'center' }]}>
          <Text style={styles.approveBtnText}>Accept switch</Text>
        </Pressable>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  approveCard: {
    marginTop: 12, backgroundColor: '#fff', borderRadius: 16, padding: 14,
    borderWidth: 1.5, borderColor: '#fde68a',
  },
  approveTitle: { fontSize: 15, color: '#0f172a', fontWeight: '800' },
  approveSub: { fontSize: 13, color: '#64748b', marginTop: 2 },
  approveDriveNote: { fontSize: 13, color: '#2F6FD6', fontWeight: '800', marginTop: 4 },
  approveEta: { fontSize: 13, color: '#0f172a', fontWeight: '700', marginTop: 6 },
  // My own pending ask — shown only while I'm NOT in a car on the leg, so
  // it's the leg's one card and earns a proper white box.
  myReqCard: {
    marginTop: 12, backgroundColor: '#fff', borderRadius: 18, padding: 14,
    borderWidth: 1, borderColor: '#e2e8f0',
  },
  myReqText: { fontSize: 14, color: '#0f172a', fontWeight: '700', lineHeight: 20 },
  approveMapWrap: { marginTop: 10, borderRadius: 10, overflow: 'hidden' },
  // Mirrors the main-screen join buttons: quiet tinted pills, not loud fills.
  approveBtn: { backgroundColor: '#eaf2fe', borderRadius: 10, paddingVertical: 9, paddingHorizontal: 18 },
  approveBtnText: { color: '#2F6FD6', fontSize: 14, fontWeight: '700' },
  rejectBtn: { backgroundColor: '#fef2f2', borderRadius: 10, paddingVertical: 9, paddingHorizontal: 18 },
  rejectBtnText: { color: '#ef4444', fontSize: 14, fontWeight: '700' },
  linkText: { fontSize: 14, color: '#4A90E2', fontWeight: '700' },
});
