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

// `byPicture` looks for the picture a finger is on (layoutPins `at` and `half`), then
// for the nearest one; without it, for the nearest saved spot.
export function findNearestPin(pinned, pt, { byPicture = false, radiusPx = STATION_TAP_RADIUS_PX, rect = null, view = STATION_FULL_VIEW, excludeKey = null } = {}) {
  if (!pt) return null;
  let best = null;
  let bestDist = Infinity;
  let onPicture = false;
  pinned.forEach((station) => {
    if (!station?.shape || (excludeKey != null && station.key === excludeKey)) return;
    const spot = (byPicture && station.at) || { x: station.shape.cx * STATION_FRAME_W, y: station.shape.cy * STATION_FRAME_H };
    const dx = spot.x - pt.x * STATION_FRAME_W;
    const dy = spot.y - pt.y * STATION_FRAME_H;
    const dist = Math.sqrt(dx * dx + dy * dy);
    const inside = Boolean(byPicture && station.half && Math.abs(dx) <= station.half.x && Math.abs(dy) <= station.half.y);
    if (inside === onPicture ? dist < bestDist : inside) {
      onPicture = inside;
      best = station;
      bestDist = dist;
    }
  });
  const viewScale = view.w / STATION_FRAME_W;
  const unitsPerClientPx = rect?.width ? view.w / rect.width : viewScale;
  return onPicture || bestDist <= radiusPx * unitsPerClientPx ? best : null;
}

