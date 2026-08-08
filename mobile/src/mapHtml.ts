/**
 * The Leaflet page rendered inside CarpoolMap's WebView — split out of
 * CarpoolMap.tsx (which had grown to ~800 lines, almost all of it this one
 * template-string function) purely to keep that file's actual React
 * component short and quick to re-read. No behavior change from the move.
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

import {
  ICON_DEST,
  ICON_DRIVER,
  ICON_RIDER,
  PREVIEW_ROUTE,
  UNASSIGNED_DRIVER,
  UNMATCHED_RIDER,
} from './theme';
import { Carpool, Trip } from './types';
import { LEAFLET_CSS, LEAFLET_JS } from './vendor/leafletAssets';

export function buildHtml(
  trips: Trip[],
  carpools: Carpool[],
  meId: string | null,
  liveDriver: { lat: number; lng: number } | null,
  homeFallback: { lat: number; lng: number } | null,
  photosById: Record<string, string | undefined>,
  avatarsById: Record<string, string | undefined>,
  zoomAdjust = 0,
  destEmoji: string = ICON_DEST,
  dragging = true,
  pinScale = 1,
): string {
  const data = JSON.stringify({
    trips,
    carpools,
    meId,
    liveDriver,
    homeFallback,
    photos: photosById,
    avatars: avatarsById,
    // Nudge the default fit zoom by this many levels (negative = more zoomed
    // out) — e.g. the pick-up map reads better a touch wider.
    zoomAdjust,
    // Person-pin size multiplier (the main screen's pins run slightly bigger).
    pinScale,
    // Every carpool route draws in the same soft azure (PREVIEW_ROUTE) — there's
    // no more confirmed/unconfirmed distinction on this map (a single route is
    // either shown or it isn't; see App.tsx's single-most-upcoming-leg
    // filtering upstream of this component).
    palette: {
      driver: UNASSIGNED_DRIVER,
      rider: UNMATCHED_RIDER,
      route: PREVIEW_ROUTE,
    },
    icons: { driver: ICON_DRIVER, rider: ICON_RIDER, dest: destEmoji },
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
    /* A loading cover shown until the map has settled at its final size and been
       framed ONCE — the WebView reports a few different sizes as the RN layout
       settles (login, tab switches), each of which re-fits the view; doing that
       while covered means the user sees the finished map fade in, not 2-3 zoom
       jumps. */
    #maploader {
      position: absolute; inset: 0; z-index: 1200;
      display: flex; align-items: center; justify-content: center;
      background: #eef1f4;
    }
    #maploader.hidden { display: none; }
    .spinner {
      width: 22px; height: 22px; border-radius: 50%;
      border: 3px solid #cbd5e1; border-top-color: #64748b;
      animation: spin 0.8s linear infinite;
    }
    @keyframes spin { to { transform: rotate(360deg); } }
    /* Non-person icons (destination flag, home, live driver) — unchanged
       solid-fill circle. */
    .badge {
      width: 28px; height: 28px; border-radius: 50%;
      border: 2px solid #fff; box-shadow: 0 1px 4px rgba(0,0,0,.45);
      display: flex; align-items: center; justify-content: center; font-size: 16px;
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
      font-weight: 800; color: #fff; background: #94a3b8;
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
    .tip.you  { background: #2F6FD6; color: #fff; }
    .leaflet-tooltip-top.tip.you::before    { border-top-color: #2F6FD6; }
    .leaflet-tooltip-bottom.tip.you::before { border-bottom-color: #2F6FD6; }
    .leaflet-tooltip-left.tip.you::before   { border-left-color: #2F6FD6; }
    .leaflet-tooltip-right.tip.you::before  { border-right-color: #2F6FD6; }
    .tip.time { background: #fff; color: #111; box-shadow: 0 1px 3px rgba(0,0,0,.3); }
  </style>
</head>
<body>
  <div id="map"></div>
  <div id="maploader"><div class="spinner"></div></div>
  <script>${LEAFLET_JS}</script>
  <script>
    const D = ${data};
    // ONE zoom level for every map in the app, so they all read at the same scale
    // (a plain fit-to-route zooms in on short routes, out on long ones). 13 frames
    // a typical few-mile carpool leg with margin without cropping longer ones.
    const UNIVERSAL_ZOOM = 13;
    // Leaflet's own +/- control stays OFF; the app draws its own circular +/-
    // buttons on the map's middle-left (see CarpoolMap.tsx) and drives them via
    // window.zoomIn/zoomOut, so they match the app's other floating controls.
    // Map panning is off for the compare-cards in a horizontal swipe carousel,
    // where a pannable map would otherwise swallow the sideways swipe on Android.
    const map = L.map('map', { zoomControl: false, dragging: ${dragging} });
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
    // Just re-measure the container. Revealing is handled separately (see
    // reveal()/scheduleReveal() at the end) so the several settling re-fits all
    // happen while the map is still covered by the loader.
    function remeasure() {
      map.invalidateSize({ animate: false, pan: false });
    }
    try {
      if (window.ResizeObserver) {
        var ro = new ResizeObserver(function () {
          // settleFit re-frames while still hidden (re-arming the settle timer),
          // and is a plain re-measure once revealed — so a later layout tweak
          // resizes the map without yanking its zoom around.
          (window.settleFit || remeasure)();
        });
        ro.observe(document.getElementById('map'));
      }
    } catch (e) { /* ResizeObserver unavailable — the timed retries below cover it */ }
    // Re-run the FULL fit (not just remeasure) on each retry: if the very
    // first fitDefault at script end ran while the container was still 0x0,
    // its fitBounds framed against a zero size and would reveal at the wrong
    // zoom. window.settleFit (defined synchronously below) re-measures and
    // re-frames while still hidden — and is a no-op re-fit ONCE the map has
    // been revealed, so a late retry can never yank the zoom of a visible map.
    [50, 200, 500, 1000].forEach(function (ms) {
      setTimeout(function () { (window.settleFit || remeasure)(); }, ms);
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
      const size = 28;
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
      const size = Math.round((isMe ? 32 : 26) * (D.pinScale || 1));
      const tailH = 6;
      // YOUR pin gets an accent RING (a stroke, not a fill) so it still reads
      // apart when someone else happens to use the same avatar emoji as you.
      const ringColor = isMe ? '#4A90E2' : '#fff';
      const ringW = isMe ? 2 : 1.5;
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
        : 'background:#94a3b8;';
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
    const TIP_OFFSET = 22;   // near distance; the placer may push further out
    function tipOpts(direction, cls, dist) {
      const d = dist || TIP_OFFSET;
      const off = direction === 'left' ? [-d, 0]
        : direction === 'right' ? [d, 0]
        : direction === 'bottom' ? [0, d] : [0, -d];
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

    // tripId -> { color, cid } for everyone who got matched — one azure line,
    // no more confirmed/unconfirmed distinction.
    const membership = {};
    D.carpools.forEach(function (cp) {
      membership[cp.driver.id] = { color: D.palette.route, cid: cp.driver.id };
      cp.riders.forEach(function (r) { membership[r.id] = { color: D.palette.route, cid: cp.driver.id }; });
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
    function tipRect(pt, dir, w, h, dist) {
      const d = dist || TIP_OFFSET;
      if (dir === 'left') return { x: pt.x - d - w, y: pt.y - h / 2, w: w, h: h };
      if (dir === 'right') return { x: pt.x + d, y: pt.y - h / 2, w: w, h: h };
      if (dir === 'top') return { x: pt.x - w / 2, y: pt.y - d - h, w: w, h: h };
      return { x: pt.x - w / 2, y: pt.y + d, w: w, h: h };   // bottom
    }
    function overlapArea(a, b) {
      const ix = Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x));
      const iy = Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));
      return ix * iy;
    }
    // Place every queued label so its box clears the pins, the OTHER labels,
    // AND the route line. For each label we score its 4 candidate sides by how
    // much they'd overlap those obstacles (pins/labels weighted heavier than
    // the thin route) and take the least-bad one — preferring the natural side
    // on ties. A placed label becomes an obstacle for later ones.
    const OBSTACLE_HALF = 18;   // approx. half-width of a pin (badge + ring), in px
    function placeTooltips() {
      // The USABLE map box — a label running off an edge gets clipped, and the
      // bottom strip is covered by the attribution line, so both count as the
      // heaviest penalty of all when scoring a candidate spot.
      const vp = map.getSize();
      const ATTR_H = 24;   // the Leaflet/OSM attribution strip along the bottom
      function offscreenArea(r) {
        const inX = Math.max(0, Math.min(r.x + r.w, vp.x - 2) - Math.max(r.x, 2));
        const inY = Math.max(0, Math.min(r.y + r.h, vp.y - ATTR_H) - Math.max(r.y, 2));
        return r.w * r.h - inX * inY;   // total area minus the part still usable
      }
      // Pins and (as they're chosen) labels — hard obstacles.
      const placed = markerObstacles.map(function (mk) {
        const p = map.latLngToContainerPoint(mk.getLatLng());
        return { x: p.x - OBSTACLE_HALF, y: p.y - OBSTACLE_HALF, w: OBSTACLE_HALF * 2, h: OBSTACLE_HALF * 2 };
      });
      // The route line — a soft obstacle, sampled so this stays cheap.
      const routeObs = [];
      if (routePoints.length) {
        const step = Math.max(1, Math.floor(routePoints.length / 80));
        for (let i = 0; i < routePoints.length; i += step) {
          const rp = routePoints[i];
          const p = map.latLngToContainerPoint(L.latLng(rp[0], rp[1]));
          routeObs.push({ x: p.x - 5, y: p.y - 5, w: 10, h: 10 });
        }
      }
      // Candidates: every side at the normal distance, then every side pushed
      // further out — a crowded corner often has a clean spot one step away,
      // and the tooltip's caret still points back at its own pin either way.
      const DISTS = [TIP_OFFSET, Math.round(TIP_OFFSET * 1.9)];
      Object.keys(tipQueue).forEach(function (key) {
        const item = tipQueue[key];
        const pt = map.latLngToContainerPoint(item.mk.getLatLng());
        const w = item.text.length * 6.5 + 18;
        const h = 22;
        const order = [item.direction].concat(TIP_DIRS.filter(function (d) { return d !== item.direction; }));
        let best = null;
        outer:
        for (let di = 0; di < DISTS.length; di++) {
          for (let i = 0; i < order.length; i++) {
            const r = tipRect(pt, order[i], w, h, DISTS[di]);
            let score = 0;
            score += offscreenArea(r) * 10;                                      // clipped/covered: worst
            placed.forEach(function (p) { score += overlapArea(r, p) * 5; });  // pins/labels: heavy
            routeObs.forEach(function (p) { score += overlapArea(r, p); });     // route: light
            score += di * 6;   // mild preference for the near ring on ties
            if (score === di * 6) { best = { dir: order[i], dist: DISTS[di], rect: r }; break outer; }
            if (!best || score < best.score) best = { dir: order[i], dist: DISTS[di], rect: r, score: score };
          }
        }
        placed.push(best.rect);
        item.mk.bindTooltip(item.text, tipOpts(best.dir, item.cls, best.dist));
      });
    }

    // --- Dropoff (heading-home) leg geometry -------------------------------
    // On a dropoff leg every trip's ORIGIN is the shared event and its
    // DESTINATION is that family's own house. So, unlike a getting-there leg,
    // a rider's pin belongs at their DROP-OFF (their house) — not stacked back
    // at the event with everyone else. The event itself is the DEPARTURE point
    // here (not a finish line), so it gets NO flag — the driver's own pin, which
    // already sits there with the "Depart" label, marks the start.
    const dropoffRiderPos = {};       // tripId -> [lat,lng] of their drop-off house
    const dropoffRiderHomeKeys = {};  // "lat,lng" -> true: a drop-off, no flag there
    D.carpools.forEach(function (cp) {
      if (cp.leg_mode !== 'dropoff') return;
      cp.riders.forEach(function (r) {
        dropoffRiderPos[r.id] = [r.destination.lat, r.destination.lng];
        dropoffRiderHomeKeys[r.destination.lat + ',' + r.destination.lng] = true;
      });
    });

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
      // On a dropoff leg a rider is shown at their DROP-OFF (their house), not
      // stacked back at the shared event with everyone else — see dropoffRiderPos.
      const drop = dropoffRiderPos[t.id];
      const anchorLat = drop ? drop[0] : t.origin.lat;
      const anchorLng = drop ? drop[1] : t.origin.lng;
      const pos = spread(anchorLat, anchorLng);
      // A fanned-out badge no longer sits on the true coordinate — draw a thin
      // dashed leader line back to the actual house, with a small dot marking
      // the real spot, so it still reads as "pointing at" the right place
      // instead of just floating nearby with no indication of the offset.
      if (pos[0] !== anchorLat || pos[1] !== anchorLng) {
        L.polyline([pos, [anchorLat, anchorLng]], {
          color: color, weight: 1.5, opacity: 0.75, dashArray: '2,4',
        }).addTo(map);
        L.circleMarker([anchorLat, anchorLng], {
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

    // No event selected (or none exist yet) — nothing else to plot, so show
    // a home marker instead of an empty map. (When there IS a selected
    // trip, its own origin already gets a marker in the loop above — this
    // is only the "nothing to show" fallback.)
    if (D.trips.length === 0 && D.homeFallback) {
      // WHITE circle like every other badge/control — no blue-filled icons.
      L.marker([D.homeFallback.lat, D.homeFallback.lng], { icon: badge('#ffffff', '🏠') })
        .addTo(map).bindTooltip('Home', tipOpts('bottom', 'you'));
      allPoints.push([D.homeFallback.lat, D.homeFallback.lng]);
    }

    // A return/dropoff leg's driver ends at THEIR OWN home, not the shared
    // event — that stop gets a house icon + "Home" label instead of the
    // generic destination flag, so the map doesn't read as "the route ends
    // at the rider's house" (the rider's actual drop-off is their PERSON
    // pin, labeled "Drop off {name}" below — see the carpools loop).
    const homeStopKeys = {};
    // The shared event location, when it's the STARTING point of a dropoff
    // leg (everyone boards there) rather than a finish line — a checkered
    // flag there read as "the finish," which is backwards for a leg that's
    // just leaving from it.
    const eventWaypointKeys = {};
    (D.carpools || []).forEach(function (cp) {
      if (cp.leg_mode === 'dropoff') {
        homeStopKeys[cp.driver.destination.lat + ',' + cp.driver.destination.lng] = true;
        eventWaypointKeys[cp.driver.origin.lat + ',' + cp.driver.origin.lng] = true;
      }
    });

    // Distinct destination markers (always shown at full strength).
    const seenDest = {};
    D.trips.forEach(function (t) {
      const key = t.destination.lat + ',' + t.destination.lng;
      if (seenDest[key]) return;
      seenDest[key] = true;
      // A rider's drop-off house on a dropoff leg is marked by their own person
      // pin (placed there above) — don't also stamp a generic flag on top of it.
      if (dropoffRiderHomeKeys[key]) return;
      const isHome = !!homeStopKeys[key];
      const isWaypoint = !isHome && !!eventWaypointKeys[key];
      // On a return leg the event is the driver's DEPARTURE point — their
      // person pin (emoji/photo) already sits exactly there, plus the "Depart"
      // time label, so a separate 📍 waypoint marker on top of it just read as
      // two stacked pins at one spot. Skip it; the driver pin marks the start.
      if (isWaypoint) return;
      const icon = isHome ? '🏠' : D.icons.dest;
      // Destination badges sit on a WHITE circle (like every floating map
      // control) — the old dark-slate fill read as a black blob behind the
      // emoji. The badge's drop shadow keeps it visible over any map tile.
      // Home marker is a WHITE circle (the shadow/ring keeps it visible), not a
      // filled blue one.
      const color = '#ffffff';
      const label = isHome ? '🏠 Home' : esc(t.destination.label || 'Destination');
      const dmk = L.marker([t.destination.lat, t.destination.lng], { icon: badge(color, icon) })
        .addTo(map).bindPopup('<b>' + label + '</b>');
      destMarkerByKey[key] = dmk;
      markerObstacles.push(dmk);
      allPoints.push([t.destination.lat, t.destination.lng]);
    });

    // One azure route line per carpool; tapping it focuses that carpool.
    // Prefer the real road geometry from the backend; if absent, fall back to
    // straight segments through the stops.
    D.carpools.forEach(function (cp) {
      // On a dropoff leg the stop for each rider is their DROP-OFF (house), i.e.
      // their destination — see dropoffRiderPos — not their origin (the event).
      const straight = [[cp.driver.origin.lat, cp.driver.origin.lng]]
        .concat(cp.riders.map(function (r) {
          const d = dropoffRiderPos[r.id];
          return d ? [d[0], d[1]] : [r.origin.lat, r.origin.lng];
        }))
        .concat([[cp.driver.destination.lat, cp.driver.destination.lng]]);
      const coords = (cp.route_geometry && cp.route_geometry.length) ? cp.route_geometry : straight;
      const line = L.polyline(coords, { color: D.palette.route, weight: 4, opacity: 0.9 }).addTo(map);
      line.on('click', function () { post(cp.driver.id); });
      groupFor(cp.driver.id).line = line;
      coords.forEach(function (p) { routePoints.push(p); });

      // Permanent time labels on each stop, from the carpool's timeline:
      // depart -> each pickup (in order) -> arrive. Queued, not bound
      // directly — placeTooltips() (called once the map's view is final)
      // picks each one's actual side based on real on-screen collisions.
      const tl = cp.timeline || [];
      const isDropoff = cp.leg_mode === 'dropoff';
      if (tl.length) {
        const dIsMe = cp.driver.id === D.meId;
        queueLabel(cp.driver.id, markerById[cp.driver.id], (dIsMe ? 'You · ' : 'Depart ') + hhmm(tl[0].time), 'left', dIsMe ? 'you' : 'time');
        cp.riders.forEach(function (r, idx) {
          if (!tl[idx + 1]) return;
          const rIsMe = r.id === D.meId;
          // On a dropoff leg, label the stop with WHO gets out there — the
          // person pin alone didn't make clear that stop was a drop-off,
          // not just "wherever the route happens to end."
          const label = isDropoff
            ? (rIsMe ? 'You · drop off · ' + hhmm(tl[idx + 1].time) : 'Drop off ' + esc(r.family) + ' · ' + hhmm(tl[idx + 1].time))
            : (rIsMe ? 'You · ' : '') + hhmm(tl[idx + 1].time);
          queueLabel(r.id, markerById[r.id], label, rIsMe ? 'bottom' : 'right', rIsMe ? 'you' : 'time');
        });
        const dk = cp.driver.destination.lat + ',' + cp.driver.destination.lng;
        const dIsMeToo = cp.driver.id === D.meId;
        const lastStop = tl[tl.length - 1];
        // When the final stop is itself a drop-off (a rider's own truncated
        // "heading home" view — the route ends AT their house), the destination
        // marker is that drop, so label it "Drop off {name}" — one label, no
        // separate "Home" text stacked on the same spot. A full return leg ends
        // at the driver's own home ("arrive"), which stays "Home".
        const destLabel = isDropoff
          ? (lastStop.kind === 'dropoff'
              ? esc(lastStop.label) + ' · ' + hhmm(lastStop.time)
              : (dIsMeToo ? 'You · home · ' : 'Home · ') + hhmm(lastStop.time))
          : 'ETA ' + hhmm(lastStop.time);
        queueLabel('dest:' + dk, destMarkerByKey[dk], destLabel, 'top', 'time');
      }
    });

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
      // This is a fit too — while still covered, it (re)arms the settle timer so
      // the reveal waits for RN's initial selection framing at onLoadEnd.
      if (typeof scheduleReveal === 'function') scheduleReveal();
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
      // A touch more generous than before — labels sit OUTSIDE their pin, so
      // the fit needs margin beyond the pins themselves or an edge label gets
      // clipped even after placeTooltips picks its best side.
      const p = Math.max(14, Math.min(36, Math.round(Math.min(sz.x, sz.y) * 0.08)));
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
      // When there's a real carpool route, frame to the ROUTE itself (the
      // action), not to every pin on the map — every person's pickup/drop pin
      // already sits on the route, so the route's own bounding box contains
      // them, and fitting to it alone gives a noticeably tighter, more useful
      // zoom than including stray far-apart markers. fitPad() leaves enough
      // margin that a pin sitting slightly off the road (geometry snaps to the
      // road; the home coordinate may be a touch off it) isn't clipped.
      const pts = routePoints.length > 1 ? routePoints : allPoints;
      // animate:false throughout — the whole point is for the final framing to
      // be in place from the first painted frame, not panned/zoomed into view
      // (which read as the map "sliding into position").
      if (pts.length > 1) {
        // Center on the route (fitBounds gives us that), then FORCE a single
        // fixed zoom level so every map reads at the SAME scale regardless of how
        // long this particular route is — plain fitBounds zooms in more on short
        // routes and out on long ones, which is why maps looked inconsistent.
        map.fitBounds(pts, { padding: fitPad(), animate: false });
        // UNIVERSAL_ZOOM keeps short routes from zooming in absurdly, but never
        // zoom IN past what fitBounds chose — on a long route that would push
        // the end stops (and their labels) off the map. Cap, don't force.
        map.setZoom(Math.min(UNIVERSAL_ZOOM, map.getZoom()), { animate: false });
      }
      else if (pts.length === 1) map.setView(pts[0], UNIVERSAL_ZOOM, { animate: false });
      // No events at all yet (nothing to plot) — center on the account's own
      // saved home instead of a hardcoded San Francisco fallback, so a brand
      // new user in any city sees somewhere meaningful, not a random city.
      else if (D.homeFallback) map.setView([D.homeFallback.lat, D.homeFallback.lng], 13, { animate: false });
      else map.setView([37.78, -122.41], 12, { animate: false });
      // Optional caller nudge to the fit zoom — applied after the fit so it's
      // relative to it. Kept for callers that still pass it, but the app now uses
      // ONE consistent default (no per-map nudges) so every map reads the same.
      if (D.zoomAdjust) map.setZoom(map.getZoom() + D.zoomAdjust);
      placeTooltips();
      scheduleReveal();
    }

    // --- reveal once framing has gone quiet ----------------------------------
    // Keep the map covered (loader on top, #map at opacity 0) until fitting has
    // settled, then reveal ONCE. EVERY fit (fitDefault, showAllRoutes,
    // highlightRoute — including the ones RN injects at onLoadEnd) re-arms a short
    // timer via scheduleReveal, but ONLY when it actually changed the framing, so
    // a redundant belt-and-suspenders re-fit to the same view doesn't delay the
    // reveal. We reveal ~200ms after the last real re-frame — so the user sees the
    // finished map fade in once, not the 2-3 zoom jumps the settling re-fits used
    // to cause. A remount (new data / tab switch) reloads the page, loader and all.
    let revealed = false;
    let settleTimer = null;
    let lastView = '';
    function viewKey() {
      const c = map.getCenter();
      return map.getZoom() + ':' + c.lat.toFixed(5) + ':' + c.lng.toFixed(5);
    }
    function reveal(force) {
      if (revealed) return;
      // Don't reveal a zero-size (grey) map — wait for a real size — UNLESS this
      // is the hard backstop (force), which shows whatever there is rather than
      // leaving the loader up forever.
      if (!force && map.getSize().x <= 0) { if (settleTimer) clearTimeout(settleTimer); settleTimer = setTimeout(reveal, 200); return; }
      revealed = true;
      window.__mapRevealed = true;
      if (settleTimer) { clearTimeout(settleTimer); settleTimer = null; }
      const mapEl = document.getElementById('map');
      if (mapEl) mapEl.classList.add('ready');
      const loader = document.getElementById('maploader');
      if (loader) loader.classList.add('hidden');
    }
    function scheduleReveal() {
      if (revealed) return;
      const key = viewKey();
      // Same framing as the last fit and a timer's already ticking — let it fire;
      // don't push the reveal back for a no-op re-fit.
      if (key === lastView && settleTimer) return;
      lastView = key;
      if (settleTimer) clearTimeout(settleTimer);
      settleTimer = setTimeout(reveal, 200);
    }
    // A settling re-fit: re-frame while still hidden, but NEVER re-fit a map that's
    // already revealed (a late retry / resize just re-measures, keeping its zoom).
    window.settleFit = function () {
      if (revealed) { remeasure(); return; }
      fitDefault();
    };
    // Backstop: never stay covered longer than this, even if fits keep coming or
    // the container never reports a real size.
    setTimeout(function () { reveal(true); }, 1400);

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
    // Explicit zoom, driven by the app's own +/- buttons floating on the map's
    // middle-left (Leaflet's built-in zoomControl stays off — these match the
    // app's circular control styling and never collide with the other floats).
    window.zoomIn = function () { map.zoomIn(); };
    window.zoomOut = function () { map.zoomOut(); };
    // Re-run once more shortly after the page first paints, in case THIS
    // initial fitDefault() above still landed before the container's layout
    // had settled (the same race explained above, just at first load instead
    // of a later remount) — cheap, idempotent, and the only reliable fix
    // short of the RN side polling layout events.
    setTimeout(window.settleFit, 150);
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
