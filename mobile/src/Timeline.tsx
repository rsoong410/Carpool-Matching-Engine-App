/**
 * The per-stop ETA list (depart -> pickups -> arrive), with grace ranges —
 * shared by App.tsx's event detail sheet and AddTripForm.tsx's Confirm
 * screen (an invite-redeem preview shows this same shape before the event
 * even exists yet). Pulled into its own file rather than left in App.tsx so
 * AddTripForm can use it without a circular import (App.tsx is
 * AddTripForm's consumer).
 */

import { Pressable, StyleSheet, Text, View } from 'react-native';

import { carpoolColor, hhmmRange, ICON_DEST, ICON_DRIVER, ICON_RIDER } from './theme';
import { StopTime } from './types';

const YOU_COLOR = carpoolColor(0);

const stopIcon = (k: StopTime['kind']) =>
  k === 'depart' ? ICON_DRIVER : k === 'pickup' || k === 'dropoff' ? ICON_RIDER : ICON_DEST;

export function Timeline({
  timeline,
  color = YOU_COLOR,
  reorder,
}: {
  timeline: StopTime[];
  color?: string;
  // When set, an up/down arrow pair renders next to each "pickup" stop, so a
  // driver can reorder pickups right on the itinerary instead of a separate
  // list. Pickup stops are assumed to appear in the same order as the order
  // array that produced this timeline, so `pickupIndex` (0-based, counting
  // only pickup stops) can be handed straight back to the caller's reorder.
  reorder?: { count: number; onMove: (pickupIndex: number, dir: -1 | 1) => void };
}) {
  let pickupIndex = -1;
  return (
    <>
      {timeline.map((s, i) => {
        const isPickup = s.kind === 'pickup';
        if (isPickup) pickupIndex += 1;
        const myPickupIndex = pickupIndex;
        return (
          <View key={i} style={styles.timelineRow}>
            <Text style={[styles.timeCol, { color }]}>{hhmmRange(s.time, s.time_latest)}</Text>
            <Text style={styles.stopCol}>
              {stopIcon(s.kind)} {s.label}
            </Text>
            {reorder && isPickup && (
              <View style={{ flexDirection: 'row', gap: 10 }}>
                <Pressable onPress={() => reorder.onMove(myPickupIndex, -1)} disabled={myPickupIndex === 0} hitSlop={6}>
                  <Text style={[styles.arrow, { opacity: myPickupIndex === 0 ? 0.3 : 1 }]}>▲</Text>
                </Pressable>
                <Pressable
                  onPress={() => reorder.onMove(myPickupIndex, 1)}
                  disabled={myPickupIndex === reorder.count - 1}
                  hitSlop={6}
                >
                  <Text style={[styles.arrow, { opacity: myPickupIndex === reorder.count - 1 ? 0.3 : 1 }]}>▼</Text>
                </Pressable>
              </View>
            )}
          </View>
        );
      })}
    </>
  );
}

const styles = StyleSheet.create({
  timelineRow: { flexDirection: 'row', alignItems: 'center', marginTop: 4 },
  timeCol: { width: 128, fontSize: 13, fontFamily: 'Nunito_700Bold', fontWeight: '700', fontVariant: ['tabular-nums'] },
  stopCol: { flex: 1, fontSize: 14, color: '#222' },
  arrow: { fontSize: 15, color: '#0f172a', paddingHorizontal: 2 },
});
