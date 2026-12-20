// client/src/components/tech/TechTreatmentZoneModal.jsx
//
// Treatment Zone Mapper — the tech traces the treated perimeter over a live
// satellite photo of the property, an animated spray-mist "applies" the
// barrier along the traced line, and the result (path px + lat/lng, linear
// feet, composited snapshot PNG) saves to the visit:
//
//   GET  /api/tech/services/:id/treatment-zone  -> existing trace, if any
//   POST /api/tech/services/:id/treatment-zone  -> multipart snapshot + payload
//
// The saved snapshot replaces the generic schematic on the customer's service
// report (treatmentMap.traced). Gated server-side by GATE_TREATMENT_ZONE_MAP.
import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import useModalFocus from '../../hooks/useModalFocus';
import useLockBodyScroll from '../../hooks/useLockBodyScroll';
import { getAdminAuthToken } from '../../lib/adminAuth';
import { holdReloadWhileSending } from '../../lib/reloadHolds';
import { useAdminPortalShellClass, useFieldPortalClass } from './fieldPortal';
import {
  MAP_WIDTH,
  MAP_HEIGHT,
  MIN_TRACE_ZOOM,
  buildAlignedBase,
  buildLawnHighlightMask,
  buildOutlineAccum,
  buildSettledAccum,
  composeSnapshot,
  dominantAngleRad,
  loadBestMapImage,
  loadMapImage,
  pathLengthPx,
  pixelToLatLng,
  pxToFeet,
  rescalePointsForZoom,
  rotatePointsAboutCenter,
  startSprayEngine,
  staticMapUrl,
  unrotatePointAboutCenter,
  exportMapPng,
} from './treatmentZoneSpray';

// Below this, the home already reads square — don't churn the frame. Radians.
const ALIGN_MIN_ANGLE = (4 * Math.PI) / 180;

// One appearance: the admin CompletionPanel "M" theme (near-white surfaces,
// #111 ink, hairline borders, black pill CTAs, Roboto). The navy tech-portal
// chrome is gone (owner 2026-10-03, DECISIONS "The field workspace takes the
// Waves Admin look").
// Owner rule (2026-07-23): the admin appearance is strictly black and white —
// success/info chrome renders in ink, never green. `red` stays only for
// genuine failures (the admin spec's red-is-for-alerts-only line). The spray
// visuals on the photo keep customer brand colors; that snapshot is a
// customer-report artifact, not admin chrome.
const LIGHT = {
  bg: 'var(--tech-card, #FAFAFA)',
  card: 'var(--tech-card, #FFFFFF)',
  border: 'var(--tech-border, #E5E5E5)',
  accent: 'var(--tech-accent, #111111)',
  red: 'var(--tech-error-text, #C2410C)',
  redBg: 'var(--tech-error-bg, rgba(194, 65, 12, 0.13))',
  ok: 'var(--tech-text, #111111)',
  noticeBg: 'var(--tech-subtle, #FFFFFF)',
  noticeBorder: 'var(--tech-border, #E5E5E5)',
  noticeText: 'var(--tech-text, #111111)',
  text: 'var(--tech-text, #111111)',
  muted: 'var(--tech-muted, #737373)',
  mapBackdrop: 'var(--tech-subtle, #F5F5F5)',
  scrim: 'rgba(0,0,0,0.45)',
  font: "'Roboto', Arial, sans-serif",
};

// Spray visuals stay in customer brand colors (mist + sprayer head), separate
// from the admin chrome above — the snapshot lands on the customer report.
// Mist is the bright waves blue (owner 2026-07-29; was teal #2FA89D, then
// glass navy #04395E which read like a shadow — "friendly, inviting" won).
// Keep in sync with TracedTreatmentZoneMap.jsx, which replays over the same
// snapshot.
const MIST_COLOR = '#0A7EC2';
const HEAD_COLOR = '#E8622C';

const API = import.meta.env.VITE_API_URL || '';
const MAPS_KEY = import.meta.env.VITE_GOOGLE_MAPS_API_KEY || '';
const CLOSE_TAP_CSS_PX = 22;

const tzBtnStyle = (kind, disabled) => ({
  height: 44,
  padding: '0 16px',
  borderRadius: 'var(--tech-tz-btn-radius, 999px)',
  fontFamily: LIGHT.font,
  fontSize: 14,
  fontWeight: 'var(--tech-btn-weight, 500)',
  textTransform: 'var(--tech-tz-btn-transform, uppercase)',
  letterSpacing: 'var(--tech-tz-btn-tracking, 0.3px)',
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  cursor: disabled ? 'not-allowed' : 'pointer',
  opacity: disabled ? (kind === 'primary' ? 'var(--tech-cta-disabled-opacity, 0.5)' : 0.5) : 1,
  border: kind === 'primary'
    ? (disabled ? '1px solid var(--tech-cta-disabled-border, transparent)' : '1px solid var(--tech-cta-border, transparent)')
    : '1px solid var(--tech-tz-secondary-border, #111111)',
  background: kind === 'primary'
    ? (disabled ? 'var(--tech-cta-disabled-bg, #111111)' : 'var(--tech-cta-bg, #111111)')
    : 'var(--tech-tz-secondary-bg, transparent)',
  color: kind === 'primary'
    ? (disabled ? 'var(--tech-cta-disabled-fg, #FFFFFF)' : 'var(--tech-cta-fg, #FFFFFF)')
    : LIGHT.text,
});

