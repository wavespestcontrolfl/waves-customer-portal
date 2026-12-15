// Pure geometry & collision helpers for StationMarkingStep (termite bait
// stations, rodent bait boxes, and rodent traps). Kept separate so pointer
// drag, nudge clamping, and tight-corner overlap guards stay easy to unit-test
// and keep SchedulePage complexity low.

export const STATION_FRAME_W = 640;
export const STATION_FRAME_H = 340;
export const STATION_TAP_RADIUS_PX = 22;
// Smaller visual overlap radius when dragging a pin into tight corners
// (e.g. two rodent traps beside a garage door) while still blocking stacked
// centers that server-side positionKey would reject or skip.
export const STATION_DRAG_OVERLAP_PX = 10;
export const STATION_DRAG_SLOP = 6;
export const STATION_NUDGE_FRAME_PX = 6;
export const STATION_MAX_ZOOM = 4;
export const STATION_ZOOM_STEP = 2;
export const STATION_FULL_VIEW = Object.freeze({
  x: 0,
  y: 0,
  w: STATION_FRAME_W,
  h: STATION_FRAME_H,
});

export function clampNorm(value) {
  const clamped = Math.min(1, Math.max(0, Number(value) || 0));
  return Math.round(clamped * 100000) / 100000;
}

export function clampStationView(view) {
  const round = (n) => Math.round(n * 100) / 100;
  return {
    ...view,
    x: round(Math.min(Math.max(0, view.x), STATION_FRAME_W - view.w)),
    y: round(Math.min(Math.max(0, view.y), STATION_FRAME_H - view.h)),
  };
}

export function svgPointFromClient({ clientX, clientY, rect, view }) {
  if (!rect?.width || !rect?.height) return null;
  const frameX = view.x + ((clientX - rect.left) / rect.width) * view.w;
  const frameY = view.y + ((clientY - rect.top) / rect.height) * view.h;
  return {
    x: clampNorm(frameX / STATION_FRAME_W),
    y: clampNorm(frameY / STATION_FRAME_H),
  };
}

export function findNearestPin(pinned, pt, { radiusPx = STATION_TAP_RADIUS_PX, rect = null, view = STATION_FULL_VIEW, excludeKey = null } = {}) {
  if (!pt) return null;
  let best = null;
  let bestDist = Infinity;
  pinned.forEach((station) => {
    if (!station?.shape || (excludeKey != null && station.key === excludeKey)) return;
    const dx = (station.shape.cx - pt.x) * STATION_FRAME_W;
    const dy = (station.shape.cy - pt.y) * STATION_FRAME_H;
    const dist = Math.sqrt(dx * dx + dy * dy);
    if (dist < bestDist) {
      best = station;
      bestDist = dist;
    }
  });
  const viewScale = view.w / STATION_FRAME_W;
  const unitsPerClientPx = rect?.width ? view.w / rect.width : viewScale;
  return bestDist <= radiusPx * unitsPerClientPx ? best : null;
}

export function overlapsOtherPin(pinned, pt, { excludeKey = null, rect = null, view = STATION_FULL_VIEW } = {}) {
  if (!pt) return false;
  const exactHit = pinned.some((station) => (
    station?.shape
    && (excludeKey == null || station.key !== excludeKey)
    && Math.abs(station.shape.cx - pt.x) < 0.0005
    && Math.abs(station.shape.cy - pt.y) < 0.0005
  ));
  if (exactHit) return true;
  return Boolean(findNearestPin(pinned, pt, {
    radiusPx: STATION_DRAG_OVERLAP_PX,
    rect,
    view,
    excludeKey,
  }));
}

export function nudgeStationPoint(shape, dirX, dirY, view = STATION_FULL_VIEW) {
  if (!shape) return null;
  const viewScale = view.w / STATION_FRAME_W;
  const stepX = (dirX * STATION_NUDGE_FRAME_PX * viewScale) / STATION_FRAME_W;
  const stepY = (dirY * STATION_NUDGE_FRAME_PX * viewScale) / STATION_FRAME_H;
  return {
    x: clampNorm(shape.cx + stepX),
    y: clampNorm(shape.cy + stepY),
  };
}

// Compute the dragged pin's center from its initial origin plus pointer
// displacement, preserving the initial grab offset within the 22px tap radius
// so small drags never snap or reverse direction.
export function draggedPinPoint(gesture, clientX, clientY) {
  if (!gesture?.rect?.width || !gesture?.rect?.height || !gesture?.origin) return null;
  const dxNorm = (((clientX - gesture.clientX) / gesture.rect.width) * gesture.view.w) / STATION_FRAME_W;
  const dyNorm = (((clientY - gesture.clientY) / gesture.rect.height) * gesture.view.h) / STATION_FRAME_H;
  return {
    x: clampNorm(gesture.origin.cx + dxNorm),
    y: clampNorm(gesture.origin.cy + dyNorm),
  };
}

export function createStationPointerGesture({ clientX, clientY, pointerId, rect, view, pinned, canPan, allowPinMove }) {
  const pt = svgPointFromClient({ clientX, clientY, rect, view });
  if (!pt) return null;
  const pinHit = allowPinMove ? findNearestPin(pinned, pt, { radiusPx: STATION_TAP_RADIUS_PX, rect, view }) : null;
  if (pinHit?.shape) {
    return {
      kind: 'pin',
      pointerId,
      stationKey: pinHit.key,
      origin: { cx: pinHit.shape.cx, cy: pinHit.shape.cy },
      clientX,
      clientY,
      view,
      rect,
      moved: false,
    };
  }
  if (!canPan) return null;
  return { kind: 'pan', pointerId, clientX, clientY, view, rect, moved: false };
}
