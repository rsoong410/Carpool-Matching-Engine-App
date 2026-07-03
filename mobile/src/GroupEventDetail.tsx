/**
 * Group event detail — the shared spine (destination, days, windows) plus
 * every participant's own join: origin, whether they could drive, and which
 * leg(s) they're in. No one here has a "role" yet — an algorithm proposes
 * who actually drives once enough people have joined (a later phase); this
 * screen just shows/edits/leaves your own participation.
 */

import { Alert, Modal, Pressable, ScrollView, Share, StyleSheet, Text, View } from 'react-native';

import { hhmm } from './theme';
import { GroupEvent, Participant } from './types';

function participantLine(p: Participant): string {
  const legs = [p.join_outbound ? 'there' : null, p.join_return ? 'back' : null].filter(Boolean).join(' + ');
  const drive = p.can_drive ? ` · could drive (${p.seats} seat${p.seats === 1 ? '' : 's'})` : '';
  return `${legs || 'no legs joined'}${drive}`;
}

export function GroupEventDetail({
  event,
  meId,
  onEditMine,
  onLeave,
  onClose,
}: {
  event: GroupEvent;
  meId: string;
  onEditMine: () => void;
  onLeave: () => Promise<void>;
  onClose: () => void;
}) {
  const mine = event.participants.find((p) => p.owner === meId);
  async function share() {
    try {
      await Share.share({
        message: `Join "${event.title ?? event.destination.label ?? 'this ride'}" on Carpool! Open the app, go to Groups, and enter: ${event.invite_code}`,
      });
    } catch { /* dismissed */ }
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
  return (
    <Modal visible animationType="slide" onRequestClose={onClose}>
      <View style={styles.screen}>
        <View style={styles.handleRow}>
          <Text style={styles.title} numberOfLines={1}>{event.title || event.destination.label || 'Group event'}</Text>
          <Pressable onPress={onClose} hitSlop={10}><Text style={styles.close}>Close</Text></Pressable>
        </View>
        <ScrollView contentContainerStyle={{ paddingBottom: 32 }}>
          <View style={styles.summaryCard}>
            <Text style={styles.summaryLine}>🏁 {event.destination.label || 'Destination'}</Text>
            <Text style={styles.summaryLine}>
              Arrive by {hhmm(event.out_arrival_earliest)}–{hhmm(event.out_arrival_latest)}
              {event.days.length > 0 ? ' · repeats' : ' · one-time'}
            </Text>
            {event.two_way && event.ret_pickup_earliest && event.ret_pickup_latest && (
              <Text style={styles.summaryLine}>
                Return leave {hhmm(event.ret_pickup_earliest)}–{hhmm(event.ret_pickup_latest)}
              </Text>
            )}
          </View>

          <View style={styles.mintedBox}>
            <Text style={styles.mintedLabel}>Invite code</Text>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10, marginTop: 4 }}>
              <Text style={styles.mintedCode}>{event.invite_code}</Text>
              <Pressable onPress={share}><Text style={styles.linkText}>Share</Text></Pressable>
            </View>
          </View>

          {mine && (
            <View style={{ marginTop: 16 }}>
              <Text style={styles.sectionLabel}>Your participation</Text>
              <Text style={styles.mineLine}>{participantLine(mine)}</Text>
              <View style={{ flexDirection: 'row', gap: 16, marginTop: 8 }}>
                <Pressable onPress={onEditMine}><Text style={styles.linkText}>Edit</Text></Pressable>
                <Pressable onPress={confirmLeave}><Text style={styles.leaveText}>Leave this event</Text></Pressable>
              </View>
            </View>
          )}

          <Text style={styles.sectionLabel}>
            {event.participants.length} participant{event.participants.length === 1 ? '' : 's'}
          </Text>
          {event.participants.map((p) => (
            <View key={p.id} style={styles.row}>
              <Text style={styles.name} numberOfLines={1}>{p.owner === meId ? 'You' : p.username ?? 'Someone'}</Text>
              <Text style={styles.meta} numberOfLines={1}>{participantLine(p)}</Text>
            </View>
          ))}
        </ScrollView>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: '#fff', paddingHorizontal: 16, paddingTop: 56 },
  handleRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 },
  title: { fontSize: 18, fontFamily: 'Nunito_800ExtraBold', fontWeight: '800', color: '#111', flex: 1, marginRight: 12 },
  close: { fontSize: 15, color: '#3B6FF0', fontFamily: 'Nunito_600SemiBold', fontWeight: '600' },
  summaryCard: { backgroundColor: '#f8fafc', borderRadius: 10, padding: 12 },
  summaryLine: { fontSize: 14, color: '#334155', marginTop: 2 },
  mintedBox: { marginTop: 12, backgroundColor: '#eef2ff', borderRadius: 10, padding: 12 },
  mintedLabel: { fontSize: 12, color: '#4338ca', fontFamily: 'Nunito_600SemiBold', fontWeight: '600' },
  mintedCode: { fontSize: 20, letterSpacing: 3, color: '#312e81', fontFamily: 'Nunito_800ExtraBold', fontWeight: '800' },
  linkText: { fontSize: 14, color: '#3B6FF0', fontFamily: 'Nunito_700Bold', fontWeight: '700' },
  leaveText: { fontSize: 14, color: '#dc2626', fontFamily: 'Nunito_700Bold', fontWeight: '700' },
  sectionLabel: {
    fontSize: 12, color: '#94a3b8', fontFamily: 'Nunito_700Bold', fontWeight: '700',
    textTransform: 'uppercase', letterSpacing: 0.5, marginTop: 20, marginBottom: 6,
  },
  mineLine: { fontSize: 14, color: '#0f172a' },
  row: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingVertical: 10,
    borderBottomWidth: 1, borderBottomColor: '#f1f5f9', gap: 10,
  },
  name: { fontSize: 14, fontFamily: 'Nunito_700Bold', fontWeight: '700', color: '#0f172a', flex: 1 },
  meta: { fontSize: 13, color: '#64748b' },
});
