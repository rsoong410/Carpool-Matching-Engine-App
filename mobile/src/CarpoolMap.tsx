/**
 * Map view (Leaflet + OpenStreetMap in a WebView — no Google key needed).
 *
 * Visual language (see theme.ts): COLOR lives on the ROUTE LINE (which
 * carpool), not on person pins — every pin (photo, avatar emoji, or
 * initials) gets a plain white ring, blue only for "you," so which carpool
 * someone's in reads from the line/leader-dot they're connected to.
 *   🚗 driver, 👤 rider, 🏁 destination.
 *
 * Interaction:
 *   - tapping a route line tells React Native to focus that carpool
 *     (via postMessage -> onSelect),
 *   - when `selectedId` changes, we inject a JS call to highlight that route and
 *     dim the others — no full page reload, so it stays smooth.
 *
 * Route lines follow the real OSRM road geometry (`route_geometry`) when the
 * backend supplies it, falling back to straight segments between stops otherwise.
 */

import { useContext, useEffect, useMemo, useRef } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { WebView } from 'react-native-webview';

import { PeopleContext } from './people';
import {
  CARPOOL_COLORS,
  DESTINATION,
  ICON_DEST,
  ICON_DRIVER,
  ICON_RIDER,
  PREVIEW_ROUTE,
  UNASSIGNED_DRIVER,
  UNCONFIRMED_ROUTE,
  UNMATCHED_RIDER,
} from './theme';
import { Carpool, Trip } from './types';
import { LEAFLET_CSS, LEAFLET_JS } from './vendor/leafletAssets';

