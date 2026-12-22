// Where the termite stations go: suggested spots on a ring around the building
// outline, and the longest gap between the stations actually marked. Pure
// geometry in feet; the outline and its limits come from
// GET /admin/dispatch/maps/station-outline (server/services/station-outline.js).

// Stations sit out from the wall, so spacing is measured on this outer ring.
// Measured on the wall itself, a 20 ft plan leaves gaps over 20 ft.
const RING_OFFSET_FT = 3;
// Jogs smaller than this are drawn straight, so the ring cannot fold on itself.
const SIMPLIFY_FT = 3;
// More than this is not a house (a condo block, a wrong building): no plan.
const MAX_SUGGESTED = 40;

const dist = (a, b) => Math.hypot(b.x - a.x, b.y - a.y);

function nearestOnSegment(p, a, b) {
  const len2 = (b.x - a.x) ** 2 + (b.y - a.y) ** 2;
  const t = len2 ? Math.min(1, Math.max(0, ((p.x - a.x) * (b.x - a.x) + (p.y - a.y) * (b.y - a.y)) / len2)) : 0;
  const at = { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t };
  return { t, d: dist(p, at) };
}

function simplify(points) {
  let ring = points.filter((p, i) => dist(p, points[(i + 1) % points.length]) > 0.01);
  for (;;) {
    const drop = ring.findIndex((p, i) => nearestOnSegment(
      p, ring[(i + ring.length - 1) % ring.length], ring[(i + 1) % ring.length],
    ).d < SIMPLIFY_FT);
    if (drop < 0 || ring.length <= 4) return ring;
    ring = ring.filter((_, i) => i !== drop);
  }
}

const signedArea = (ring) => ring.reduce((sum, p, i) => {
  const q = ring[(i + 1) % ring.length];
  return sum + (p.x * q.y - q.x * p.y) / 2;
}, 0);

function offsetRing(ring) {
  const out = signedArea(ring) > 0 ? 1 : -1;
  const normals = ring.map((p, i) => {
    const q = ring[(i + 1) % ring.length];
    const len = dist(p, q);
    return { x: (out * (q.y - p.y)) / len, y: (-out * (q.x - p.x)) / len };
  });
  return ring.map((p, i) => {
    const a = normals[(i + ring.length - 1) % ring.length];
    const b = normals[i];
    // Miter join, limited so a sharp corner cannot throw a station far out.
    const k = RING_OFFSET_FT / Math.max(0.5, 1 + a.x * b.x + a.y * b.y);
    return { x: p.x + (a.x + b.x) * k, y: p.y + (a.y + b.y) * k };
  });
}

function walk(ring) {
  let at = 0;
  const edges = ring.map((a, i) => {
    const b = ring[(i + 1) % ring.length];
    const edge = { a, b, start: at, length: dist(a, b) };
    at += edge.length;
    return edge;
  });
  return { edges, length: at };
}

function pointAt({ edges }, ft) {
  const edge = edges.find((e) => ft <= e.start + e.length) || edges[edges.length - 1];
  const t = edge.length ? (ft - edge.start) / edge.length : 0;
  return { x: edge.a.x + (edge.b.x - edge.a.x) * t, y: edge.a.y + (edge.b.y - edge.a.y) * t };
}

function positionOn({ edges }, p) {
  let best = { d: Infinity, at: 0 };
  edges.forEach((e) => {
    const { t, d } = nearestOnSegment(p, e.a, e.b);
    if (d < best.d) best = { d, at: e.start + t * e.length };
  });
  return best.at;
}

const wallDistance = (ring, p) => Math.min(...ring.map((a, i) => nearestOnSegment(p, a, ring[(i + 1) % ring.length]).d));

// The plan for one outline, or null when it cannot be trusted (then the
// technician marks the stations by hand, as without a plan).
export function buildStationPlan(outline) {
  if (!outline?.available || !(outline.feetPerNormX > 0) || !(outline.feetPerNormY > 0)) return null;
  const toFeet = (p) => ({ x: p.x * outline.feetPerNormX, y: p.y * outline.feetPerNormY });
  const building = outline.points.map(toFeet);
  const wall = simplify(building);
  if (wall.length < 4) return null;
  const path = walk(offsetRing(wall));
  const count = Math.max(outline.minStations, Math.ceil(path.length / outline.maxSpacingFt));
  if (count > MAX_SUGGESTED) return null;
  const feet = Array.from({ length: count }, (_, i) => pointAt(path, (path.length * i) / count));
  const spots = feet.map((p) => ({ cx: p.x / outline.feetPerNormX, cy: p.y / outline.feetPerNormY }));
  // A spot off the photo or against the building means the outline folded.
  const usable = spots.every((s) => s.cx > 0 && s.cx < 1 && s.cy > 0 && s.cy < 1)
    && feet.every((p) => wallDistance(building, p) > RING_OFFSET_FT / 2);
  return usable ? { spots, path, toFeet, maxSpacingFt: outline.maxSpacingFt } : null;
}

const stationFeet = (plan, shape) => plan.toFeet({ x: shape.cx, y: shape.cy });

// Suggested spots no marked station has taken. Each station takes the spot
// closest to it, so dragging a station does not bring its spot back.
export function openSpots(plan, shapes) {
  const pairs = shapes.flatMap((shape, pin) => plan.spots.map((spot, i) => (
    { pin, i, d: dist(stationFeet(plan, shape), stationFeet(plan, spot)) }
  ))).sort((a, b) => a.d - b.d);
  const pins = new Set();
  const taken = new Set();
  pairs.forEach(({ pin, i }) => {
    if (pins.has(pin) || taken.has(i)) return;
    pins.add(pin);
    taken.add(i);
  });
  return plan.spots.filter((_, i) => !taken.has(i));
}

// The longest gap between neighbors around the house: the longer of the walk
// along the ring and the straight line, so a station moved outward counts.
export function longestGapFt(plan, shapes) {
  if (shapes.length < 2) return null;
  const stops = shapes
    .map((shape) => ({ p: stationFeet(plan, shape), at: positionOn(plan.path, stationFeet(plan, shape)) }))
    .sort((a, b) => a.at - b.at);
  return Math.max(...stops.map((stop, i) => {
    const next = stops[(i + 1) % stops.length];
    const along = (next.at - stop.at + plan.path.length) % plan.path.length;
    return Math.max(along, dist(stop.p, next.p));
  }));
}