export default function TechTreatmentZoneModal({
  serviceId, customerName, address, lat, lng, onClose, onSaved,
  // Optional: the property the caller loaded the visit at. Sent with the
  // save so the server refuses a visit moved to another property since, even
  // a save that waited behind the move (Codex #5538). Absent, nothing changes.
  expectedPropertyId,
  // The Fast Complete report flow judges its trace with the report, so its
  // save is also refused once the visit is completed.
  openVisitOnly = false,
  // Lawn visits outline the treated AREA (clean pulsing outline on the report)
  // instead of the perimeter spray-mist metaphor (owner 2026-07-28).
  lawnMode = false,
  // Mosquito visits (owner 2026-08-11): same outline workflow as lawn, but
  // the traced boundary is the whole treated YARD — turf plus the
  // landscape/bedding areas. Callers set lawnMode AND yardMode together.
  // yardMode swaps the auto-trace prompt to the yard boundary, skips the
  // turf-only highlight mask (it would exclude the beds the treatment
  // covers), and saves captureMode 'yard'.
  yardMode = false,
  // `inline` (owner 2026-10-22, "should be on the same page"): the tracer draws
  // in the page as a card, with no full-screen cover, focus trap, Escape or
  // page scroll lock.
  // Its close and Done buttons call onClose, which folds it away.
  inline = false,
}) {
  const T = LIGHT;
  const fieldPortalClass = useFieldPortalClass();
  const adminPortalClass = useAdminPortalShellClass();
  const btnStyle = tzBtnStyle;
  // Admin weight cap is 400/500, and the surface keeps a 14px floor for
  // readable text (AGENTS.md).
  const strong = 500;
  const smallText = 14;
  const [mapState, setMapState] = useState({ status: 'loading' });
  const [existing, setExisting] = useState(null);
  const [step, setStep] = useState('trace');
  const [points, setPoints] = useState([]);
  const [closed, setClosed] = useState(false);
  const [runKey, setRunKey] = useState(0);
  const [status, setStatus] = useState({ phase: 'spraying', pct: 0, feet: 0 });
  const [saveState, setSaveState] = useState(null);
  // Auto-trace (owner 2026-07-21): vision-suggested building perimeter
  // (incl. attached lanai / pool cage) the tech adjusts by dragging corners.
  const [suggesting, setSuggesting] = useState(false);
  const [suggestNote, setSuggestNote] = useState('');
  // Zoom stepper (owner 2026-07-29): the default frame is sometimes too tight
  // to finish the trace. `maxZoom` is whatever the initial imagery probe
  // accepted — deeper was already tried and rejected.
  const [zoomBusy, setZoomBusy] = useState(false);
  // Interior spray showcase (owner 2026-07-29): renders the traced footprint
  // flooded with the brand-blue wash on top of the perimeter band. Area
  // claim ⇒ requires a closed loop, same rule as lawn outlines.
  const [interior, setInterior] = useState(false);
  // What the lawn SAVE actually rendered: 'highlight' | 'outline' | null.
  // The status line must never claim a highlight when the save fell back to
  // the outline (codex P1 #3075).
  const [lawnRender, setLawnRender] = useState(null);
  const dragRef = useRef(null); // { index, moved } while a corner drag is live
  const traceRef = useRef(null);
  const canvasRef = useRef(null);
  // Waves mascot rides the spray line as the emitter (owner 2026-07-29).
  // Same-origin asset — no canvas taint; engine falls back to the circle
  // head until it loads.
  const logoRef = useRef(null);
  // True once the CURRENT trace has saved successfully — Replay is
  // presentation-only and must not re-POST/replace the S3 snapshot/bust the
  // PDF cache (codex P2 #3075). Reset when the tech returns to the trace
  // step (the trace may change); a FAILED save leaves it false so Replay
  // doubles as a retry.
  const savedOnceRef = useRef(false);
  useEffect(() => {
    const im = new Image();
    im.onload = () => { logoRef.current = im; };
    im.src = '/waves-logo.png';
  }, []);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const token = getAdminAuthToken();
        const res = await fetch(`${API}/api/tech/services/${serviceId}/treatment-zone`, {
          headers: { Authorization: `Bearer ${token}` },
        });
        if (res.ok) {
          const data = await res.json();
          // Gate probe: the read route answers enabled:false when
          // GATE_TREATMENT_ZONE_MAP is off, so the tech finds out here —
          // before tracing — instead of at save time.
          if (data.enabled === false) {
            if (!cancelled) {
              setMapState({
                status: 'error',
                message: 'Treatment-zone mapping is not enabled yet. Ask Adam to flip GATE_TREATMENT_ZONE_MAP.',
              });
            }
            return;
          }
          if (!cancelled && data.treatmentZone) setExisting(data.treatmentZone);
        }
      } catch {
        // non-fatal — the tech can still trace
      }

      try {
        if (!MAPS_KEY) throw new Error('Google Maps key is not configured for this build.');
        // null/'' must count as MISSING: Number(null) is 0, and a (0,0)
        // center would load an open-ocean tile the tech could trace and
        // save onto the customer report.
        const coord = (v) => (v == null || v === '' ? null : Number(v));
        let center = Number.isFinite(coord(lat)) && Number.isFinite(coord(lng))
          ? { lat: Number(lat), lng: Number(lng) }
          : null;
        if (!center) {
          // Coordless visit (divergent stamp): geocode server-side — the
          // Geocoding web service rejects referer-restricted browser keys.
          const geoRes = await fetch(`${API}/api/tech/services/${serviceId}/geocode`, {
            headers: { Authorization: `Bearer ${getAdminAuthToken()}` },
          });
          if (geoRes.ok) {
            const geo = await geoRes.json();
            if (Number.isFinite(geo.lat) && Number.isFinite(geo.lng)) {
              center = { lat: geo.lat, lng: geo.lng };
            }
          }
        }
        if (!center) throw new Error('No location on file for this visit.');
        const { image, url, zoom } = await loadBestMapImage(center.lat, center.lng, MAPS_KEY);
        // angle = how far the displayed frame is rotated from north-up (rad).
        // 0 until auto-trace finds the home's orientation and squares it up.
        if (!cancelled) setMapState({ status: 'ready', center, zoom, maxZoom: zoom, url, image, angle: 0 });
      } catch (err) {
        if (!cancelled) setMapState({ status: 'error', message: err.message || 'Map failed to load.' });
      }
    })();
    return () => { cancelled = true; };
  }, [serviceId, address, lat, lng]);

  const totalFeet = mapState.status === 'ready'
    ? pxToFeet(pathLengthPx(points, closed), mapState.center.lat, mapState.zoom)
    : 0;

  const pointerToMapPx = (e) => {
    const rect = traceRef.current.getBoundingClientRect();
    return {
      x: ((e.clientX - rect.left) / rect.width) * MAP_WIDTH,
      y: ((e.clientY - rect.top) / rect.height) * MAP_HEIGHT,
      threshold: CLOSE_TAP_CSS_PX * (MAP_WIDTH / rect.width),
    };
  };

  const handleTracePointer = (e) => {
    // Locked while a zoom reload or auto-trace is in flight — their async
    // completions commit points/frames computed from the pre-await state,
    // and interleaved taps would be overwritten or land on the wrong frame
    // (pre-push audit P1 2026-07-29).
    if (zoomBusy || suggesting) return;
    if (step !== 'trace' || mapState.status !== 'ready') return;
    const { x, y, threshold } = pointerToMapPx(e);
    if (x < 0 || y < 0 || x > MAP_WIDTH || y > MAP_HEIGHT) return;
    // Corner drag: pointer down on an existing point picks it up — the tap
    // vs drag call is resolved on pointer-up (a no-move release on the first
    // point still closes the loop; auto-traced loops adjust the same way).
    const nearIndex = points.findIndex((p) => Math.hypot(p.x - x, p.y - y) < threshold);
    if (nearIndex >= 0) {
      dragRef.current = { index: nearIndex, moved: false };
      try { traceRef.current.setPointerCapture(e.pointerId); } catch { /* older WebKit */ }
      return;
    }
    if (closed) return;
    setPoints((prev) => [...prev, { x, y }]);
  };

  const handleTraceMove = (e) => {
    const drag = dragRef.current;
    if (!drag || step !== 'trace' || mapState.status !== 'ready') return;
    const { x, y } = pointerToMapPx(e);
    if (x < 0 || y < 0 || x > MAP_WIDTH || y > MAP_HEIGHT) return;
    drag.moved = true;
    setPoints((prev) => prev.map((p, i) => (i === drag.index ? { x, y } : p)));
  };

  const handleTraceUp = () => {
    const drag = dragRef.current;
    dragRef.current = null;
    if (!drag || drag.moved) return;
    // Stationary release = the original tap semantics: first point closes.
    if (!closed && drag.index === 0 && points.length >= 3) setClosed(true);
  };

  const handleAutoTrace = async () => {
    if (suggesting || zoomBusy || mapState.status !== 'ready') return;
    setSuggesting(true);
    setSuggestNote('');
    try {
      // Same taint fallback the snapshot save uses (codex P2): a
      // non-canvas-readable map image re-fetches as a bitmap.
      const blob = await exportMapPng(mapState.image, mapState.url);
      const form = new FormData();
      form.append('map', blob, 'map.png');
      // Lawn mode asks the vision suggester for the TURF boundary — the
      // default building-footprint suggestion would outline the house as the
      // treated lawn area (pre-push audit P1 2026-07-28). Yard mode
      // (mosquito) asks for the full landscape boundary — turf + beds
      // (owner 2026-08-11).
      if (lawnMode) form.append('mode', yardMode ? 'yard' : 'lawn');
      const res = await fetch(`${API}/api/tech/services/${serviceId}/treatment-zone/suggest`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${getAdminAuthToken()}` },
        body: form,
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.suggestion?.perimeter?.length) {
        throw new Error(data.error || (lawnMode
          ? (yardMode
            ? 'Could not detect the yard outline — trace it manually.'
            : 'Could not detect the lawn outline — trace it manually.')
          : 'Could not detect the building outline — trace it manually.'));
      }
      let pts = data.suggestion.perimeter.map((pt) => ({ x: pt.x * MAP_WIDTH, y: pt.y * MAP_HEIGHT }));
      // Align the photo with the home (owner 2026-07-29): satellite tiles are
      // north-up, so homes on angled lots render crooked. The suggested
      // footprint gives us the property's orientation — rotate the working
      // frame so it sits square, and rotate the suggestion with it.
      // Fail-soft: any hiccup keeps the north-up frame. Lawn included (owner
      // 2026-07-30 "do it for lawn"): suburban turf boundaries follow the
      // rectangular lot, so their dominant angle is just as meaningful — and
      // a genuinely organic loop averages out below the threshold anyway.
      {
        const tilt = dominantAngleRad(pts, true);
        if (Math.abs(tilt) > ALIGN_MIN_ANGLE) {
          try {
            const { center, zoom, angle = 0 } = mapState;
            const aligned = await buildAlignedBase(center.lat, center.lng, zoom, MAPS_KEY, angle + tilt);
            const rotated = rotatePointsAboutCenter(pts, tilt);
            if (rotated.every((p) => p.x >= 0 && p.y >= 0 && p.x <= MAP_WIDTH && p.y <= MAP_HEIGHT)) {
              setMapState((prev) => ({ ...prev, image: aligned.image, url: aligned.url, angle: angle + tilt }));
              pts = rotated;
            }
          } catch { /* keep the north-up frame */ }
        }
      }
      setPoints(pts);
      setClosed(true);
      setSuggestNote(data.suggestion.includesPoolEnclosure
        ? `Auto-traced — pool enclosure included. Drag any corner to adjust, then ${lawnMode ? 'Set outline' : 'Play spray'}.`
        : `Auto-traced. Drag any corner to adjust, then ${lawnMode ? 'Set outline' : 'Play spray'}.`);
    } catch (err) {
      setSuggestNote(err.message || 'Auto-trace failed — trace manually.');
    } finally {
      setSuggesting(false);
    }
  };

  // Step the map zoom in place. The Static Map re-centers on the same
  // lat/lng, so dropped points re-project exactly (pure 2× scale per step) —
  // linear-ft and lat/lng math follow mapState.zoom automatically.
  const changeZoom = async (delta) => {
    if (zoomBusy || suggesting || step !== 'trace' || mapState.status !== 'ready') return;
    const target = mapState.zoom + delta;
    if (target < MIN_TRACE_ZOOM || target > mapState.maxZoom) return;
    const scaled = rescalePointsForZoom(points, delta);
    // Zooming in pushes points outward — never let a dropped point leave the
    // frame where it becomes untappable and undraggable.
    if (delta > 0 && scaled.some((p) => p.x < 0 || p.y < 0 || p.x > MAP_WIDTH || p.y > MAP_HEIGHT)) {
      setSuggestNote('Your trace fills the frame — finish it at this zoom.');
      return;
    }
    setZoomBusy(true);
    try {
      let next;
      if (mapState.angle) {
        // Aligned frame: rebuild the rotated crop at the new zoom.
        next = await buildAlignedBase(mapState.center.lat, mapState.center.lng, target, MAPS_KEY, mapState.angle);
      } else {
        const url = staticMapUrl(mapState.center.lat, mapState.center.lng, target, MAPS_KEY);
        next = { url, image: await loadMapImage(url) };
      }
      setMapState((prev) => ({ ...prev, zoom: target, url: next.url, image: next.image }));
      // Functional update — trace input is locked while zoomBusy, and this
      // re-derives from the latest state rather than the pre-await snapshot
      // (pre-push audit P1 2026-07-29).
      setPoints((prev) => rescalePointsForZoom(prev, delta));
    } catch {
      setSuggestNote('That zoom level failed to load — try again.');
    } finally {
      setZoomBusy(false);
    }
  };

  const saveSnapshot = useCallback(async () => {
    setSaveState('saving');
    try {
      const { center, zoom, url, image, angle = 0 } = mapState;
      // Align the SAVED frame with the home (owner 2026-07-29; lawn included
      // 2026-07-30). Manual traces usually run on the north-up display —
      // square the snapshot to the traced loop's own dominant angle so the
      // customer report shows the property straight-on. Display-aligned
      // frames (auto-trace) come through with tilt ≈ 0 and skip this.
      // Fail-soft to the north-up save.
      let finalPoints = points;
      let base = image;
      let baseUrl = url;
      let totalAngle = angle;
      if (MAPS_KEY) {
        const tilt = dominantAngleRad(points, closed);
        if (Math.abs(tilt) > ALIGN_MIN_ANGLE) {
          try {
            const aligned = await buildAlignedBase(center.lat, center.lng, zoom, MAPS_KEY, angle + tilt);
            const rotated = rotatePointsAboutCenter(points, tilt);
            if (rotated.every((p) => p.x >= 0 && p.y >= 0 && p.x <= MAP_WIDTH && p.y <= MAP_HEIGHT)) {
              base = aligned.image;
              baseUrl = aligned.url;
              finalPoints = rotated;
              totalAngle = angle + tilt;
            }
          } catch { /* save the north-up frame */ }
        }
      }
      let lawnMask = null;
      // Yard mode (mosquito) never builds the turf highlight: the mask
      // classifies GRASS pixels only, and the traced yard deliberately
      // includes the landscape beds the treatment covers — a turf-only
      // pulse would visually exclude them (owner 2026-08-11).
      if (lawnMode && !yardMode && closed) {
        // Grass highlight for the SAVED snapshot (no box — owner
        // 2026-07-30), built from the same (possibly aligned) base the
        // snapshot composes over. A tainted canvas throws — retry from a
        // CORS-checked re-fetch of the same tile (the exact bitmap
        // composeSnapshot's own taint fallback will compose over), so the
        // report keeps the grass highlight instead of silently downgrading
        // to the outline (codex P2 #3075). A null return means "no turf
        // found" — re-fetching can't change that, so the outline fallback
        // is correct there (codex P1 #3075).
        const maskArgs = { points: finalPoints, closed, width: MAP_WIDTH, height: MAP_HEIGHT };
        try {
          lawnMask = buildLawnHighlightMask({ source: base, ...maskArgs });
        } catch {
          try {
            const bitmap = await createImageBitmap(await (await fetch(baseUrl)).blob());
            lawnMask = buildLawnHighlightMask({ source: bitmap, ...maskArgs });
          } catch { lawnMask = null; }
        }
      }
      if (lawnMode) setLawnRender(lawnMask ? 'highlight' : 'outline');
      const accum = lawnMode
        ? (lawnMask || buildOutlineAccum({
          width: MAP_WIDTH, height: MAP_HEIGHT, points: finalPoints, closed,
          color: MIST_COLOR,
        }))
        : buildSettledAccum({
          width: MAP_WIDTH, height: MAP_HEIGHT, points: finalPoints, closed,
          mistColor: MIST_COLOR, interior,
        });
      const blob = await composeSnapshot(base, accum, baseUrl);
      const fd = new FormData();
      fd.append('snapshot', blob, 'treatment-zone.png');
      if (lawnMask) {
        // The transparent highlight layer travels alongside the snapshot so
        // the customer report can PULSE the highlight over the photo (owner
        // 2026-07-30 "the goal is to show where we sprayed"). Fail-soft: a
        // mask that won't export just means a static report highlight.
        try {
          const maskBlob = await new Promise((resolve, reject) => {
            lawnMask.toBlob((b) => (b ? resolve(b) : reject(new Error('no mask blob'))), 'image/png');
          });
          fd.append('mask', maskBlob, 'treatment-zone-mask.png');
        } catch { /* static highlight on the report */ }
      }
      fd.append('payload', JSON.stringify({
        // px lives in the (possibly rotated) snapshot's space — the report
        // replay overlays it on that snapshot. lat/lng is true ground truth:
        // the point is un-rotated back to north-up map space first.
        pathPoints: finalPoints.map((p) => ({
          px: p,
          latLng: pixelToLatLng(unrotatePointAboutCenter(p, totalAngle), center, zoom),
        })),
        closedLoop: closed,
        linearFt: Math.round(totalFeet),
        lat: center.lat,
        lng: center.lng,
        zoom,
        address: address || null,
        // Discriminates what was ACTUALLY rendered (codex P1 #3038, #3075):
        // 'lawn_highlight' = grass mask baked into this snapshot;
        // 'lawn' = lawn area claim that fell back to the outline;
        // 'yard' = mosquito outline — turf + beds (owner 2026-08-11);
        // 'interior' = building footprint + interior wash (owner 2026-07-29).
        captureMode: lawnMode
          ? (yardMode ? 'yard' : (lawnMask ? 'lawn_highlight' : 'lawn'))
          : (interior ? 'interior' : 'perimeter'),
        ...(expectedPropertyId !== undefined ? { expectedPropertyId } : {}),
        ...(openVisitOnly ? { openVisitOnly: true } : {}),
      }));
      const token = getAdminAuthToken();
      const res = await fetch(`${API}/api/tech/services/${serviceId}/treatment-zone`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        body: fd,
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      savedOnceRef.current = true;
      setSaveState('saved');
      setExisting(data.treatmentZone || null);
      // Let the host prefill from the trace (e.g. perimeter-spray Linear ft
      // on the completion card) without refetching the row it just saved.
      onSaved?.(data.treatmentZone || null);
    } catch (err) {
      setSaveState(err.message || 'Save failed');
    }
  }, [mapState, points, closed, totalFeet, address, serviceId, onSaved, lawnMode, yardMode, interior, expectedPropertyId, openVisitOnly]);
  // The snapshot is drawn into an image, at times after a fetch of the map,
  // before its upload starts, so no save is open yet: the save holds an
  // out-of-date tab's reload until it settles (lib/reloadHolds.js).
  const save = useCallback(() => holdReloadWhileSending('zone-map', saveSnapshot), [saveSnapshot]);

  useEffect(() => {
    // Back to trace = the trace may change; the next Play must save fresh.
    if (step === 'trace') savedOnceRef.current = false;
  }, [step]);

  useEffect(() => {
    if (step !== 'play' || mapState.status !== 'ready') return undefined;
    const canvas = canvasRef.current;
    if (!canvas) return undefined;
    const alreadySaved = savedOnceRef.current;
    if (!alreadySaved) {
      setSaveState(null);
      setLawnRender(null);
    }
    // Lawn animates too (owner 2026-07-30 "now lets do it for lawn"): the
    // outline draws itself with the mascot riding the tip, then breathes —
    // outlineMode keeps the no-smoke lawn ruling; the spray path is untouched.
    setStatus({ phase: 'spraying', pct: 0, feet: 0 });
    const totalPx = pathLengthPx(points, closed);
    const lastEmit = { ts: 0 };
    const engine = startSprayEngine({
      canvas,
      width: MAP_WIDTH,
      height: MAP_HEIGHT,
      points,
      closed,
      mistColor: MIST_COLOR,
      headColor: HEAD_COLOR,
      logoImage: logoRef.current,
      interior: !lawnMode && interior,
      outlineMode: lawnMode,
      baseImage: mapState.image,
      // Lawn is a highlight fade-in — quick; the fallback outline draw and
      // the spray keep their pacing.
      durationMs: lawnMode
        ? 2200
        : Math.round(Math.min(8000, Math.max(6000, totalPx * 3))),
      totalFeet,
      reducedMotion: window.matchMedia('(prefers-reduced-motion: reduce)').matches,
      onStatus: (s) => {
        const now = performance.now();
        if (s.phase === 'spraying' && now - lastEmit.ts < 100) return;
        lastEmit.ts = now;
        setStatus((prev) => (prev.phase === s.phase && prev.pct === s.pct ? prev : s));
      },
      onSettled: () => {},
    });
    // Save IMMEDIATELY — the on-screen spray is presentation. Waiting for the
    // animation to finish let an impatient Done/backdrop tap unmount the
    // modal before onSettled fired, silently losing the trace. save() builds
    // its own fully-settled band offscreen (home-aligned when applicable).
    // Replay after a SUCCESSFUL save restarts only the animation — no
    // re-POST/S3 replace/PDF cache bust (codex P2 #3075); a failed save
    // retries on Replay.
    if (!alreadySaved) save();
    return () => engine.stop();
    // deps intentionally omit `save`: points/closed/map are frozen while playing
  }, [step, runKey, mapState.status]);

  const settled = status.phase !== 'spraying';
  const statusText = lawnMode
    ? (settled
      ? (yardMode
        ? `Treated yard outlined — ${Math.round(totalFeet)} linear ft`
        : (lawnRender === 'outline'
          ? `Treated lawn area outlined — ${Math.round(totalFeet)} linear ft`
          : `Lawn areas highlighted — ${Math.round(totalFeet)} ft boundary`))
      : (yardMode
        ? 'Outlining the treated yard…'
        : (lawnRender === 'outline' ? 'Outlining the treated lawn…' : 'Highlighting the lawn…')))
    : settled
      ? (interior
        ? `Home protected — interior + ${Math.round(totalFeet)} linear ft perimeter`
        : `Barrier set — ${Math.round(totalFeet)} linear ft treated`)
      : `Applying perimeter barrier — ${Math.round(status.pct * 100)}%`;

  // Every close path locks while the upload is in flight (same reason
  // Back/Replay/Done do): closing lets the tech reopen and re-save, and the
  // OLDER in-flight POST could land last and overwrite the newer perimeter.
  const saving = saveState === 'saving';
  const guardedClose = () => {
    if (!saving) onClose();
  };

  const dialogRef = useModalFocus(!inline, guardedClose);
  useLockBodyScroll(!inline);

  const mapFrame = (children, extraStyle) => (
    <div
      ref={traceRef}
      onPointerDown={handleTracePointer}
      onPointerMove={handleTraceMove}
      onPointerUp={handleTraceUp}
      onPointerCancel={handleTraceUp}
      style={{
        position: 'relative',
        width: '100%',
        aspectRatio: '4 / 3',
        borderRadius: 12,
        overflow: 'hidden',
        background: T.mapBackdrop,
        border: `1px solid ${T.border}`,
        ...extraStyle,
      }}
    >
      <img
        src={mapState.url}
        alt={`Satellite view of ${customerName || 'the property'}`}
        draggable={false}
        style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', display: 'block' }}
      />
      {children}
    </div>
  );

  const card = (
      <div ref={dialogRef}
        className={`tech-treatment-zone ${fieldPortalClass}`}
        role={inline ? 'region' : 'dialog'}
        aria-modal={inline ? undefined : 'true'}
        aria-label="Treatment Zone"
        tabIndex={-1}
        onClick={(e) => e.stopPropagation()}
        style={inline ? {
          background: T.bg, width: '100%', borderRadius: 12,
          boxSizing: 'border-box', padding: 12,
          border: `1px solid ${T.border}`,
          fontFamily: T.font,
        } : {
          background: T.bg, width: '100%', maxWidth: 560,
          borderTopLeftRadius: 16, borderTopRightRadius: 16,
          boxSizing: 'border-box', padding: 16, paddingBottom: 'calc(16px + env(safe-area-inset-bottom, 0px))', maxHeight: 'min(92vh, 100%)', overflowY: 'auto',
          border: `1px solid ${T.border}`,
          fontFamily: T.font,
        }}
      >
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 }}>
          <h2 style={{
            margin: 0, fontSize: 18, fontWeight: strong, color: T.text,
            fontFamily: LIGHT.font,
          }}>
            Treatment Zone
          </h2>
          <button
            onClick={guardedClose}
            aria-label="Close treatment zone"
            disabled={saving}
            style={{
              background: 'transparent', border: 'none', color: T.muted,
              fontSize: 24, cursor: saving ? 'wait' : 'pointer',
              opacity: saving ? 0.4 : 1, padding: '0 4px', lineHeight: 1,
            }}
          >×</button>
        </div>
        {customerName && (
          <p style={{ margin: '0 0 12px', fontSize: smallText, color: T.muted }}>{customerName}</p>
        )}

        {existing && step === 'trace' && points.length === 0 && (
          <div style={{
            background: T.noticeBg, border: `1px solid ${T.noticeBorder}`,
            color: T.noticeText, padding: '8px 10px', borderRadius: 6,
            fontSize: smallText, marginBottom: 12,
          }}>
            Already traced ({existing.linear_ft ?? '?'} linear ft). Tracing again replaces it.
          </div>
        )}

        {mapState.status === 'loading' && (
          <p style={{ color: T.muted, fontSize: 14, textAlign: 'center', padding: 40 }}>
            Loading satellite photo…
          </p>
        )}
        {mapState.status === 'error' && (
          <div style={{
            background: T.redBg, border: `1px solid ${T.red}`, color: T.red,
            padding: '10px 12px', borderRadius: 6, fontSize: 14,
          }}>
            {mapState.message}
          </div>
        )}

        {mapState.status === 'ready' && step === 'trace' && (
          <>
            <p style={{ margin: '0 0 10px', fontSize: smallText, color: T.muted }}>
              {points.length === 0
                ? (lawnMode
                  ? (yardMode
                    ? 'Auto-trace the yard outline — lawn and landscape beds — or tap the photo to drop points yourself. Photo too tight? Tap − to zoom out.'
                    : 'Auto-trace the lawn outline, or tap the photo to drop points yourself. Photo too tight? Tap − to zoom out.')
                  : 'Auto-trace the building outline (pool cage included), or tap the photo to drop points yourself. Photo too tight? Tap − to zoom out.')
                : 'Tap the photo to drop points along the treated line. Drag any point to adjust it.'}
              {points.length >= 3 && !closed ? ' Tap the first point again to close the loop.' : ''}
            </p>
            {lawnMode && !yardMode ? (
              <p style={{ margin: '0 0 10px', fontSize: smallText, fontWeight: 500, color: T.muted }}>
                Trace the grass only — leave the house, driveway and pool out.
              </p>
            ) : null}
            {suggestNote ? (
              <p style={{ margin: '0 0 10px', fontSize: smallText, fontWeight: 500, color: T.accent }}>{suggestNote}</p>
            ) : null}
            {mapFrame(
              <>
              <svg
                viewBox={`0 0 ${MAP_WIDTH} ${MAP_HEIGHT}`}
                aria-hidden="true"
                style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', pointerEvents: 'none' }}
              >
                {/* Closed loop pulses (owner 2026-07-29): dashed while
                    tracing, solid + breathing once the loop completes. The
                    brand-navy line rides a white casing — navy alone sinks
                    into satellite imagery. */}
                {closed && (
                  <style>{'@keyframes tzLoopPulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.25; } }'}</style>
                )}
                {points.length > 1 && (
                  <g style={closed ? { animation: 'tzLoopPulse 2s ease-in-out infinite' } : undefined}>
                    {[
                      { stroke: '#FFFFFF', width: closed ? 16 : 10, opacity: 0.85 },
                      { stroke: MIST_COLOR, width: closed ? 9 : 5, opacity: 1 },
                    ].map((line) => (
                      <polyline
                        key={line.stroke}
                        points={(closed ? [...points, points[0]] : points).map((p) => `${p.x},${p.y}`).join(' ')}
                        fill="none"
                        stroke={line.stroke}
                        strokeOpacity={line.opacity}
                        strokeWidth={line.width}
                        strokeDasharray={closed ? undefined : '14 12'}
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      />
                    ))}
                  </g>
                )}
                {points.map((p, i) => (
                  <g key={i}>
                    {i === 0 && points.length >= 3 && !closed && (
                      <circle cx={p.x} cy={p.y} r={20} fill="none" stroke={HEAD_COLOR} strokeWidth={3} />
                    )}
                    <circle
                      cx={p.x} cy={p.y} r={8}
                      fill={i === 0 ? HEAD_COLOR : MIST_COLOR}
                      stroke="#fff" strokeWidth={2.5}
                    />
                  </g>
                ))}
              </svg>
              <div style={{ position: 'absolute', top: 8, right: 8, display: 'flex', flexDirection: 'column', gap: 6 }}>
                {[
                  { label: '+', delta: 1, blocked: mapState.zoom >= mapState.maxZoom },
                  { label: '−', delta: -1, blocked: mapState.zoom <= MIN_TRACE_ZOOM },
                ].map(({ label, delta, blocked }) => (
                  <button
                    key={label}
                    type="button"
                    aria-label={delta > 0 ? 'Zoom in' : 'Zoom out'}
                    disabled={blocked || zoomBusy}
                    // The frame's pointerdown drops trace points — the zoom
                    // buttons must never bubble into it.
                    onPointerDown={(e) => e.stopPropagation()}
                    onClick={(e) => { e.stopPropagation(); changeZoom(delta); }}
                    style={{
                      width: 40, height: 40, borderRadius: 8, border: 'none',
                      background: 'rgba(15,25,35,0.72)', color: '#fff',
                      fontSize: 22, lineHeight: 1, fontWeight: 600,
                      cursor: blocked || zoomBusy ? 'default' : 'pointer',
                      opacity: blocked ? 0.35 : 1, touchAction: 'manipulation',
                    }}
                  >
                    {label}
                  </button>
                ))}
              </div>
              </>,
              { cursor: 'crosshair', touchAction: 'none' },
            )}
            <p style={{ margin: '10px 0', fontSize: smallText, fontWeight: strong, color: T.text }}>
              {points.length} point{points.length === 1 ? '' : 's'}
              {points.length > 1 ? ` · ~${Math.round(totalFeet)} linear ft` : ''}
              {closed ? ' · loop closed' : ''}
            </p>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <button
                style={btnStyle('ghost', suggesting || zoomBusy || points.length > 0)}
                disabled={suggesting || zoomBusy || points.length > 0}
                onClick={handleAutoTrace}
              >
                {suggesting ? 'Detecting…' : 'Auto-trace'}
              </button>
              <button
                style={btnStyle('ghost', points.length === 0 || zoomBusy || suggesting)}
                disabled={points.length === 0 || zoomBusy || suggesting}
                onClick={() => {
                  if (closed) { setClosed(false); return; }
                  setPoints((prev) => prev.slice(0, -1));
                  if (points.length === 1) setSuggestNote('');
                }}
              >
                {closed ? 'Reopen loop' : 'Undo point'}
              </button>
              <button
                style={btnStyle('ghost', points.length < 3 || closed || zoomBusy || suggesting)}
                disabled={points.length < 3 || closed || zoomBusy || suggesting}
                onClick={() => setClosed(true)}
              >
                Close loop
              </button>
              {/* A lawn OUTLINE is an area claim — it needs a closed loop of
                  3+ points before it can be set; an open 2-point line would
                  save captureMode 'lawn' and read as a treated lawn area on
                  the report (codex P2 #3038). Interior spray is an area
                  claim too, so it carries the same closed-loop gate.
                  Plain perimeter keeps its open-path spray behavior. */}
              <button
                style={btnStyle('primary', zoomBusy || suggesting || ((lawnMode || interior) ? (points.length < 3 || !closed) : points.length < 2))}
                disabled={zoomBusy || suggesting || ((lawnMode || interior) ? (points.length < 3 || !closed) : points.length < 2)}
                onClick={() => setStep('play')}
              >
                {lawnMode ? 'Set outline' : 'Play spray'}
              </button>
            </div>
            {!lawnMode && (
              /* Interior spray showcase (owner 2026-07-29): also flood the
                 traced footprint with the brand-blue wash on the report. */
              <label style={{
                display: 'flex', alignItems: 'center', gap: 8, margin: '10px 0 0',
                fontSize: smallText, color: T.text, cursor: 'pointer', width: 'fit-content',
              }}>
                <input
                  type="checkbox"
                  checked={interior}
                  onChange={(e) => setInterior(e.target.checked)}
                  style={{ width: 18, height: 18, accentColor: LIGHT.accent }}
                />
                Interior spray too — shade the whole home as treated
              </label>
            )}
            {(lawnMode || interior) && points.length >= 3 && !closed && (
              <p style={{ margin: '8px 0 0', fontSize: smallText, color: T.muted }}>
                Tap Close loop to finish the {lawnMode ? 'lawn outline' : 'home footprint'}.
              </p>
            )}
          </>
        )}

        {mapState.status === 'ready' && step === 'play' && (
          <>
            {mapFrame(
              <canvas
                ref={canvasRef}
                aria-hidden="true"
                style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', pointerEvents: 'none' }}
              />,
            )}
            <p style={{
              margin: '10px 0', fontSize: 14, fontWeight: strong,
              color: settled ? T.ok : T.text,
            }}>
              {statusText}
            </p>
            {saveState === 'saving' && (
              <p style={{ margin: '0 0 10px', fontSize: smallText, color: T.muted }}>Saving to the service report…</p>
            )}
            {saveState === 'saved' && (
              <p style={{ margin: '0 0 10px', fontSize: smallText, color: T.ok }}>
                Saved — this map now appears on the customer&apos;s service report.
              </p>
            )}
            {saveState && saveState !== 'saving' && saveState !== 'saved' && (
              <div style={{
                background: T.redBg, border: `1px solid ${T.red}`, color: T.red,
                padding: '8px 10px', borderRadius: 6, fontSize: smallText, marginBottom: 10,
              }}>
                {saveState}
              </div>
            )}
            {/* Back/Replay lock while the upload is in flight: re-tracing or
                replaying mid-save could let the OLDER request land last and
                overwrite the newer perimeter on the report. */}
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <button
                style={btnStyle('ghost', saveState === 'saving')}
                disabled={saveState === 'saving'}
                onClick={() => setStep('trace')}
              >
                Back to trace
              </button>
              {/* Lawn replays too now that the outline animates (2026-07-30). */}
              <button
                style={btnStyle('ghost', saveState === 'saving')}
                disabled={saveState === 'saving'}
                onClick={() => setRunKey((k) => k + 1)}
              >
                Replay
              </button>
              <button
                style={btnStyle('primary', saveState === 'saving')}
                disabled={saveState === 'saving'}
                onClick={onClose}
              >
                {saveState === 'saving' ? 'Saving…' : 'Done'}
              </button>
            </div>
          </>
        )}
      </div>
  );
  if (inline) return card;
  // Portaled: on the Customers page a fixed overlay inside the scroll area paints under the phone's top and tab bars.
  return createPortal(
    <div
      className={[adminPortalClass, fieldPortalClass, 'tech-tz-modal-root'].filter(Boolean).join(' ')}
      onClick={(event) => { event.stopPropagation(); guardedClose(); }}
      style={{
        position: 'fixed', inset: 0, background: T.scrim,
        display: 'flex', alignItems: 'flex-end', justifyContent: 'center',
        boxSizing: 'border-box',
        paddingTop: 'calc(12px + env(safe-area-inset-top, 0px))',
        paddingLeft: 'env(safe-area-inset-left, 0px)',
        paddingRight: 'env(safe-area-inset-right, 0px)',
        zIndex: 1000,
      }}
    >
      {card}
    </div>,
    document.body,
  );
}