function buildHtml(
  trips: Trip[],
  carpools: Carpool[],
  meId: string | null,
  pending: Carpool[],
  liveDriver: { lat: number; lng: number } | null,
  soloRoutes: { trip: Trip; geometry: [number, number][] | null }[],
  homeFallback: { lat: number; lng: number } | null,
  unconfirmedCarpools: Carpool[],
  photosById: Record<string, string | undefined>,
  previewRoutes: { trip: Trip; geometry: [number, number][] | null }[],
  previewCarpools: Carpool[],
  avatarsById: Record<string, string | undefined>,
): string {
  const data = JSON.stringify({
    trips,
    carpools,
    pending,
    meId,
    liveDriver,
    soloRoutes,
    homeFallback,
    unconfirmedCarpools,
    photos: photosById,
    avatars: avatarsById,
    previewRoutes,
    previewCarpools,
    colors: CARPOOL_COLORS,
    palette: {
      driver: UNASSIGNED_DRIVER,
      rider: UNMATCHED_RIDER,
      dest: DESTINATION,
      unconfirmed: UNCONFIRMED_ROUTE,
      preview: PREVIEW_ROUTE,
    },
    icons: { driver: ICON_DRIVER, rider: ICON_RIDER, dest: ICON_DEST },
    // `</script>` inside any embedded string (a family name, a destination
    // label someone typed) would otherwise close this script block early,
    // letting the rest of it fall through as raw, executable page HTML —
    // escaping the closing tag's slash keeps it as inert JSON text instead.
  }).replace(/<\/script/gi, '<\\/script');

  return `<!DOCTYPE html>
<html>
<head>
  <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0" />
  <style>${LEAFLET_CSS}</style>
  <style>
    html, body, #map { height: 100%; margin: 0; padding: 0; }
    /* Start hidden and fade in only once the map has a real (non-zero) size
       and has been fit to its content. The WebView can hand Leaflet a 0x0
       container at init, so markers briefly project to pixel (0,0) — the top-
       left corner — and then visibly slide to their real spots once the size
       settles. Hiding until it's laid out means the map just appears in place
       instead of sliding in from the corner. */
    #map { opacity: 0; transition: opacity 0.12s ease-out; }
    #map.ready { opacity: 1; }
    /* Non-person icons (destination flag, home, live driver) — unchanged
       solid-fill circle. */
    .badge {
      width: 24px; height: 24px; border-radius: 50%;
      border: 2px solid #fff; box-shadow: 0 1px 4px rgba(0,0,0,.45);
      display: flex; align-items: center; justify-content: center; font-size: 13px;
    }
    /* Life360-style person pin: a small circular avatar (photo, emoji, or
       initials, in that priority) with a thin, plain white ring — same for
       everyone, including "you" — and a short tail pointing straight down
       at the actual coordinate — the circle floats just above its point
       instead of sitting dead-centered on it, which also means two
       close-together people's circles overlap less. Which carpool/status a
       pin belongs to reads from the route line it's connected to (and the
       small leader-line dot), not the ring — every pin's ring is the same
       neutral white so a busy map doesn't turn into a wall of color-coded
       circles. */
    .pin-wrap { display: flex; flex-direction: column; align-items: center; }
    .pin-circle {
      box-sizing: border-box; border-radius: 50%; overflow: hidden;
      display: flex; align-items: center; justify-content: center;
      font-weight: 800; color: #fff; background: #9ca3af;
      box-shadow: 0 1px 4px rgba(0,0,0,.4);
      background-size: cover; background-position: center;
    }
    .pin-tail { width: 0; height: 0; margin-top: -1px; }
    /* "You" is only distinguished by being a touch bigger (see the size
       variable in personBadge) — no separate ring color. */
    .pin-wrap.me .pin-circle { box-shadow: 0 1px 5px rgba(0,0,0,.5); }
    .leaflet-popup-content { font: 13px -apple-system, Roboto, sans-serif; }
    /* Life360-style callout: a small pill that points back at its marker
       with a triangle, offset further away so it has room to breathe
       instead of crowding the badge underneath it. */
    .leaflet-tooltip.tip {
      font-weight: 700; padding: 3px 8px; border: none; border-radius: 6px;
      font-size: 12px;
    }
    .tip.you  { background: #065f46; color: #fff; }
    .leaflet-tooltip-top.tip.you::before    { border-top-color: #065f46; }
    .leaflet-tooltip-bottom.tip.you::before { border-bottom-color: #065f46; }
    .leaflet-tooltip-left.tip.you::before   { border-left-color: #065f46; }
    .leaflet-tooltip-right.tip.you::before  { border-right-color: #065f46; }
    .tip.time { background: #fff; color: #111; box-shadow: 0 1px 3px rgba(0,0,0,.3); }
  </style>
</head>
<body>
  <div id="map"></div>
  <script>${LEAFLET_JS}</script>
  <script>
    const D = ${data};
    // Explicit +/- buttons (pinch-to-zoom alone is unreliable inside a small
    // WebView embedded in a scrolling list — the outer ScrollView can hijack
    // the gesture), so there's always a discoverable way to zoom in on two
    // close-together pins.
    const map = L.map('map', { zoomControl: true });
    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19, attribution: '&copy; OpenStreetMap',
    }).addTo(map);
    // Give the map a valid view IMMEDIATELY, before any marker/route rendering
    // runs. A Leaflet map with no view set renders only its controls over a
    // bare grey background and never requests tiles. All the fitBounds/setView
    // calls that would normally set the view live at the very END of this
    // script (fitDefault) — so if ANY rendering step in between throws, that
    // final fit never runs and the map is left permanently grey. Seeding a
    // safe view here means tiles always load; fitDefault just refines it.
    (function () {
      var c = D.homeFallback ? [D.homeFallback.lat, D.homeFallback.lng]
        : (D.trips && D.trips[0] ? [D.trips[0].origin.lat, D.trips[0].origin.lng] : [37.78, -122.41]);
      map.setView(c, 13);
    })();
    // The embedded WebView can hand Leaflet its real pixel size a moment AFTER
    // the map initializes (React Native lays out the WebView around the same
    // time this page loads, and remounts it wholesale whenever the data
    // changes — e.g. the instant a ride is accepted). If Leaflet measured a
    // 0x0 container at init and nothing ever re-measures it, the map paints
    // only its controls over a bare grey background and never requests tiles.
    // Watch the container for any size change and re-measure each time, plus a
    // few timed retries as a backstop for platforms without ResizeObserver.
    // Re-measure WITHOUT animating (animate/pan:false) — an animated
    // invalidateSize pan is itself part of what made everything visibly slide.
    // Once the container actually has a size, reveal the map (see the #map
    // opacity CSS) so it appears already laid out instead of sliding in.
    function remeasure() {
      map.invalidateSize({ animate: false, pan: false });
      var el = document.getElementById('map');
      if (el && map.getSize().x > 0) el.classList.add('ready');
    }
    try {
      if (window.ResizeObserver) {
        var ro = new ResizeObserver(function () { remeasure(); });
        ro.observe(document.getElementById('map'));
      }
    } catch (e) { /* ResizeObserver unavailable — the timed retries below cover it */ }
    // Re-run the FULL fit (not just remeasure) on each retry: if the very
    // first fitDefault at script end ran while the container was still 0x0,
    // its fitBounds framed against a zero size and would reveal at the wrong
    // zoom. window.recenter === fitDefault (defined synchronously below, so
    // it exists by the time any of these fire); it re-measures, re-frames,
    // and reveals once there's a real size.
    [50, 200, 500, 1000].forEach(function (ms) {
      setTimeout(function () { (window.recenter || remeasure)(); }, ms);
    });
    // Surface any uncaught error in this page back to React Native (logged in
    // the JS console there) instead of it silently halting the script and
    // leaving a grey map with no explanation.
    window.onerror = function (msg, src, line, col) {
      if (window.ReactNativeWebView) {
        window.ReactNativeWebView.postMessage(JSON.stringify({ type: 'error', message: String(msg) + ' @' + line + ':' + col }));
      }
      return false;
    };

    const hhmm = function (s) {
      var h = parseInt(s.substring(11, 13), 10);
      var ap = h < 12 ? 'AM' : 'PM';
      var h12 = ((h + 11) % 12) + 1;
      return h12 + ':' + s.substring(14, 16) + ' ' + ap;
    };
    // Non-person markers only now (destination flag, home, dropped-pin) —
    // people use personBadge() below.
    function badge(color, emoji) {
      const size = 22;
      const half = size / 2;
      return L.divIcon({
        html: '<div class="badge" style="background:' + color + '">' + emoji + '</div>',
        className: '', iconSize: [size, size], iconAnchor: [half, half], popupAnchor: [0, -half - 2],
      });
    }
    // A Life360-style person pin: a small circular avatar — the real photo
    // when we have one (your own profile photo, or a confirmed car-mate's
    // contact photo; both already in hand client-side, no extra fetch), else
    // their chosen avatar emoji, else initials — always a thin, plain white
    // ring (including "you" — no special color there either, just a
    // slightly bigger circle), with a short tail pointing at the exact
    // coordinate so the circle can float just above its point instead of
    // sitting directly on top of it. Which carpool/status this pin belongs
    // to reads from the route line, not the ring — see the CSS comment above.
    function personBadge(isMe, photoB64, avatarEmoji, initial) {
      const size = isMe ? 28 : 22;
      const tailH = 6;
      const ringColor = '#fff';
      const ringW = 1.5;
      // Both photoB64 and avatarEmoji are user-controlled profile fields that
      // land in raw divIcon HTML (a style attribute and an element's text) --
      // esc() them, or a crafted value (e.g. an avatar_emoji of
      // "img src=x onerror=..." markup, or a photo string with a stray quote)
      // would inject handlers into every viewer's map WebView. initial is
      // already escaped by the caller. esc(null/undefined) returns '' so the
      // photo/avatar/initial fallback order is preserved.
      const fill = photoB64
        ? 'background-image:url(data:image/jpeg;base64,' + esc(photoB64) + ');'
        : avatarEmoji
        ? 'background:#f1f5f9;'
        : 'background:#9ca3af;';
      const inner = photoB64 ? '' : (esc(avatarEmoji) || initial || '?');
      const html =
        '<div class="pin-wrap' + (isMe ? ' me' : '') + '">'
        + '<div class="pin-circle" style="width:' + size + 'px;height:' + size + 'px;'
        + 'border:' + ringW + 'px solid ' + ringColor + ';' + fill
        + 'font-size:' + Math.round(size * 0.5) + 'px">' + inner + '</div>'
        + '<div class="pin-tail" style="border-left:5px solid transparent;border-right:5px solid transparent;'
        + 'border-top:' + tailH + 'px solid ' + ringColor + '"></div>'
        + '</div>';
      const totalH = size + tailH;
      return L.divIcon({
        html: html, className: '', iconSize: [size, totalH], iconAnchor: [size / 2, totalH], popupAnchor: [0, -totalH - 2],
      });
    }
    const TIP_OFFSET = 22;   // further from the badge than the old 18px — room for a real pointer
    function tipOpts(direction, cls) {
      const off = direction === 'left' ? [-TIP_OFFSET, 0]
        : direction === 'right' ? [TIP_OFFSET, 0]
        : direction === 'bottom' ? [0, TIP_OFFSET] : [0, -TIP_OFFSET];
      return { permanent: true, direction: direction, offset: off, className: 'tip ' + cls };
    }
    function post(id) {
      if (window.ReactNativeWebView) {
        window.ReactNativeWebView.postMessage(JSON.stringify({ type: 'select', id: id }));
      }
    }
    // Leaflet's bindPopup/bindTooltip render string content as raw HTML —
    // every place below that concatenates a user-controlled field (a
    // display name, a destination label someone typed) into one of those
    // strings MUST escape it first, or a crafted name/label could inject
    // arbitrary markup/script into this page.
    function esc(s) {
      return String(s == null ? '' : s)
        .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    }

    // tripId -> { color, cid } for everyone who got matched.
    const membership = {};
    D.carpools.forEach(function (cp, i) {
      const c = D.colors[i % D.colors.length];
      membership[cp.driver.id] = { color: c, cid: cp.driver.id };
      cp.riders.forEach(function (r) { membership[r.id] = { color: c, cid: cp.driver.id }; });
    });
    // A real carpool object that isn't confirmed yet (e.g. your own pending
    // ask) — same shape as a confirmed carpool, but always the "unconfirmed"
    // amber, never a carpool-color-palette slot (that palette means "matched").
    (D.unconfirmedCarpools || []).forEach(function (cp) {
      membership[cp.driver.id] = { color: D.palette.unconfirmed, cid: cp.driver.id };
      cp.riders.forEach(function (r) { membership[r.id] = { color: D.palette.unconfirmed, cid: cp.driver.id }; });
    });
    // A real, already-computed multi-stop carpool that's a settled fact (an
    // invite preview's driver + their already-confirmed riders) — green,
    // like previewRoutes, but with the full route through every stop rather
    // than a plain two-point line.
    (D.previewCarpools || []).forEach(function (cp) {
      membership[cp.driver.id] = { color: D.palette.preview, cid: cp.driver.id };
      cp.riders.forEach(function (r) { membership[r.id] = { color: D.palette.preview, cid: cp.driver.id }; });
    });

    const groups = {};   // cid -> { line, markers: [] }   (dimmable)
    const markerById = {};       // tripId -> marker (to label with times later)
    const destMarkerByKey = {};  // "lat,lng" -> destination marker
    const allPoints = [];    // every marker (incl. far, unmatched ones)
    const routePoints = [];  // only points on a carpool route -> tighter zoom
    const markerObstacles = [];  // every person/destination marker — labels must avoid these too, not just each other
    function groupFor(cid) {
      if (!groups[cid]) groups[cid] = { line: null, markers: [] };
      return groups[cid];
    }

    // Fan out markers that sit at (nearly) the same spot, so a driver and a
    // rider with very close homes don't hide each other under one pin. Each
    // fanned-out pin gets a leader line back to its true coordinate (see the
    // marker loop below) so the offset doesn't read as "wrong location."
    const coordCounts = {};
    function spread(lat, lng) {
      const key = lat.toFixed(4) + ',' + lng.toFixed(4);
      const n = coordCounts[key] || 0;
      coordCounts[key] = n + 1;
      if (n === 0) return [lat, lng];
      const angle = (n - 1) * (Math.PI / 3);   // 60° apart around the point
      const r = 0.00045 * Math.ceil(n / 6);    // ~50 m per ring
      return [lat + r * Math.cos(angle), lng + r * Math.sin(angle)];
    }

    // Permanent labels are queued (not bound immediately) so they can be
    // placed ONCE the map's actual on-screen layout is known — two stops can
    // be geographically distinct (so the lat/lng-based spread() above never
    // sees them as colliding) yet still land within a few screen pixels of
    // each other depending on zoom, which is what actually causes labels to
    // stack illegibly. Keyed so a later queueLabel for the same marker
    // (e.g. the carpool loop upgrading the family loop's plain "You") simply
    // replaces the earlier one instead of placing both.
    const tipQueue = {};
    function queueLabel(key, mk, text, direction, cls) {
      if (mk) tipQueue[key] = { mk: mk, text: text, direction: direction, cls: cls };
    }
    const TIP_DIRS = ['left', 'right', 'bottom', 'top'];
    function tipRect(pt, dir, w, h) {
      if (dir === 'left') return { x: pt.x - TIP_OFFSET - w, y: pt.y - h / 2, w: w, h: h };
      if (dir === 'right') return { x: pt.x + TIP_OFFSET, y: pt.y - h / 2, w: w, h: h };
      if (dir === 'top') return { x: pt.x - w / 2, y: pt.y - TIP_OFFSET - h, w: w, h: h };
      return { x: pt.x - w / 2, y: pt.y + TIP_OFFSET, w: w, h: h };   // bottom
    }
    function rectsOverlap(a, b) {
      return a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
    }
    // Greedily place every queued label, preferring its natural direction but
    // rotating to whichever of the 4 sides doesn't collide with an
    // already-placed label's box OR another marker's pin — the same "point
    // at the right thing, don't crowd it" idea Life360 uses for its own map
    // callouts.
    const OBSTACLE_HALF = 16;   // approx. half-width of a pin (badge + ring), in px
    function placeTooltips() {
      const placed = markerObstacles.map(function (mk) {
        const p = map.latLngToContainerPoint(mk.getLatLng());
        return { x: p.x - OBSTACLE_HALF, y: p.y - OBSTACLE_HALF, w: OBSTACLE_HALF * 2, h: OBSTACLE_HALF * 2 };
      });
      Object.keys(tipQueue).forEach(function (key) {
        const item = tipQueue[key];
        const pt = map.latLngToContainerPoint(item.mk.getLatLng());
        const w = item.text.length * 6.5 + 18;
        const h = 22;
        const order = [item.direction].concat(TIP_DIRS.filter(function (d) { return d !== item.direction; }));
        let chosen = order[order.length - 1];
        let rect = tipRect(pt, chosen, w, h);
        for (let i = 0; i < order.length; i++) {
          const r = tipRect(pt, order[i], w, h);
          if (!placed.some(function (p) { return rectsOverlap(r, p); })) {
            chosen = order[i]; rect = r; break;
          }
        }
        placed.push(rect);
        item.mk.bindTooltip(item.text, tipOpts(chosen, item.cls));
      });
    }

    // Family origin markers.
    D.trips.forEach(function (t) {
      const m = membership[t.id];
      const isMe = D.meId && t.id === D.meId;
      const color = m ? m.color : (t.role === 'driver' ? D.palette.driver : D.palette.rider);
      const emoji = t.role === 'driver' ? D.icons.driver : D.icons.rider;
      const who = isMe ? 'You' : esc(t.family);
      const when = t.role === 'driver'
        ? 'Departs ' + hhmm(t.pickup.earliest) + '–' + hhmm(t.pickup.latest)
        : 'Pickup ' + hhmm(t.pickup.earliest) + '–' + hhmm(t.pickup.latest);
      const party = t.role === 'driver'
        ? (t.seats + ' seat' + (t.seats === 1 ? '' : 's') + ' for others')
        : ('party of ' + t.seats);
      const popup = '<b>' + emoji + ' ' + who + '</b><br>' + t.role + ' · ' + party + '<br>' + when
        + '<br>Arrive by ' + hhmm(t.arrival.latest);
      const pos = spread(t.origin.lat, t.origin.lng);
      // A fanned-out badge no longer sits on the true coordinate — draw a thin
      // dashed leader line back to the actual house, with a small dot marking
      // the real spot, so it still reads as "pointing at" the right place
      // instead of just floating nearby with no indication of the offset.
      if (pos[0] !== t.origin.lat || pos[1] !== t.origin.lng) {
        L.polyline([pos, [t.origin.lat, t.origin.lng]], {
          color: color, weight: 1.5, opacity: 0.75, dashArray: '2,4',
        }).addTo(map);
        L.circleMarker([t.origin.lat, t.origin.lng], {
          radius: 3, color: color, fillColor: color, fillOpacity: 1, weight: 1,
        }).addTo(map);
      }
      const photo = D.photos && D.photos[t.id];
      const avatarEmoji = D.avatars && D.avatars[t.id];
      const initial = esc((t.family || '?').charAt(0).toUpperCase());
      // "You" is always added to the map FIRST, so with plain draw-order it
      // sits at the BOTTOM of the marker stack — any other pin drawn at a
      // nearly-identical spot (e.g. a pending rider whose pickup is right on
      // your route) lands on top and hides yours, which read as "my icon
      // doesn't show but everyone else's does." Lift your own marker above the
      // rest so it's never the one buried.
      const mk = L.marker(pos, {
        icon: personBadge(isMe, photo, avatarEmoji, initial),
        zIndexOffset: isMe ? 1000 : 0,
      }).addTo(map).bindPopup(popup);
      markerById[t.id] = mk;
      markerObstacles.push(mk);
      // Queue "You" now; the carpool loop below upgrades it to "You · <time>"
      // by queueing again under the same key (last write for a key wins).
      if (isMe) queueLabel(t.id, mk, 'You', 'bottom', 'you');
      if (m) groupFor(m.cid).markers.push(mk);
      allPoints.push(pos);
    });

    // A trip with no confirmed carpool yet still gets a real route line — the
    // backend's solo_route (actual road geometry, same source as a carpool's
    // route_geometry; straight-line only as its own fallback when no road
    // geometry is available), drawn solid in the same amber used everywhere
    // else for "Unconfirmed" status — so the map's color reads consistently
    // with the rest of the app (green = confirmed, amber = not yet), and
    // "no match yet" never means no route shown at all.
    (D.soloRoutes || []).forEach(function (sr) {
      const t = sr.trip;
      const coords = (sr.geometry && sr.geometry.length)
        ? sr.geometry
        : [[t.origin.lat, t.origin.lng], [t.destination.lat, t.destination.lng]];
      L.polyline(coords, { color: D.palette.unconfirmed, weight: 3, opacity: 0.8 }).addTo(map);
    });

    // A real, settled route preview (e.g. a new event's Confirm/Review
    // screen before it's even been submitted, or an invite-code preview) —
    // same rendering as a solo route, but green: this ISN'T "unmatched,"
    // it's the actual route this specific trip/ride would take.
    (D.previewRoutes || []).forEach(function (pr) {
      const t = pr.trip;
      const coords = (pr.geometry && pr.geometry.length)
        ? pr.geometry
        : [[t.origin.lat, t.origin.lng], [t.destination.lat, t.destination.lng]];
      L.polyline(coords, { color: D.palette.preview, weight: 4, opacity: 0.9 }).addTo(map);
      routePoints.push.apply(routePoints, coords);
    });

    // No event selected (or none exist yet) — nothing else to plot, so show
    // a home marker instead of an empty map. (When there IS a selected
    // trip, its own origin already gets a marker in the loop above — this
    // is only the "nothing to show" fallback.)
    if (D.trips.length === 0 && D.homeFallback) {
      L.marker([D.homeFallback.lat, D.homeFallback.lng], { icon: badge('#3B6FF0', '🏠') })
        .addTo(map).bindTooltip('Home', tipOpts('bottom', 'you'));
      allPoints.push([D.homeFallback.lat, D.homeFallback.lng]);
    }

    // Distinct destination markers (always shown at full strength).
    const seenDest = {};
    D.trips.forEach(function (t) {
      const key = t.destination.lat + ',' + t.destination.lng;
      if (seenDest[key]) return;
      seenDest[key] = true;
      const dmk = L.marker([t.destination.lat, t.destination.lng], { icon: badge(D.palette.dest, D.icons.dest) })
        .addTo(map).bindPopup('<b>' + esc(t.destination.label || 'Destination') + '</b>');
      destMarkerByKey[key] = dmk;
      markerObstacles.push(dmk);
      allPoints.push([t.destination.lat, t.destination.lng]);
    });

    // One route line per carpool; tapping it focuses that carpool.
    // Prefer the real road geometry from the backend; if absent, fall back to
    // straight segments through the stops.
    D.carpools.forEach(function (cp, i) {
      const c = D.colors[i % D.colors.length];
      const straight = [[cp.driver.origin.lat, cp.driver.origin.lng]]
        .concat(cp.riders.map(function (r) { return [r.origin.lat, r.origin.lng]; }))
        .concat([[cp.driver.destination.lat, cp.driver.destination.lng]]);
      const coords = (cp.route_geometry && cp.route_geometry.length) ? cp.route_geometry : straight;
      const line = L.polyline(coords, { color: c, weight: 4, opacity: 0.9 }).addTo(map);
      line.on('click', function () { post(cp.driver.id); });
      groupFor(cp.driver.id).line = line;
      coords.forEach(function (p) { routePoints.push(p); });

      // Permanent time labels on each stop, from the carpool's timeline:
      // depart -> each pickup (in order) -> arrive. Queued, not bound
      // directly — placeTooltips() (called once the map's view is final)
      // picks each one's actual side based on real on-screen collisions.
      const tl = cp.timeline || [];
      if (tl.length) {
        const dIsMe = cp.driver.id === D.meId;
        queueLabel(cp.driver.id, markerById[cp.driver.id], (dIsMe ? 'You · ' : 'Depart ') + hhmm(tl[0].time), 'left', dIsMe ? 'you' : 'time');
        cp.riders.forEach(function (r, idx) {
          if (!tl[idx + 1]) return;
          const rIsMe = r.id === D.meId;
          queueLabel(r.id, markerById[r.id], (rIsMe ? 'You · ' : '') + hhmm(tl[idx + 1].time), rIsMe ? 'bottom' : 'right', rIsMe ? 'you' : 'time');
        });
        const dk = cp.driver.destination.lat + ',' + cp.driver.destination.lng;
        queueLabel('dest:' + dk, destMarkerByKey[dk], 'ETA ' + hhmm(tl[tl.length - 1].time), 'top', 'time');
      }
    });

    // Same route/label rendering as a confirmed carpool, but solid amber —
    // "what your ride would look like" for a still-pending ask, including
    // whichever other riders the driver has already accepted.
    (D.unconfirmedCarpools || []).forEach(function (cp) {
      const straight = [[cp.driver.origin.lat, cp.driver.origin.lng]]
        .concat(cp.riders.map(function (r) { return [r.origin.lat, r.origin.lng]; }))
        .concat([[cp.driver.destination.lat, cp.driver.destination.lng]]);
      const coords = (cp.route_geometry && cp.route_geometry.length) ? cp.route_geometry : straight;
      const line = L.polyline(coords, { color: D.palette.unconfirmed, weight: 4, opacity: 0.9 }).addTo(map);
      line.on('click', function () { post(cp.driver.id); });
      groupFor(cp.driver.id).line = line;
      coords.forEach(function (p) { routePoints.push(p); });

      const tl = cp.timeline || [];
      if (tl.length) {
        const dIsMe = cp.driver.id === D.meId;
        queueLabel(cp.driver.id, markerById[cp.driver.id], (dIsMe ? 'You · ' : 'Depart ') + hhmm(tl[0].time), 'left', dIsMe ? 'you' : 'time');
        cp.riders.forEach(function (r, idx) {
          if (!tl[idx + 1]) return;
          const rIsMe = r.id === D.meId;
          queueLabel(r.id, markerById[r.id], (rIsMe ? 'You · ' : '') + hhmm(tl[idx + 1].time), rIsMe ? 'bottom' : 'right', rIsMe ? 'you' : 'time');
        });
        const dk = cp.driver.destination.lat + ',' + cp.driver.destination.lng;
        queueLabel('dest:' + dk, destMarkerByKey[dk], 'ETA ' + hhmm(tl[tl.length - 1].time), 'top', 'time');
      }
    });

    // Same multi-stop route/label rendering, but green — a settled,
    // already-real carpool (e.g. an invite preview's driver + their
    // already-confirmed riders), not merely "unconfirmed."
    (D.previewCarpools || []).forEach(function (cp) {
      const straight = [[cp.driver.origin.lat, cp.driver.origin.lng]]
        .concat(cp.riders.map(function (r) { return [r.origin.lat, r.origin.lng]; }))
        .concat([[cp.driver.destination.lat, cp.driver.destination.lng]]);
      const coords = (cp.route_geometry && cp.route_geometry.length) ? cp.route_geometry : straight;
      const line = L.polyline(coords, { color: D.palette.preview, weight: 4, opacity: 0.9 }).addTo(map);
      line.on('click', function () { post(cp.driver.id); });
      groupFor(cp.driver.id).line = line;
      coords.forEach(function (p) { routePoints.push(p); });

      const tl = cp.timeline || [];
      if (tl.length) {
        const dIsMe = cp.driver.id === D.meId;
        queueLabel(cp.driver.id, markerById[cp.driver.id], (dIsMe ? 'You · ' : 'Depart ') + hhmm(tl[0].time), 'left', dIsMe ? 'you' : 'time');
        cp.riders.forEach(function (r, idx) {
          if (!tl[idx + 1]) return;
          const rIsMe = r.id === D.meId;
          queueLabel(r.id, markerById[r.id], (rIsMe ? 'You · ' : '') + hhmm(tl[idx + 1].time), rIsMe ? 'bottom' : 'right', rIsMe ? 'you' : 'time');
        });
        const dk = cp.driver.destination.lat + ',' + cp.driver.destination.lng;
        queueLabel('dest:' + dk, destMarkerByKey[dk], 'ETA ' + hhmm(tl[tl.length - 1].time), 'top', 'time');
      }
    });

    // Pending request previews: dashed amber routes + amber "Pending" pins for
    // riders who have asked but aren't confirmed yet.
    const PENDING = '#f59e0b';
    (D.pending || []).forEach(function (cp) {
      const stops = [[cp.driver.origin.lat, cp.driver.origin.lng]]
        .concat(cp.riders.map(function (r) { return [r.origin.lat, r.origin.lng]; }))
        .concat([[cp.driver.destination.lat, cp.driver.destination.lng]]);
      // Prefer the real road path; fall back to straight stop-to-stop segments.
      const coords = (cp.route_geometry && cp.route_geometry.length) ? cp.route_geometry : stops;
      // A white halo underneath the dashed amber line — without it, amber
      // reads poorly against OSM's own yellow/orange road-highlight colors
      // (highway shields, etc.), making a pending preview hard to spot.
      L.polyline(coords, { color: '#fff', weight: 6, opacity: 0.7 }).addTo(map);
      L.polyline(coords, { color: PENDING, weight: 4, opacity: 1, dashArray: '8,6' }).addTo(map);
      cp.riders.forEach(function (r) {
        if (membership[r.id]) return;            // already confirmed elsewhere
        const mk = markerById[r.id];
        if (mk) {
          // Recoloring the badge used to drop the "me" gold ring (badge()
          // was called without isMe), so if YOU were the pending rider being
          // previewed, your own pin silently lost its distinguishing marker.
          const rIsMe = r.id === D.meId;
          const photo = D.photos && D.photos[r.id];
          const avatarEmoji = D.avatars && D.avatars[r.id];
          const initial = esc((r.family || '?').charAt(0).toUpperCase());
          mk.setIcon(personBadge(rIsMe, photo, avatarEmoji, initial));
          queueLabel(r.id, mk, (rIsMe ? 'You · Pending' : 'Pending · ' + esc(r.family)), 'right', rIsMe ? 'you' : 'time');
        }
      });
    });

    // Pending previews are drawn last (above), so their dashed amber line
    // would otherwise bury the CONFIRMED green route underneath it — the ride
    // that's actually happening should read on top. Lift every confirmed
    // carpool line back to the front now that the pending ones are down.
    // Wrapped defensively: bringToFront() reaches into Leaflet's SVG renderer,
    // and if that ever throws (e.g. the path's renderer pane isn't ready in
    // this embedded WebView) it must NOT abort the rest of the script — doing
    // so skipped fitDefault() and left the whole map grey after a ride was
    // confirmed (the confirmed-carpool path is the only one that runs this).
    try {
      D.carpools.forEach(function (cp) {
        const g = groups[cp.driver.id];
        if (g && g.line && g.line.bringToFront) g.line.bringToFront();
      });
    } catch (e) { /* z-order is cosmetic; never let it break the map */ }

    // A driver's live position while en route (updated by RN without a full
    // page reload — see window.setLiveDriver, called from syncWebView).
    let liveMarker = null;
    window.setLiveDriver = function (loc) {
      if (!loc) {
        if (liveMarker) { map.removeLayer(liveMarker); liveMarker = null; }
        return;
      }
      if (liveMarker) { liveMarker.setLatLng([loc.lat, loc.lng]); return; }
      const icon = L.divIcon({
        html: '<div class="badge" style="background:#111827;font-size:15px">🚗</div>',
        className: '', iconSize: [28, 28], iconAnchor: [14, 14],
      });
      liveMarker = L.marker([loc.lat, loc.lng], { icon: icon, zIndexOffset: 1000 })
        .addTo(map).bindPopup('🚗 Driver is here');
    };
    window.setLiveDriver(D.liveDriver);

    // --- highlight / reset, callable from React Native ---------------------
    window.highlightRoute = function (id) {
      Object.keys(groups).forEach(function (cid) {
        const g = groups[cid];
        const on = cid === id;
        if (g.line) g.line.setStyle({ opacity: on ? 1 : 0.12, weight: on ? 6 : 2 });
        g.markers.forEach(function (mk) { mk.setOpacity(on ? 1 : 0.3); });
      });
      const g = groups[id];
      if (g) {
        const pts = g.markers.map(function (mk) { return mk.getLatLng(); });
        if (g.line) g.line.getLatLngs().forEach(function (ll) { pts.push(ll); });
        // Padding large enough to leave room for the permanent labels
        // themselves (not just the pins) — fitBounds only accounts for the
        // marker points, so without this a label near the edge gets clipped
        // by the map's own frame.
        if (pts.length) map.fitBounds(pts, { padding: fitPad() });
      }
      placeTooltips();
    };
    // A FIXED pixel padding (the old approach) eats a much bigger fraction of
    // a short embedded preview map (event/request detail, ~180px tall) than
    // it does of the tall main map at the top of the app — same padding,
    // very different relative zoom-out, which is why detail maps defaulted
    // to looking noticeably more zoomed-out than the main one. Scale it to
    // the map's own on-screen size instead, so the starting zoom reads the
    // same (tight) regardless of how tall this particular map is.
    function fitPad() {
      const sz = map.getSize();
      const p = Math.max(14, Math.min(36, Math.round(Math.min(sz.x, sz.y) * 0.09)));
      return [p, p];
    }
    // Default view: zoom to the carpool routes (the action) when we have them,
    // otherwise to all markers. Excluding far, unmatched pins keeps the
    // matched cluster from being squashed into a corner.
    //
    // map.invalidateSize() first: this WebView gets a brand-new L.map()
    // every time the underlying data changes (see the key={dataKey} remount
    // below) - including the exact moment a ride flips from unconfirmed to
    // confirmed, when the surrounding layout (new ETA/status lines) shifts
    // too. If Leaflet measures the container's size before that layout pass
    // has actually settled, it can compute a zero/stale size, fitBounds
    // then has nothing sane to zoom to, and the map is left showing Leaflet's
    // bare "no tiles requested yet" grey background - permanently, since
    // nothing else ever re-measures it. invalidateSize() forces a fresh
    // measurement right before we use it.
    function fitDefault() {
      remeasure();
      const pts = routePoints.length > 1 ? routePoints : allPoints;
      // animate:false throughout — the whole point is for the final framing to
      // be in place from the first painted frame, not panned/zoomed into view
      // (which read as the map "sliding into position").
      if (pts.length > 1) map.fitBounds(pts, { padding: fitPad(), animate: false });
      else if (pts.length === 1) map.setView(pts[0], 15, { animate: false });
      // No events at all yet (nothing to plot) — center on the account's own
      // saved home instead of a hardcoded San Francisco fallback, so a brand
      // new user in any city sees somewhere meaningful, not a random city.
      else if (D.homeFallback) map.setView([D.homeFallback.lat, D.homeFallback.lng], 13, { animate: false });
      else map.setView([37.78, -122.41], 12, { animate: false });
      placeTooltips();
    }

    window.showAllRoutes = function () {
      Object.keys(groups).forEach(function (cid) {
        const g = groups[cid];
        if (g.line) g.line.setStyle({ opacity: 0.9, weight: 4 });
        g.markers.forEach(function (mk) { mk.setOpacity(1); });
      });
      fitDefault();
    };

    fitDefault();
    window.recenter = fitDefault; // re-fit to current content, called from RN
    // Re-run once more shortly after the page first paints, in case THIS
    // initial fitDefault() above still landed before the container's layout
    // had settled (the same race explained above, just at first load instead
    // of a later remount) — cheap, idempotent, and the only reliable fix
    // short of the RN side polling layout events.
    setTimeout(fitDefault, 150);
    // Safety net for any other zoom change (manual +/- taps) that doesn't go
    // through fitDefault/highlightRoute directly.
    map.on('zoomend', placeTooltips);

    // Center on one carpool member and open their info popup (a "profile").
    window.focusMember = function (id) {
      const mk = markerById[id];
      if (mk) { map.setView(mk.getLatLng(), 15); mk.openPopup(); }
    };

    // --- place mode: tap the map to choose a location (for the add-trip form) ---
    window.__placeMode = false;
    var pendingMarker = null;
    window.setPlaceMode = function (on) { window.__placeMode = !!on; };
    window.setPending = function (lat, lng) {
      if (pendingMarker) { map.removeLayer(pendingMarker); pendingMarker = null; }
      if (lat === null || lat === undefined) return;
      pendingMarker = L.marker([lat, lng], { icon: badge('#ef4444', '🏠') })
        .addTo(map).bindPopup('New home');
      map.setView([lat, lng]);
    };
    map.on('click', function (e) {
      if (window.__placeMode && window.ReactNativeWebView) {
        window.ReactNativeWebView.postMessage(
          JSON.stringify({ type: 'place', lat: e.latlng.lat, lng: e.latlng.lng })
        );
      }
    });
  </script>
</body>
</html>`;
}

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
  pendingCarpools = [],
  liveDriver = null,
  soloRoutes = [],
  homeFallback = null,
  unconfirmedCarpools = [],
  photosById = {},
  previewRoutes = [],
  previewCarpools = [],
  avatarsById = {},
  height = 360,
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
  pendingCarpools?: Carpool[];
  // A driver's live position (rider's confirmed ride only) — updated in place
  // (no page reload) so frequent polling doesn't reset zoom/pan.
  liveDriver?: { lat: number; lng: number } | null;
  // A trip with no confirmed carpool still gets a real route line — pass its
  // backend-computed `solo_route` geometry here (null geometry falls back to
  // a straight line, still solid, never dashed).
  soloRoutes?: { trip: Trip; geometry: [number, number][] | null }[];
  // Where to center when there's nothing to plot at all (no events yet) —
  // the account's own saved home, instead of a hardcoded San Francisco default.
  homeFallback?: { lat: number; lng: number } | null;
  // A real carpool object (driver + riders) that ISN'T confirmed yet — e.g.
  // your own tentative pending ask, including the driver's other already-
  // accepted riders. Drawn solid amber (unconfirmed), never the carpool-color
  // palette, so it never reads as "confirmed" on the map.
  unconfirmedCarpools?: Carpool[];
  // tripId -> raw base64 JPEG (no "data:" prefix), for whichever people on
  // this map we already have a photo for client-side (your own profile photo,
  // a confirmed car-mate's contact photo) — no extra network fetch, since
  // both are already in hand from data fetched elsewhere. Anyone missing here
  // falls back to an initials avatar.
  photosById?: Record<string, string | undefined>;
  // A settled/real single-trip route to draw in green — distinct from
  // soloRoutes' amber "unmatched" meaning. For a not-yet-submitted new
  // event's own review screen (no full Carpool object exists yet, just an
  // origin/destination pair).
  previewRoutes?: { trip: Trip; geometry: [number, number][] | null }[];
  // Like previewRoutes, but a full multi-stop Carpool (driver + real
  // riders) — e.g. an invite preview's driver + their already-confirmed
  // riders. Green, with the real route threading through every stop.
  previewCarpools?: Carpool[];
  // tripId -> chosen avatar emoji, for anyone with no real photo on hand —
  // same lookup shape as photosById, just the fallback tier above initials.
  avatarsById?: Record<string, string | undefined>;
  height?: number;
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
      ...[...carpools, ...pendingCarpools, ...unconfirmedCarpools, ...previewCarpools]
        .flatMap((cp) => [cp.driver, ...cp.riders]),
      ...soloRoutes.map((s) => s.trip),
      ...previewRoutes.map((p) => p.trip),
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
  }, [JSON.stringify({ trips, carpools, pendingCarpools, unconfirmedCarpools, previewCarpools, soloRoutes, previewRoutes, photosById, avatarsById }), people]);
  // Rebuild the page only when the underlying data MEANINGFULLY changes —
  // `trips`/`carpools`/`soloRoutes` arrive as freshly-constructed arrays on
  // every parent render (every 8s poll tick, and more), so comparing them by
  // REFERENCE in the dependency list recomputed (and fully reloaded the
  // WebView — a real, not cheap, cost: re-running all of Leaflet's init)
  // far more often than the actual map content ever changed. Comparing a
  // stringified snapshot instead means an unchanged poll result is a no-op.
  // (NOT liveDriver — that's synced in place so polling stays smooth.)
  const dataKey = JSON.stringify({ trips, carpools, meId, pendingCarpools, soloRoutes, homeFallback, unconfirmedCarpools, photosById: effectivePhotos, previewRoutes, previewCarpools, avatarsById: effectiveAvatars });
  const html = useMemo(
    () => buildHtml(trips, carpools, meId, pendingCarpools, liveDriver, soloRoutes, homeFallback, unconfirmedCarpools, effectivePhotos, previewRoutes, previewCarpools, effectiveAvatars),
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
            ref.current?.injectJavaScript('window.recenter && window.recenter(); true;');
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
      <Pressable
        style={styles.recenter}
        onPress={() => ref.current?.injectJavaScript('window.recenter && window.recenter(); true;')}
        hitSlop={8}
      >
        <Text style={styles.recenterIcon}>◎</Text>
      </Pressable>
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { width: '100%', height: 360 },
  map: { flex: 1 },
  recenter: {
    position: 'absolute', right: 12, bottom: 12,
    width: 40, height: 40, borderRadius: 20, backgroundColor: '#fff',
    alignItems: 'center', justifyContent: 'center',
    borderWidth: 1, borderColor: '#e5e7eb',
    shadowColor: '#000', shadowOpacity: 0.2, shadowRadius: 4, shadowOffset: { width: 0, height: 2 },
    elevation: 4,
  },
  recenterIcon: { fontSize: 22, color: '#3B6FF0', lineHeight: 24 },
});
