/**
 * Map view (Leaflet + OpenStreetMap in a WebView — no Google key needed).
 * The actual Leaflet page (HTML/CSS/JS) lives in ./mapHtml.ts; this file is
 * just the React wrapper — data prep, the WebView, and imperative sync.
 */

import { useContext, useEffect, useMemo, useRef } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { WebView } from 'react-native-webview';

import { buildHtml } from './mapHtml';
import { PeopleContext } from './people';
import { Carpool, Trip } from './types';

export function CarpoolMap({
  trips,
  carpools,
  meId = null,
  selectedId,
  onSelect,
  placeMode = false,
  pendingHome = null,
  onPlace,
  focusToken = null,
  liveDriver = null,
  homeFallback = null,
  photosById = {},
  avatarsById = {},
  height = 360,
  switcherLabel = null,
  onSwitcher,
  zoomAdjust = 0,
  destEmoji,
  recenterInsetBottom = 12,
  recenterSide = 'right',
  dragging = true,
  pinScale = 1,
}: {
  trips: Trip[];
  carpools: Carpool[];
  meId?: string | null;
  selectedId: string | null;
  onSelect: (id: string) => void;
  placeMode?: boolean;
  pendingHome?: { lat: number; lng: number } | null;
  onPlace?: (lat: number, lng: number) => void;
  // "<memberId>:<nonce>" — focus that member's pin; nonce lets repeats re-fire.
  focusToken?: string | null;
  // A driver's live position (rider's confirmed ride only) — updated in place
  // (no page reload) so frequent polling doesn't reset zoom/pan.
  liveDriver?: { lat: number; lng: number } | null;
  // Where to center when there's nothing to plot at all (no events yet) —
  // the account's own saved home, instead of a hardcoded San Francisco default.
  homeFallback?: { lat: number; lng: number } | null;
  // tripId -> raw base64 JPEG (no "data:" prefix), for whichever people on
  // this map we already have a photo for client-side (your own profile photo,
  // a confirmed car-mate's contact photo) — no extra network fetch, since
  // both are already in hand from data fetched elsewhere. Anyone missing here
  // falls back to an initials avatar.
  photosById?: Record<string, string | undefined>;
  // tripId -> chosen avatar emoji, for anyone with no real photo on hand —
  // same lookup shape as photosById, just the fallback tier above initials.
  avatarsById?: Record<string, string | undefined>;
  height?: number;
  // A bottom-left pill button — the caller decides what "switching" means
  // (which event/date this map is showing); this component just renders the
  // label and forwards the tap. Omit `onSwitcher` to hide the control.
  switcherLabel?: string | null;
  onSwitcher?: () => void;
  // Nudge the default fit zoom by this many Leaflet levels (negative = wider).
  zoomAdjust?: number;
  // The event's chosen icon for the destination marker (🏁 flag by default).
  destEmoji?: string;
  // How far above the map's bottom edge to float the recenter button, and
  // which side — the main-screen shell lifts it clear of the bottom sheet and
  // pushes it to the left so it doesn't collide with the floating action stack.
  recenterInsetBottom?: number;
  recenterSide?: 'left' | 'right';
  // Whether the Leaflet map itself can be panned by touch. Off for the small
  // compare-cards in a horizontal swipe carousel, where a pannable map would
  // swallow the sideways swipe on Android (the +/- and recenter buttons still work).
  dragging?: boolean;
  // Person-pin size multiplier — the main screen runs its pins a bit bigger.
  pinScale?: number;
}) {
  const ref = useRef<WebView>(null);
  // The global username -> photo/avatar registry (see ./people.ts). Every
  // trip on this map carries its person's username in `family`, so pins can
  // resolve their look here without each screen hand-plumbing id-keyed
  // lookups. Explicit photosById/avatarsById props still win per trip id —
  // they're the more specific claim (e.g. "You" mapped to the profile photo).
  const people = useContext(PeopleContext);
  const { effectivePhotos, effectiveAvatars } = useMemo(() => {
    const everyTrip: Trip[] = [
      ...trips,
      ...carpools.flatMap((cp) => [cp.driver, ...cp.riders]),
    ];
    const photos: Record<string, string | undefined> = {};
    const avatars: Record<string, string | undefined> = {};
    everyTrip.forEach((t) => {
      const ph = people.photos[t.family];
      const av = people.avatars[t.family];
      if (ph) photos[t.id] = ph;
      if (av) avatars[t.id] = av;
    });
    Object.entries(photosById).forEach(([id, v]) => { if (v) photos[id] = v; });
    Object.entries(avatarsById).forEach(([id, v]) => { if (v) avatars[id] = v; });
    return { effectivePhotos: photos, effectiveAvatars: avatars };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [JSON.stringify({ trips, carpools, photosById, avatarsById }), people]);
  // Rebuild the page only when the underlying data MEANINGFULLY changes —
  // `trips`/`carpools` arrive as freshly-constructed arrays on every parent
  // render (every 8s poll tick, and more), so comparing them by REFERENCE in
  // the dependency list recomputed (and fully reloaded the WebView — a real,
  // not cheap, cost: re-running all of Leaflet's init) far more often than
  // the actual map content ever changed. Comparing a stringified snapshot
  // instead means an unchanged poll result is a no-op.
  // (NOT liveDriver — that's synced in place so polling stays smooth.)
  const dataKey = JSON.stringify({ trips, carpools, meId, homeFallback, zoomAdjust, destEmoji, dragging, pinScale, photosById: effectivePhotos, avatarsById: effectiveAvatars });
  const html = useMemo(
    () => buildHtml(trips, carpools, meId, liveDriver, homeFallback, effectivePhotos, effectiveAvatars, zoomAdjust, destEmoji, dragging, pinScale),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [dataKey],
  );

  // Push all imperative state (selection, place mode, pending pin, live driver
  // position) into the page. Called on every relevant change and after each
  // (re)load.
  const syncWebView = () => {
    const sel = selectedId
      ? `window.highlightRoute && window.highlightRoute(${JSON.stringify(selectedId)});`
      : `window.showAllRoutes && window.showAllRoutes();`;
    const place = `window.setPlaceMode && window.setPlaceMode(${placeMode});`;
    const pending = pendingHome
      ? `window.setPending && window.setPending(${pendingHome.lat}, ${pendingHome.lng});`
      : `window.setPending && window.setPending(null);`;
    const live = `window.setLiveDriver && window.setLiveDriver(${JSON.stringify(liveDriver)});`;
    ref.current?.injectJavaScript(`${sel} ${place} ${pending} ${live} true;`);
  };

  useEffect(syncWebView, [selectedId, placeMode, pendingHome, liveDriver]);

  // Focus a specific member's pin when asked (token changes on each request).
  useEffect(() => {
    if (!focusToken) return;
    const id = focusToken.split(':')[0];
    ref.current?.injectJavaScript(`window.focusMember && window.focusMember(${JSON.stringify(id)}); true;`);
  }, [focusToken]);

  return (
    <View style={[styles.wrap, { height }]}>
      <WebView
        // Force a real remount (not just a `source` prop diff) whenever the
        // underlying data changes. Relying on the WebView to notice `source`
        // changed and reload itself is unreliable while it's not actually
        // visible on screen (e.g. sitting behind an open detail modal) —
        // the update can silently get dropped until something else brings
        // the view back into focus, which read as "the main map only shows
        // the route after I open and close the detail sheet." A `key` tied
        // to the same data snapshot as `html` sidesteps that entirely.
        key={dataKey}
        ref={ref}
        originWhitelist={['*']}
        source={{ html }}
        style={styles.map}
        javaScriptEnabled
        domStorageEnabled
        onLoadEnd={() => {
          syncWebView();
          // Belt-and-suspenders alongside the in-page setTimeout(fitDefault, 150)
          // in buildHtml: force one more re-fit shortly after the native
          // WebView itself reports loaded, in case ITS layout (the actual
          // pixel size RN gave this WebView) was still settling when the
          // page's own JS ran fitDefault the first time — the grey-map bug
          // this guards against only ever showed up right after a layout
          // shift (e.g. accepting a ride adds new status text above the map).
          setTimeout(() => {
            // settleFit (not recenter): re-frame if the native WebView's real
            // pixel size only settled after the page's own JS first ran — but a
            // no-op re-measure if the map is already revealed, so this can't add
            // a second visible zoom after load.
            ref.current?.injectJavaScript('window.settleFit && window.settleFit(); true;');
          }, 200);
        }}
        onMessage={(e) => {
          try {
            const msg = JSON.parse(e.nativeEvent.data);
            if (msg.type === 'select' && typeof msg.id === 'string') onSelect(msg.id);
            else if (msg.type === 'place' && onPlace) onPlace(msg.lat, msg.lng);
            // A JS error inside the Leaflet page (see window.onerror in
            // buildHtml). Log it so a grey/blank map has a traceable cause
            // instead of failing silently.
            else if (msg.type === 'error') console.warn('[CarpoolMap page error]', msg.message);
          } catch {
            // ignore malformed messages
          }
        }}
        onError={(e) => console.warn('[CarpoolMap WebView error]', e.nativeEvent)}
      />
      {/* Zoom +/- as a vertical pair floating on the middle-left edge — always
          available (Leaflet's own zoomControl is off), styled like the app's
          other circular map controls. */}
      <View style={styles.zoomCol} pointerEvents="box-none">
        <Pressable
          style={[styles.zoomBtn, styles.zoomBtnTop]}
          onPress={() => ref.current?.injectJavaScript('window.zoomIn && window.zoomIn(); true;')}
          hitSlop={6}
        >
          <Text style={styles.zoomIcon}>＋</Text>
        </Pressable>
        <Pressable
          style={[styles.zoomBtn, styles.zoomBtnBottom]}
          onPress={() => ref.current?.injectJavaScript('window.zoomOut && window.zoomOut(); true;')}
          hitSlop={6}
        >
          <Text style={styles.zoomIcon}>－</Text>
        </Pressable>
      </View>
      <Pressable
        style={[
          styles.recenter,
          { bottom: recenterInsetBottom },
          recenterSide === 'left' ? { left: 12 } : { right: 12 },
        ]}
        onPress={() => ref.current?.injectJavaScript('window.recenter && window.recenter(); true;')}
        hitSlop={8}
      >
        <Text style={styles.recenterIcon}>◎</Text>
      </Pressable>
      {switcherLabel && (
        // Always shown when there's a label — "what is this map showing"
        // (which event, which date) is useful even with nothing to cycle to.
        // Only interactive (tappable, with a chevron) when `onSwitcher` is
        // actually given something to switch between.
        <Pressable style={styles.switcher} onPress={onSwitcher} disabled={!onSwitcher} hitSlop={6}>
          <Text style={styles.switcherText} numberOfLines={1}>{switcherLabel}{onSwitcher ? ' ›' : ''}</Text>
        </Pressable>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { width: '100%', height: 360 },
  map: { flex: 1 },
  recenter: {
    position: 'absolute',
    width: 40, height: 40, borderRadius: 20, backgroundColor: '#fff',
    alignItems: 'center', justifyContent: 'center',
    borderWidth: 1, borderColor: '#e5e7eb',
    shadowColor: '#000', shadowOpacity: 0.2, shadowRadius: 4, shadowOffset: { width: 0, height: 2 },
    elevation: 4,
  },
  recenterIcon: { fontSize: 22, color: '#4A90E2', lineHeight: 24 },
  // A joined +/- zoom pill on the middle-left edge (vertically centered).
  zoomCol: {
    position: 'absolute', left: 12, top: '50%', marginTop: -45,
    width: 40, borderRadius: 14, backgroundColor: '#fff', overflow: 'hidden',
    borderWidth: 1, borderColor: '#e5e7eb',
    shadowColor: '#000', shadowOpacity: 0.2, shadowRadius: 4, shadowOffset: { width: 0, height: 2 },
    elevation: 4,
  },
  zoomBtn: { width: 40, height: 44, alignItems: 'center', justifyContent: 'center' },
  zoomBtnTop: { borderBottomWidth: 1, borderBottomColor: '#e5e7eb' },
  zoomBtnBottom: {},
  zoomIcon: { fontSize: 20, color: '#4A90E2', fontWeight: '800', lineHeight: 22 },
  switcher: {
    position: 'absolute', left: 12, bottom: 12, maxWidth: '65%',
    paddingHorizontal: 12, paddingVertical: 9, borderRadius: 18, backgroundColor: '#fff',
    borderWidth: 1, borderColor: '#e5e7eb',
    shadowColor: '#000', shadowOpacity: 0.2, shadowRadius: 4, shadowOffset: { width: 0, height: 2 },
    elevation: 4,
  },
  switcherText: { fontSize: 13, color: '#4A90E2', fontWeight: '700' },
});
