/**
 * Preview an event you HAVEN'T joined yet — description, a map of everyone
 * who's already in relative to each other (their homes + the event, no
 * route/assignment since you're not a participant), and the people list,
 * with a Join button. This is what opening a not-yet-joined group event
 * used to be missing entirely: tapping one just opened the participant-only
 * GroupEventDetail, which had no join affordance at all for someone who
 * wasn't a participant.
 */

import { Modal, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';

import { CarpoolMap } from './CarpoolMap';
import { eventEmoji, eventPlaceName } from './GroupEventDetail';
import { SUBHEAD, hhmm } from './theme';
import { GroupEvent, Role, Trip } from './types';

export function GroupEventPreview({
  event,
  onClose,
  onJoin,
}: {
  event: GroupEvent;
  onClose: () => void;
  onJoin: () => void;
}) {
  const joined = event.participants.filter((p) => p.status === 'joined');

  // Synthetic Trips just so CarpoolMap can plot everyone's home relative to
  // the event and each other — there's no assignment yet (you're not a
  // participant), so no route lines, just the pins. pickup/arrival windows
  // are dummy (CarpoolMap only reads them for popup text, not math here).
  const window = { earliest: event.out_arrive_by, latest: event.out_arrive_by };
  const previewTrips: Trip[] = joined.map((p) => ({
    id: p.id,
    family: p.username ?? 'Someone',
    role: 'rider' as Role,
    origin: p.origin,
    destination: event.destination,
    pickup: window,
    arrival: window,
    seats: p.seats,
    party_size: p.party_size ?? 1,
  }));

  return (
    <Modal visible animationType="slide" onRequestClose={onClose}>
      <View style={styles.screen}>
        <View style={styles.handleRow}>
          <Text style={styles.title} numberOfLines={1}>{eventPlaceName(event)}</Text>
          <Pressable onPress={onClose} hitSlop={10}><Text style={styles.close}>Close</Text></Pressable>
        </View>
        <ScrollView contentContainerStyle={{ paddingBottom: 32 }}>
          <View style={styles.summaryCard}>
            <Text style={styles.summaryPlace} numberOfLines={1}>{eventEmoji(event)} {eventPlaceName(event)}</Text>
            <Text style={styles.summaryLine}>
              There by {hhmm(event.out_arrive_by)}
              {event.two_way && event.ret_leave_at ? ` · departure at ${hhmm(event.ret_leave_at)}` : ''}
            </Text>
            <Text style={styles.summaryLine}>
              {event.days.length > 0 ? 'Weekly' : 'One-time'} · {joined.length} famil{joined.length === 1 ? 'y' : 'ies'} joined
            </Text>
          </View>

          <Text style={styles.sectionLabel}>Homes relative to the event</Text>
          <View style={styles.mapWrap}>
            <CarpoolMap
              trips={previewTrips}
              carpools={[]}
              selectedId={null}
              onSelect={() => {}}
              height={220}
            />
          </View>

          <Text style={styles.sectionLabel}>
            {joined.length} famil{joined.length === 1 ? 'y' : 'ies'}
          </Text>
          {joined.length === 0 ? (
            <Text style={styles.empty}>Nobody's joined yet — be the first.</Text>
          ) : (
            joined.map((p) => (
              <View key={p.id} style={styles.row}>
                <Text style={styles.name} numberOfLines={1}>{p.username ?? 'Someone'}</Text>
              </View>
            ))
          )}

          <Pressable style={styles.joinLink} onPress={onJoin} hitSlop={8}>
            <Text style={styles.joinLinkText}>Request to join ›</Text>
          </Pressable>
        </ScrollView>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: '#fff', paddingHorizontal: 16, paddingTop: 56 },
  handleRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 },
  title: { fontSize: 18, fontWeight: '800', color: '#111', flex: 1, marginRight: 12 },
  close: { fontSize: 15, color: '#4A90E2', fontWeight: '600' },
  summaryCard: { backgroundColor: '#f8fafc', borderRadius: 16, padding: 14, borderWidth: 1, borderColor: '#e2e8f0' },
  summaryPlace: { fontSize: 16, fontWeight: '800', color: '#0f172a' },
  summaryLine: { fontSize: 14, color: '#334155', marginTop: 4 },
  sectionLabel: {
    ...SUBHEAD,
    marginTop: 20, marginBottom: 6,
  },
  mapWrap: { borderRadius: 12, overflow: 'hidden' },
  row: {
    flexDirection: 'row', alignItems: 'center', paddingVertical: 10,
    borderBottomWidth: 1, borderBottomColor: '#f1f5f9',
  },
  name: { fontSize: 14, fontWeight: '700', color: '#0f172a' },
  empty: { fontSize: 14, color: '#94a3b8' },
  joinLink: { marginTop: 24, alignItems: 'center' },
  joinLinkText: { color: '#4A90E2', fontSize: 16, fontWeight: '700' },
});
