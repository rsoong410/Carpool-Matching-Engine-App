/**
 * The per-stop ETA list (depart -> pickups -> arrive), with grace ranges —
 * shared by App.tsx's event detail sheet and AddTripForm.tsx's Confirm
 * screen (an invite-redeem preview shows this same shape before the event
 * even exists yet). Pulled into its own file rather than left in App.tsx so
 * AddTripForm can use it without a circular import (App.tsx is
 * AddTripForm's consumer).
 */

import { StyleSheet, Text, View } from 'react-native';

import { carpoolColor, hhmmRange, ICON_DEST, ICON_DRIVER, ICON_RIDER } from './theme';
import { StopTime } from './types';

const YOU_COLOR = carpoolColor(0);

const stopIcon = (k: StopTime['kind']) =>
  k === 'depart' ? ICON_DRIVER : k === 'pickup' ? ICON_RIDER : ICON_DEST;

export function Timeline({ timeline, color = YOU_COLOR }: { timeline: StopTime[]; color?: string }) {
  return (
    <>
      {timeline.map((s, i) => (
        <View key={i} style={styles.timelineRow}>
          <Text style={[styles.timeCol, { color }]}>{hhmmRange(s.time, s.time_latest)}</Text>
          <Text style={styles.stopCol}>
            {stopIcon(s.kind)} {s.label}
          </Text>
        </View>
      ))}
    </>
  );
}

const styles = StyleSheet.create({
  timelineRow: { flexDirection: 'row', alignItems: 'center', marginTop: 4 },
  timeCol: { width: 128, fontSize: 13, fontFamily: 'Nunito_700Bold', fontWeight: '700', fontVariant: ['tabular-nums'] },
  stopCol: { flex: 1, fontSize: 14, color: '#222' },
});
