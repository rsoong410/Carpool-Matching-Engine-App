/**
 * A Life360-style draggable bottom sheet. The map fills the screen behind it;
 * this sheet floats over the bottom and snaps between a low "peek" (default,
 * more map) and a higher "expanded" (more content). Built on the built-in
 * Animated + PanResponder — no gesture/animation library, so it adds no
 * dependency to the Expo project.
 *
 * Drag ANYWHERE on the sheet (not just the handle), and scrolling up while
 * collapsed expands it. The trick that makes that reliable without a gesture
 * library: the inner ScrollView's scrolling is DISABLED while collapsed (or
 * whenever the content already fits), so every drag/scroll goes to the sheet's
 * pan → it expands; once expanded with overflowing content, scrolling is on and
 * the pan only takes over a downward drag from the top, which collapses it
 * again. Tapping the handle also toggles.
 *
 * The expanded height is CAPPED TO THE CONTENT: the sheet never grows taller
 * than the handle + its content, so a short list (one or two events) doesn't
 * open onto a big empty void — it "only goes up to the end of the last event."
 */

import { ReactNode, useEffect, useRef, useState } from 'react';
import { Animated, PanResponder, Pressable, ScrollView, StyleSheet, View } from 'react-native';

// Height of the grab area above the scroll content (styles.grab: 10 + 5 + 12).
const HANDLE_H = 27;

