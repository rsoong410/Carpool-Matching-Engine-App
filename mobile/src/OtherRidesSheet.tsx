/**
 * "View other rides" — a half-height sheet of horizontally-swipeable flashcards,
 * one per OTHER carpool on a leg. Each card is that ride's map + itinerary +
 * who's already in it, so you can compare the alternatives and hop into one.
 *
 * The cards are narrower than the screen so the neighbours peek in on either
 * side (a Life360-ish carousel); swipe sideways to move between them, and each
 * card scrolls vertically on its own if its map + timeline run long.
 */

import { Dimensions, Modal, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';

import { CarpoolMap } from './CarpoolMap';
import { Timeline } from './Timeline';
import { hhmm } from './theme';
import { ProposedCar } from './types';

const WIN = Dimensions.get('window');
const SHEET_H = Math.round(WIN.height * 0.62);
const GAP = 12;
const CARD_W = Math.round(WIN.width * 0.78);
// Side padding so a snapped card sits centered with its neighbours peeking.
const SIDE = Math.max(0, Math.round((WIN.width - CARD_W) / 2));
// A DEFINITE card height so each card's inner ScrollView is bounded and can
// actually scroll its overflow (map + timeline) — the chrome above/below the
// carousel (grip + header + paddings) is ≈ 104px of the sheet.
const CARD_H = SHEET_H - 104;

function RideCard({
  car, meId, destEmoji, pinned, onHop,
}: {
  car: ProposedCar;
  meId: string;
  destEmoji?: string;
  pinned: boolean;
  onHop: (() => void) | null;
}) {
  const driver = car.members.find((m) => m.seat_role === 'driver');
  const riders = car.members.filter((m) => m.seat_role === 'rider');
  const driverName = driver?.username ?? 'Someone';
  const cp = car.carpool;
  return (
    <View style={[styles.card, { width: CARD_W }]}>
      <ScrollView style={{ flex: 1 }} showsVerticalScrollIndicator={false} contentContainerStyle={{ padding: 14 }}>
        <Text style={styles.driver} numberOfLines={1}>🚗 {driverName}{pinned ? '  📌' : ''}</Text>
        {car.depart_at && <Text style={styles.depart}>🕒 Leaves at {hhmm(car.depart_at)}</Text>}
        <Text style={styles.people} numberOfLines={2}>
          {riders.length > 0
            ? `👤 Riding along: ${riders.map((r) => (r.owner === meId ? 'You' : r.username ?? 'Someone')).join(', ')}`
            : '👤 No riders yet — a seat is open'}
        </Text>
        {cp && (
          <>
            <View style={styles.map}>
              <CarpoolMap
                trips={[cp.driver, ...cp.riders]}
                carpools={[cp]}
                meId={meId}
                selectedId={null}
                onSelect={() => {}}
                height={150}
                destEmoji={destEmoji}
                // These are compare-cards inside a horizontal swipe carousel —
                // a pannable map would swallow the sideways swipe on Android, so
                // freeze the map (zoom/recenter buttons still work).
                dragging={false}
              />
            </View>
            {cp.estimated_arrival && (
              <Text style={styles.eta}>
                ETA {hhmm(cp.estimated_arrival)}
                {cp.total_detour_minutes != null ? ` · +${Math.round(cp.total_detour_minutes)} min detour` : ''}
              </Text>
            )}
            <Timeline timeline={cp.timeline} destEmoji={destEmoji} />
          </>
        )}
        {onHop && !pinned && (
          <Pressable onPress={onHop} style={styles.hopBtn}>
            <Text style={styles.hopBtnText}>Ride with them ›</Text>
          </Pressable>
        )}
        {pinned && <Text style={styles.pinnedNote}>📌 You chose this car</Text>}
      </ScrollView>
    </View>
  );
}

export function OtherRidesSheet({
  visible,
  legTitle,
  cars,
  meId,
  destEmoji,
  pinnedDriverOwner = null,
  onHop = null,
  onClose,
}: {
  visible: boolean;
  legTitle: string;
  cars: ProposedCar[];
  meId: string;
  destEmoji?: string;
  pinnedDriverOwner?: string | null;
  onHop?: ((driverOwner: string) => void) | null;
  onClose: () => void;
}) {
  return (
    <Modal visible={visible} transparent animationType="slide" onRequestClose={onClose}>
      <Pressable style={styles.backdrop} onPress={onClose} />
      <View style={styles.sheet}>
        <View style={styles.grip} />
        <View style={styles.headerRow}>
          <View style={{ flex: 1 }}>
            <Text style={styles.title}>Other rides</Text>
            <Text style={styles.subtitle}>{legTitle} · swipe to compare</Text>
          </View>
          <Pressable onPress={onClose} hitSlop={10}><Text style={styles.close}>Done</Text></Pressable>
        </View>
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          snapToInterval={CARD_W + GAP}
          snapToAlignment="start"
          decelerationRate="fast"
          contentContainerStyle={{ paddingHorizontal: SIDE }}
        >
          {cars.map((car, i) => (
            <View key={car.id} style={{ marginRight: i < cars.length - 1 ? GAP : 0 }}>
              <RideCard
                car={car}
                meId={meId}
                destEmoji={destEmoji}
                pinned={pinnedDriverOwner === car.driver_owner}
                onHop={onHop ? () => onHop(car.driver_owner) : null}
              />
            </View>
          ))}
        </ScrollView>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: { flex: 1, backgroundColor: 'rgba(15,23,42,0.4)' },
  sheet: {
    height: SHEET_H, backgroundColor: '#f7f8fc',
    borderTopLeftRadius: 24, borderTopRightRadius: 24,
    paddingTop: 10, paddingBottom: 16,
    shadowColor: '#1e293b', shadowOpacity: 0.16, shadowRadius: 14, shadowOffset: { width: 0, height: -4 }, elevation: 16,
  },
  grip: { alignSelf: 'center', width: 44, height: 5, borderRadius: 3, backgroundColor: '#cbd5e1', marginBottom: 12 },
  headerRow: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: 20, marginBottom: 12 },
  title: { fontSize: 20, color: '#0f172a', fontWeight: '800' },
  subtitle: { fontSize: 13, color: '#4A90E2', fontWeight: '700', marginTop: 1 },
  close: { fontSize: 15, color: '#4A90E2', fontWeight: '700' },
  card: {
    height: CARD_H,
    backgroundColor: '#fff', borderRadius: 18, overflow: 'hidden',
    borderWidth: 1, borderColor: '#e2e8f0',
    shadowColor: '#1e293b', shadowOpacity: 0.06, shadowRadius: 10, shadowOffset: { width: 0, height: 3 }, elevation: 3,
  },
  driver: { fontSize: 16, color: '#0f172a', fontWeight: '800' },
  depart: {
    alignSelf: 'flex-start', fontSize: 12, color: '#2F6FD6', backgroundColor: '#eff6ff',
    borderRadius: 8, paddingHorizontal: 8, paddingVertical: 3, marginTop: 6,
    fontWeight: '700',
  },
  people: { fontSize: 13, color: '#334155', marginTop: 8, lineHeight: 18 },
  map: { marginTop: 10, borderRadius: 10, overflow: 'hidden' },
  eta: { fontSize: 13, color: '#0f172a', fontWeight: '700', marginTop: 8 },
  hopBtn: { marginTop: 12, backgroundColor: '#e6effc', borderRadius: 12, paddingVertical: 12, alignItems: 'center' },
  hopBtnText: { fontSize: 14, color: '#2F6FD6', fontWeight: '700' },
  pinnedNote: { fontSize: 13, color: '#4A90E2', fontWeight: '700', marginTop: 12, textAlign: 'center' },
});