// Whether a tap to place a station lands on another one: on its picture, or on its
// saved spot, which the picture stands beside.
export function tapHitsStation(pinned, pt, { ownKey = null, ...where } = {}) {
  return [true, false].some((byPicture) => {
    const hit = findNearestPin(pinned, pt, { ...where, byPicture });
    return Boolean(hit) && hit.key !== ownKey;
  });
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
  const pinHit = allowPinMove ? findNearestPin(pinned, pt, { byPicture: true, radiusPx: STATION_TAP_RADIUS_PX, rect, view }) : null;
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

// The product pictures' size on the map, in map units (the photo is 640 x 340) at
// full view, and how much of the picture may lap over the saved spot.
const PRODUCTS = {
  termite: { width: 28, height: 41, lap: 5 },
  rodent: { width: 53, height: 33, lap: 9 },
};
const PLAIN_PIN_RADIUS = 17;
// Room around a picture for its outline and status mark.
const PICTURE_MARGIN = 10;
// Half the room a two-digit number takes.
const NUMBER_HALF = { x: 13, y: 9 };
const within = (value, inset, size) => Math.min(size - inset, Math.max(inset, value));

export const productOf = (program) => (Object.hasOwn(PRODUCTS, program) ? PRODUCTS[program] : null);

// The ring around a selected pin.
export function pinRingRadius(program) {
  const product = productOf(program);
  return product ? Math.max(product.width, product.height) / 2 + 9 : PLAIN_PIN_RADIUS;
}

// Holds every picture whole inside the photo. One that would hide a neighbor's number,
// or have its own hidden, takes the nearest free place; the rest stay where they are.
function keepReadable(spots, { width, height }, scale) {
  const inPhoto = ({ x, y }) => ({
    x: within(x, (width / 2 + PICTURE_MARGIN) * scale, STATION_FRAME_W),
    y: within(y, (height / 2 + PICTURE_MARGIN) * scale, STATION_FRAME_H),
  });
  const gap = { x: (width / 2 + NUMBER_HALF.x) * scale, y: (height / 2 + NUMBER_HALF.y) * scale };
  const placed = [];
  const isFree = (spot) => placed.every((other) => Math.abs(other.x - spot.x) >= gap.x || Math.abs(other.y - spot.y) >= gap.y);
  spots.map(inPhoto).forEach((wanted) => {
    let spot = wanted;
    for (let step = 1; step <= 600 && !isFree(spot); step += 1) {
      // Rings of 16 places, each ring 4 units wider.
      const reach = Math.ceil(step / 16) * 4 * scale;
      const angle = (step % 16) * (Math.PI / 8);
      spot = inPhoto({ x: wanted.x + reach * Math.cos(angle), y: wanted.y + reach * Math.sin(angle) });
    }
    placed.push(isFree(spot) ? spot : wanted);
  });
  return placed;
}

// Where each pin's picture is drawn, in map units, by the pins' own order. A
// product picture is far bigger than the station, so it stands just outside its
// spot, away from the middle of the group (the house): it never covers the wall
// the station sits on. The saved spot itself does not change. Fewer than three
// pins say nothing about where the house is, so those are drawn on the spot.
// Then the pictures are kept inside the photo and off each other's numbers.
export function pictureSpots(shapes, program, scale = 1) {
  const spots = shapes.map(({ cx, cy }) => ({ x: cx * STATION_FRAME_W, y: cy * STATION_FRAME_H }));
  const product = productOf(program);
  if (!product) return spots;
  if (spots.length < 3) return keepReadable(spots, product, scale);
  const box = boxOf(spots);
  const middle = { x: (box.x0 + box.x1) / 2, y: (box.y0 + box.y1) / 2 };
  const outside = spots.map(({ x, y }) => {
    const away = Math.hypot(x - middle.x, y - middle.y);
    if (away < 1) return { x, y };
    const nx = (x - middle.x) / away;
    const ny = (y - middle.y) / away;
    const push = Math.max(0, (Math.abs(nx) * product.width + Math.abs(ny) * product.height) / 2 - product.lap) * scale;
    return { x: x + nx * push, y: y + ny * push };
  });
  return keepReadable(outside, product, scale);
}

// The stations that have a pin, each with `at`, where its picture goes, and `half`, half
// its size, in the order
// they are painted: top of the photo first, so a station lower down stands in front
// and no number hides behind the one above it.
export function layoutPins(stations, program, scale = 1) {
  const pinned = stations.filter((station) => station.shape);
  const spots = pictureSpots(pinned.map((station) => station.shape), program, scale);
  const product = productOf(program);
  const half = product && { x: (product.width / 2) * scale, y: (product.height / 2) * scale };
  return pinned.map((station, index) => ({ ...station, at: spots[index], half })).sort((a, b) => a.at.y - b.at.y);
}

function boxOf(spots) {
  const xs = spots.map((spot) => spot.x);
  const ys = spots.map((spot) => spot.y);
  return { x0: Math.min(...xs), x1: Math.max(...xs), y0: Math.min(...ys), y1: Math.max(...ys) };
}

// The part of the photo to open on: every product pin with room for its picture,
// no closer than twice the full view. Traps open on the whole photo, as before.
export function framedView(stations, program) {
  const shapes = stations.map((station) => station.shape).filter(Boolean);
  if (!productOf(program) || shapes.length < 3) return STATION_FULL_VIEW;
  const box = boxOf(pictureSpots(shapes, program));
  const needed = Math.max((box.x1 - box.x0 + 70) / STATION_FRAME_W, (box.y1 - box.y0 + 60) / STATION_FRAME_H);
  const share = Math.min(1, Math.max(0.5, needed));
  const w = STATION_FRAME_W * share;
  const h = STATION_FRAME_H * share;
  return clampStationView({ x: (box.x0 + box.x1 - w) / 2, y: (box.y0 + box.y1 - h) / 2, w, h });
}

// A read-only map's pins: the part of the photo it shows, and each pin's picture in it.
export function framedPins(stations, program) {
  const placed = stations.map((station, index) => ({ ...station, index, shape: { cx: station.cx, cy: station.cy } }));
  const frame = framedView(placed, program);
  const scale = frame.w / STATION_FRAME_W;
  return { frame, scale, pins: layoutPins(placed, program, scale) };
}