export function DraggableSheet({
  expandedTop,
  collapsedTop,
  bottomInset = 20,
  children,
}: {
  // Y (px from the parent's top) of the sheet's top when fully expanded…
  expandedTop: number;
  // …and when collapsed (the default — shows more map).
  collapsedTop: number;
  // Extra scroll space below the content so the last item clears the bottom.
  bottomInset?: number;
  children: ReactNode;
}) {
  // The sheet is laid out at `top: expandedTop` and slid DOWN by `translateY`
  // to collapse. Range = how far it travels between the two snap points.
  const range = Math.max(1, collapsedTop - expandedTop);
  const translateY = useRef(new Animated.Value(range)).current; // default: collapsed
  const settled = useRef(range);
  const [expanded, setExpanded] = useState(false);
  const scrollY = useRef(0);
  // True while a drag is in flight — so a poll-driven content change can't
  // re-place the sheet out from under the gesture (see the effect below).
  const panning = useRef(false);

  // The sheet's laid-out height (= regionHeight - expandedTop) and its content's
  // measured height drive the snap points, so a short list caps the expand.
  const [sheetH, setSheetH] = useState(0);
  const [contentH, setContentH] = useState(0);

  // The collapsed peek stays exactly where it always was (collapsedTop). The
  // EXPANDED height is capped to the content: at least the peek, at most the
  // full sheet, otherwise just tall enough to show everything.
  const maxH = sheetH;
  const peekH = Math.max(0, maxH - range);
  const naturalFull = contentH > 0 ? HANDLE_H + contentH : Number.POSITIVE_INFINITY;
  const expandedHeight = maxH > 0 ? Math.min(maxH, Math.max(peekH, naturalFull)) : 0;
  // Translate (px down from the expanded layout position) for each snap.
  const collapsedTranslate = range;                                  // unchanged peek
  const expandedTranslate = maxH > 0 ? Math.max(0, maxH - expandedHeight) : 0;
  // Only the truly-overflowing case needs an internal scroll; otherwise the
  // sheet owns every vertical drag (peek ↔ content) and never scrolls.
  const canScroll = naturalFull > maxH && maxH > 0;

  // Keep the pan responder (created once) reading CURRENT values, not the ones
  // captured at creation.
  const expandedRef = useRef(expanded); expandedRef.current = expanded;
  const canScrollRef = useRef(canScroll); canScrollRef.current = canScroll;
  const expTransRef = useRef(expandedTranslate); expTransRef.current = expandedTranslate;
  const colTransRef = useRef(collapsedTranslate); colTransRef.current = collapsedTranslate;

  // When the measurements (and thus the snap targets) change, re-place the sheet
  // at its current snap without an animation, so a content change can't leave it
  // floating at a stale offset.
  useEffect(() => {
    // Never yank the sheet mid-drag: the home screen polls every 8s, so content
    // (and thus expandedTranslate) can change WHILE the user is dragging. Resetting
    // the drag base here would make the sheet jump; skip it and let the release's
    // snap() re-read the freshly-capped targets instead.
    if (panning.current) return;
    const to = expanded ? expandedTranslate : collapsedTranslate;
    settled.current = to;
    translateY.setValue(to);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [expandedTranslate, collapsedTranslate]);

  function snap(toExpanded: boolean, velocity = 0) {
    const to = toExpanded ? expTransRef.current : colTransRef.current;
    settled.current = to;
    setExpanded(toExpanded);
    // JS driver (not native): we `setValue` this same value every frame during
    // the drag, and interleaving that with a native-driven spring can glitch.
    Animated.spring(translateY, {
      toValue: to, velocity, useNativeDriver: false, bounciness: 3, speed: 16,
    }).start();
  }

  const pan = useRef(
    PanResponder.create({
      onMoveShouldSetPanResponder: (_, g) => {
        // Ignore taps and mostly-horizontal moves.
        if (Math.abs(g.dy) < 5 || Math.abs(g.dy) < Math.abs(g.dx)) return false;
        // Content fits (no internal scroll): the sheet owns every vertical drag.
        if (!canScrollRef.current) return true;
        // Collapsed: any vertical drag controls the sheet (scroll is disabled).
        if (!expandedRef.current) return true;
        // Expanded with overflow: only take over a downward drag from the very
        // top → collapse; otherwise let the content scroll.
        return scrollY.current <= 0 && g.dy > 0;
      },
      onPanResponderGrant: () => { panning.current = true; },
      onPanResponderMove: (_, g) => {
        const next = Math.min(colTransRef.current, Math.max(expTransRef.current, settled.current + g.dy));
        translateY.setValue(next);
      },
      onPanResponderRelease: (_, g) => {
        const lo = expTransRef.current;
        const hi = colTransRef.current;
        const pos = Math.min(hi, Math.max(lo, settled.current + g.dy));
        // A velocity flick wins; otherwise snap to whichever half it's nearer.
        const toExpanded = g.vy < -0.6 ? true : g.vy > 0.6 ? false : pos < (lo + hi) / 2;
        panning.current = false;
        snap(toExpanded, g.vy);
      },
      onPanResponderTerminate: () => { panning.current = false; },
    }),
  ).current;

  return (
    <Animated.View
      style={[styles.sheet, { top: expandedTop, transform: [{ translateY }] }]}
      onLayout={(e) => setSheetH(e.nativeEvent.layout.height)}
      {...pan.panHandlers}
    >
      <Pressable onPress={() => snap(!expanded)} style={styles.grab}>
        <View style={styles.handle} />
      </Pressable>
      <ScrollView
        style={{ flex: 1 }}
        scrollEnabled={expanded && canScroll}
        onScroll={(e) => { scrollY.current = e.nativeEvent.contentOffset.y; }}
        onContentSizeChange={(_, h) => setContentH(h)}
        scrollEventThrottle={16}
        contentContainerStyle={{ paddingHorizontal: 20, paddingBottom: bottomInset }}
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
      >
        {children}
      </ScrollView>
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  sheet: {
    position: 'absolute', left: 0, right: 0, bottom: 0,
    backgroundColor: '#f7f8fc',
    borderTopLeftRadius: 24, borderTopRightRadius: 24,
    shadowColor: '#1e293b', shadowOpacity: 0.16, shadowRadius: 14,
    shadowOffset: { width: 0, height: -4 }, elevation: 16,
  },
  grab: { alignItems: 'center', paddingTop: 10, paddingBottom: 12 },
  handle: { width: 44, height: 5, borderRadius: 3, backgroundColor: '#cbd5e1' },
});
