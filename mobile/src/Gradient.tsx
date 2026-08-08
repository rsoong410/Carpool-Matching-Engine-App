/**
 * A tiny dependency-free linear gradient. Expo SDK 56 here has no
 * `expo-linear-gradient` installed, and adding it would mean an install step
 * the user has to run before the app builds — so instead this paints a smooth
 * gradient with a stack of interpolated color bands behind its children.
 *
 * Used sparingly (headers, section titles, the "your action" highlight), so
 * the handful of extra Views per gradient is a non-issue.
 */

import { ReactNode } from 'react';
import { StyleProp, StyleSheet, View, ViewStyle } from 'react-native';

function hexToRgb(h: string): [number, number, number] {
  const n = parseInt(h.replace('#', ''), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}
function mix(a: string, b: string, t: number): string {
  const [r1, g1, b1] = hexToRgb(a);
  const [r2, g2, b2] = hexToRgb(b);
  const r = Math.round(r1 + (r2 - r1) * t);
  const g = Math.round(g1 + (g2 - g1) * t);
  const bl = Math.round(b1 + (b2 - b1) * t);
  return `rgb(${r},${g},${bl})`;
}

export function Gradient({
  colors,
  horizontal = false,
  steps = 24,
  style,
  children,
}: {
  colors: [string, string];          // [start, end]
  horizontal?: boolean;              // false = top→bottom, true = left→right
  steps?: number;
  style?: StyleProp<ViewStyle>;
  children?: ReactNode;
}) {
  const bands = [];
  for (let i = 0; i < steps; i++) {
    bands.push(
      <View
        key={i}
        style={{ flex: 1, backgroundColor: mix(colors[0], colors[1], i / (steps - 1)) }}
      />,
    );
  }
  return (
    <View style={style}>
      <View
        style={[StyleSheet.absoluteFill, { flexDirection: horizontal ? 'row' : 'column' }]}
        pointerEvents="none"
      >
        {bands}
      </View>
      {children}
    </View>
  );
}
