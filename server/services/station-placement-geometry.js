'use strict';

// Where bait stations go around a home. Pure geometry, no network, no model.
//
// Everything is measured in FEET on a flat local frame: x grows east, y grows south, origin at the crop centre.
//   alignRings       slides building outlines onto the roofs in an aerial photo (the FEMA file has the right shapes
//                    but sat 10 to 25 ft off in every Manatee sample).
//   routeAround      the line stations stand on: the outside edge of the house plus everything a station may not be
//                    inside of (pool cage, pool deck, patio), a fixed distance out.
//   placeTermite     19 ft or closer along that line wherever there is soil (owner 2026-12-24: 20 ft, the Trelona label's
//                    most; the last foot is for setting it by hand), and closer when the quote counted more stations.
//   placeRodent      the quoted number against the HOUSE wall, never along the pool cage (owner 2026-12-23): corners,
//                    where the cage meets the house and beside the driveway first, then the middle of the longest gaps,
//                    slid up to 10 ft toward cover and away from the front door.
// The outline is the ROOF edge, 1 to 2 ft outside the wall, so a short offset already stands 2 to 4 ft from the wall.

const CELL_FT = 0.5;
const HALF_FT = 110;
// A house or cage past this would have its line cut off at the grid's edge.
const ROOM_FT = HALF_FT - 10;
const SIZE = Math.round((HALF_FT * 2) / CELL_FT);
const TERMITE_SPACING_FT = 19;
// As close as a quoted number may bring them: a number past that is not this home's.
const TERMITE_CLOSEST_FT = 12;
const TERMITE_LABEL_FT = 20;
const TERMITE_OFFSET_FT = 1.5;
const RODENT_OFFSET_FT = 1;
const WIDE_PAVING_FT = 10;
const CORNER_FT = 4;
const SLIDE_FT = 10;
const DOOR_CLEAR_FT = 5;
const RODENT_APART_FT = 15;
const SOIL_REACH_FT = 60;
const WATER_CLEAR_FT = 10;
const PATIO_REACH_FT = 10;

const toCell = (ft) => Math.floor((ft + HALF_FT) / CELL_FT);
const toFeet = (cell) => (cell + 0.5) * CELL_FT - HALF_FT;
const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);

function polygonArea(points) {
  return Math.abs(points.reduce((sum, a, i) => {
    const b = points[(i + 1) % points.length];
    return sum + a.x * b.y - b.x * a.y;
  }, 0) / 2);
}

function pointInPolygon(p, polygon) {
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i, i += 1) {
    const a = polygon[i];
    const b = polygon[j];
    if ((a.y > p.y) !== (b.y > p.y) && p.x < ((b.x - a.x) * (p.y - a.y)) / (b.y - a.y) + a.x) inside = !inside;
  }
  return inside;
}

/** True when no two walls of the outline cross or lie on each other. */
function isSimplePolygon(points) {
  const side = (a, b, c) => Math.sign((b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x));
  const n = points.length;
  return points.every((a, i) => points.every((c, j) => {
    if (j <= i + 1 || (i === 0 && j === n - 1)) return true;
    const [b, d] = [points[i + 1], points[(j + 1) % n]];
    return !(side(a, b, c) !== side(a, b, d) && side(c, d, a) !== side(c, d, b));
  }));
}

function distanceToPolygonEdge(p, polygon) {
  return polygon.reduce((best, a, i) => {
    const b = polygon[(i + 1) % polygon.length];
    const [dx, dy] = [b.x - a.x, b.y - a.y];
    const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / (dx * dx + dy * dy || 1)));
    return Math.min(best, Math.hypot(p.x - a.x - t * dx, p.y - a.y - t * dy));
  }, Infinity);
}

// ── Lining an outline up with the photo ───────────────────────────────────

// Points every ~1 ft along each outline, with the wall direction at each.
function outlineSamples(ring) {
  return ring.flatMap((a, i) => {
    const b = ring[(i + 1) % ring.length];
    const length = dist(a, b);
    if (length < 3) return [];
    const [ux, uy] = [(b.x - a.x) / length, (b.y - a.y) / length];
    return Array.from({ length: Math.floor(length) }, (_, k) => ({ x: a.x + ux * (k + 0.5), y: a.y + uy * (k + 0.5), nx: -uy, ny: ux }));
  });
}

/** Colour edges of a photo: { width, height, gx, gy } with each pixel's strongest channel gradient, capped so one bright line can't win. */
function edgeField({ data, width, height, channels }) {
  const gx = new Float32Array(width * height);
  const gy = new Float32Array(width * height);
  for (let i = width; i < width * (height - 1); i += 1) {
    let best = 0;
    for (let c = 0; c < 3; c += 1) {
      const dx = data[(i + 1) * channels + c] - data[(i - 1) * channels + c];
      const dy = data[(i + width) * channels + c] - data[(i - width) * channels + c];
      const size = Math.hypot(dx, dy);
      if (size > best) { best = size; gx[i] = dx; gy[i] = dy; }
    }
    const scale = best > 0 ? Math.min(1, 60 / best) / 60 : 0;
    gx[i] *= scale;
    gy[i] *= scale;
  }
  return { width, height, gx, gy };
}

// Mean edge strength across the walls when the outline is moved by (dx, dy) feet.
function shiftScore(samples, field, feetPerPixel, dx, dy) {
  let sum = 0;
  let seen = 0;
  for (const s of samples) {
    const x = Math.round((s.x + dx) / feetPerPixel + field.width / 2);
    const y = Math.round((s.y + dy) / feetPerPixel + field.height / 2);
    if (x < 1 || y < 1 || x >= field.width - 1 || y >= field.height - 1) continue;
    const i = y * field.width + x;
    sum += Math.abs(field.gx[i] * s.nx + field.gy[i] * s.ny);
    seen += 1;
  }
  return seen >= samples.length * 0.6 ? sum / seen : 0;
}

function bestShift(samples, field, feetPerPixel, { centre = { dx: 0, dy: 0 }, reach, step }) {
  const all = [];
  for (let dx = -reach; dx <= reach + 1e-9; dx += step) {
    for (let dy = -reach; dy <= reach + 1e-9; dy += step) {
      all.push({ dx: centre.dx + dx, dy: centre.dy + dy, score: shiftScore(samples, field, feetPerPixel, centre.dx + dx, centre.dy + dy) });
    }
  }
  all.sort((a, b) => b.score - a.score);
  const [best] = all;
  const rival = all.find((s) => Math.hypot(s.dx - best.dx, s.dy - best.dy) > 4) || { score: 0 };
  return { ...best, lead: best.score ? best.score / (rival.score || 1e-9) : 0 };
}

/**
 * The slide that puts the outlines on the roofs. Every outline in the crop shares the file's error, so all of them vote on
 * the coarse slide and each home then settles on its own within 4 ft.
 */
function alignRings(rings, field, feetPerPixel, { reach = 32 } = {}) {
  const sets = rings.map(outlineSamples);
  const inPhoto = ({ x, y }) => Math.max(Math.abs(x), Math.abs(y)) < (field.width * feetPerPixel) / 2 - 10;
  const shared = bestShift(sets.flat().filter(inPhoto), field, feetPerPixel, { reach, step: 1 });
  return sets.map((samples) => bestShift(samples, field, feetPerPixel, { centre: shared, reach: 4, step: 0.5 }))
    .map((own) => ({ ...own, sharedDx: shared.dx, sharedDy: shared.dy, sharedLead: shared.lead }));
}

const slide = (ring, { dx, dy }) => ring.map((p) => ({ x: p.x + dx, y: p.y + dy }));

// ── The line stations stand on ────────────────────────────────────────────

function fillPolygon(grid, polygon) {
  const xs = polygon.map((p) => toCell(p.x));
  const ys = polygon.map((p) => toCell(p.y));
  const [x0, x1] = [Math.max(0, Math.min(...xs)), Math.min(SIZE - 1, Math.max(...xs))];
  const [y0, y1] = [Math.max(0, Math.min(...ys)), Math.min(SIZE - 1, Math.max(...ys))];
  for (let y = y0; y <= y1; y += 1) {
    for (let x = x0; x <= x1; x += 1) if (pointInPolygon({ x: toFeet(x), y: toFeet(y) }, polygon)) grid[y * SIZE + x] = 1;
  }
}

function grow(grid, feet) {
  const r = feet / CELL_FT;
  const reach = Math.ceil(r);
  const offsets = [];
  for (let dy = -reach; dy <= reach; dy += 1) for (let dx = -reach; dx <= reach; dx += 1) if (dx * dx + dy * dy <= r * r) offsets.push([dx, dy]);
  const out = grid.slice();
  const edge = (i) => !grid[i - 1] || !grid[i + 1] || !grid[i - SIZE] || !grid[i + SIZE];
  for (let i = SIZE; i < grid.length - SIZE; i += 1) {
    if (!grid[i] || !edge(i)) continue;
    const [cx, cy] = [i % SIZE, Math.floor(i / SIZE)];
    for (const [dx, dy] of offsets) {
      const [x, y] = [cx + dx, cy + dy];
      if (x >= 0 && y >= 0 && x < SIZE && y < SIZE) out[y * SIZE + x] = 1;
    }
  }
  return out;
}

// Only the piece the house is in: a stray shape elsewhere must not get stations.
function pieceWith(grid, seeds) {
  const out = new Uint8Array(grid.length);
  const stack = seeds.filter((i) => grid[i]);
  stack.forEach((i) => { out[i] = 1; });
  while (stack.length) {
    const i = stack.pop();
    for (const j of [i - 1, i + 1, i - SIZE, i + SIZE]) if (grid[j] && !out[j]) { out[j] = 1; stack.push(j); }
  }
  return out;
}

const AROUND = [[1, 0], [1, 1], [0, 1], [-1, 1], [-1, 0], [-1, -1], [0, -1], [1, -1]];

// Moore tracing of the outside edge, clockwise on screen, then smoothed so its length is a walked length.
function traceOutside(grid) {
  const start = grid.indexOf(1);
  if (start < 0) return [];
  const at = (x, y) => x >= 0 && y >= 0 && x < SIZE && y < SIZE && grid[y * SIZE + x] === 1;
  const path = [];
  let [x, y, dir] = [start % SIZE, Math.floor(start / SIZE), 0];
  do {
    path.push({ x: toFeet(x), y: toFeet(y) });
    let turn = 0;
    while (turn < 8 && !at(x + AROUND[(dir + 5 + turn) % 8][0], y + AROUND[(dir + 5 + turn) % 8][1])) turn += 1;
    if (turn === 8) return path;
    dir = (dir + 5 + turn) % 8;
    [x, y] = [x + AROUND[dir][0], y + AROUND[dir][1]];
  } while ((y * SIZE + x !== start) && path.length < grid.length);
  const window = 3;
  return path.map((_, i) => {
    let [sx, sy] = [0, 0];
    for (let k = -window; k <= window; k += 1) { const p = path[(i + k + path.length) % path.length]; sx += p.x; sy += p.y; }
    return { x: sx / (2 * window + 1), y: sy / (2 * window + 1) };
  });
}

/**
 * A closed line around `blocks`, `offset` ft out, as { points, at: running length to each point, total, water }.
 * A patio or deck counts only as far as 10 ft from the house and cage, so a big deck never carries the line down to a
 * seawall. `water` keeps every station 10 ft from it.
 */
function routeAround(house, blocks, offset, { patios = [], water = [] } = {}) {
  const grid = new Uint8Array(SIZE * SIZE);
  fillPolygon(grid, house);
  const seeds = [];
  grid.forEach((on, i) => { if (on) seeds.push(i); });
  blocks.forEach((b) => fillPolygon(grid, b));
  const near = grow(grid, PATIO_REACH_FT);
  const decks = new Uint8Array(SIZE * SIZE);
  patios.forEach((b) => fillPolygon(decks, b));
  decks.forEach((on, i) => { if (on && near[i]) grid[i] = 1; });
  const points = traceOutside(pieceWith(grow(grid, offset), seeds));
  const at = [];
  let total = 0;
  points.forEach((p, i) => { at.push(total); total += dist(p, points[(i + 1) % points.length]); });
  return { points, at, total, water };
}

function pointAt(route, distance) {
  const d = ((distance % route.total) + route.total) % route.total;
  let [lo, hi] = [0, route.at.length - 1];
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (route.at[mid] <= d) lo = mid; else hi = mid - 1;
  }
  return route.points[lo];
}

// ── Stations ──────────────────────────────────────────────────────────────

const onAny = (p, polygons, margin = 0) => polygons.some((poly) => pointInPolygon(p, poly) || (margin && distanceToPolygonEdge(p, poly) < margin));
const around = (route, a, b) => Math.min(Math.abs(a - b), route.total - Math.abs(a - b));

const isSoil = (route, d, paved) => {
  const p = pointAt(route, d);
  return !onAny(p, paved, 1) && !onAny(p, route.water, WATER_CLEAR_FT);
};

// The closest open soil along the line, looking both ways; null when there is none within reach.
function nearestSoil(route, distance, paved) {
  for (let step = 0; step <= SOIL_REACH_FT; step += 0.5) {
    for (const d of [distance + step, distance - step]) if (isSoil(route, d, paved)) return ((d % route.total) + route.total) % route.total;
  }
  return null;
}

// The line cut into stretches wherever paving is 10 ft or wider: [{ from, feet }]. One stretch with loop: true when nothing cuts it.
function soilStretches(route, paved) {
  const steps = Array.from({ length: Math.floor(route.total * 2) }, (_, i) => isSoil(route, i / 2, paved));
  const runs = [];
  steps.forEach((soil, i) => {
    if (i && soil === steps[i - 1]) runs[runs.length - 1].feet += 0.5;
    else runs.push({ soil, from: i / 2, feet: 0.5 });
  });
  const cuts = runs.filter((r) => !r.soil && r.feet >= WIDE_PAVING_FT);
  if (!cuts.length) return runs.some((r) => r.soil) ? [{ from: 0, feet: route.total, loop: true }] : [];
  return cuts.map((cut, i) => {
    const from = cut.from + cut.feet;
    const to = i + 1 < cuts.length ? cuts[i + 1].from : cuts[0].from + route.total;
    return { from, feet: to - from };
  }).filter((r) => r.feet >= 2);
}

// Even spacing around an unbroken line has a free starting point: take the one that lands on the most corners.
function bestStart(route, count, corners) {
  const gap = route.total / count;
  const hits = (start) => corners.filter((c) => { const off = (((c - start) % gap) + gap) % gap; return Math.min(off, gap - off) < CORNER_FT; }).length;
  return Array.from({ length: Math.ceil(gap) }, (_, i) => i).reduce((best, start) => (hits(start) > hits(best) ? start : best), 0);
}

function evenSpots(route, stretch, corners, spacing) {
  if (stretch.loop) {
    const count = Math.ceil(stretch.feet / spacing);
    const start = bestStart(route, count, corners);
    return Array.from({ length: count }, (_, i) => start + (i * stretch.feet) / count);
  }
  if (stretch.feet < 8) return [stretch.from + stretch.feet / 2];
  const gaps = Math.ceil((stretch.feet - 2) / spacing);
  return Array.from({ length: gaps + 1 }, (_, i) => stretch.from + 1 + (i * (stretch.feet - 2)) / gaps);
}

/** 19 ft or closer along the soil, and never fewer than the quote promised: quotes made before 2026-12-24 counted one per 15 ft. */
function placeTermite(route, house, paved, quoted = 0) {
  for (let spacing = TERMITE_SPACING_FT; ; spacing -= 0.5) {
    const spots = termiteEvery(spacing, route, house, paved);
    if (spots.length >= quoted || spacing <= TERMITE_CLOSEST_FT) return spots;
  }
}

// Wide paving ends a stretch with a station at its edge; a walk just moves one to the closest soil.
function termiteEvery(spacing, route, house, paved) {
  const corners = outerCorners(route, house);
  const spots = [];
  soilStretches(route, paved).flatMap((stretch) => evenSpots(route, stretch, corners, spacing)).forEach((d) => {
    const soil = nearestSoil(route, d, paved);
    if (soil != null && !spots.some((s) => around(route, s, soil) < 3)) spots.push(soil);
  });
  return fillGaps(route, spots.sort((a, b) => a - b), paved);
}

// Moving stations off a walk can leave neighbours over the label's 20 ft: the soil closest to the middle of such a gap gets
// one more, unless all of it is within 3 ft of a neighbour (a wide drive).
function fillGaps(route, spots, paved) {
  for (let i = 0; i < spots.length; i += 1) {
    const feet = (i + 1 < spots.length ? spots[i + 1] : spots[0] + route.total) - spots[i];
    if (feet <= TERMITE_LABEL_FT) continue;
    for (let off = 0; off < feet / 2 - 3; off += 0.5) {
      const d = [spots[i] + feet / 2 + off, spots[i] + feet / 2 - off].find((at) => isSoil(route, at, paved));
      if (d === undefined) continue;
      // The wider half is looked at again.
      return fillGaps(route, [...spots, d % route.total].sort((a, b) => a - b), paved);
    }
  }
  return spots;
}

/** The longest unbroken stretch of the line on pavement and away from water (no station goes by the water): { feet, mid: its halfway point }, or null. */
function longestPaved(route, paved) {
  const steps = Math.floor(route.total);
  const on = Array.from({ length: steps }, (_, d) => pointAt(route, d)).map((p) => onAny(p, paved, 0) && !onAny(p, route.water, WATER_CLEAR_FT));
  let [best, run] = [{ feet: 0, end: 0 }, 0];
  // Twice around: a stretch may cross the line's start.
  for (let d = 0; d < 2 * steps; d += 1) {
    run = on[d % steps] ? Math.min(run + 1, steps) : 0;
    if (run > best.feet) best = { feet: run, end: d };
  }
  return best.feet ? { feet: best.feet, mid: pointAt(route, best.end - best.feet / 2) } : null;
}

// The four outer corners in the house's own direction (its longest wall).
function outerCorners(route, house) {
  const walls = house.map((a, i) => ({ a, b: house[(i + 1) % house.length] }));
  const { a, b } = walls.reduce((best, w) => (dist(w.a, w.b) > dist(best.a, best.b) ? w : best));
  const angle = Math.atan2(b.y - a.y, b.x - a.x);
  const [c, s] = [Math.cos(-angle), Math.sin(-angle)];
  return [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([u, v]) => {
    const reach = (p) => u * (p.x * c - p.y * s) + v * (p.x * s + p.y * c);
    return route.at[route.points.reduce((best, p, i) => (reach(p) > reach(route.points[best]) ? i : best), 0)];
  });
}

const nearest = (p, points) => Math.min(Infinity, ...points.map((q) => dist(p, q)));

// Every half foot of the house wall: can a station stand there, and is it beside something that stops one?
// `outside` is the line around everything (house, cage, patio): wall more than 3 ft inside it is not reachable from the yard.
function wallCells(route, { outside, blocked, paved, avoid }) {
  return Array.from({ length: Math.floor(route.total * 2) }, (_, i) => {
    const p = pointAt(route, i / 2);
    const cage = onAny(p, blocked, 1.5) || nearest(p, outside.points) > 3;
    const drive = !cage && !isSoil(route, i / 2, paved);
    return { d: i / 2, p, cage, drive, open: !cage && !drive && nearest(p, avoid) >= DOOR_CLEAR_FT };
  });
}

// The closest open wall to a cell, within SLIDE_FT.
function openNear(cells, i, reachFt = SLIDE_FT) {
  for (let step = 0; step <= reachFt * 2; step += 1) {
    for (const j of [i + step, i - step]) {
      const cell = cells[((j % cells.length) + cells.length) % cells.length];
      if (cell.open) return cell;
    }
  }
  return null;
}

// The places a station earns first: where the cage meets the wall, then corners, then beside the driveway.
function rodentCandidates(cells, corners) {
  const beside = cells.flatMap((cell, i) => {
    const next = cells[(i + 1) % cells.length];
    if (cell.cage !== next.cage) return [{ cell: openNear(cells, i), worth: 15 }];
    if (cell.drive !== next.drive) return [{ cell: openNear(cells, i), worth: 5 }];
    return [];
  });
  return [...beside, ...corners.map((d) => ({ cell: openNear(cells, Math.round(d * 2)), worth: 10 }))].filter((c) => c.cell);
}

const best = (items, score) => items.reduce((top, item) => { const value = score(item); return value > top.value ? { item, value } : top; }, { item: null, value: -Infinity }).item;

/**
 * Exactly `count` stations against the house wall (fewer only when no open wall is left). `cover` and `door` are points in feet;
 * `route` is the line around the house alone, `outside` the line around the house, cage and patio.
 */
function placeRodent(route, house, count, { outside = route, blocked = [], paved = [], cover = [], door = [] } = {}) {
  const cells = wallCells(route, { outside, blocked, paved, avoid: door });
  const open = cells.filter((cell) => cell.open);
  const middle = { x: route.points.reduce((sum, p) => sum + p.x, 0) / route.points.length, y: route.points.reduce((sum, p) => sum + p.y, 0) / route.points.length };
  const candidates = rodentCandidates(cells, outerCorners(route, house));
  const spots = [];
  const clear = (cell) => (spots.length ? nearest(cell.p, spots.map((s) => s.p)) : dist(cell.p, middle));
  while (spots.length < count) {
    const named = best(candidates.filter((c) => clear(c.cell) >= RODENT_APART_FT), (c) => Math.min(clear(c.cell), 60) + c.worth + dist(c.cell.p, middle) * 0.3)?.cell;
    // Then the emptiest wall, up to 10 ft either way to where rats run: dense plants or a fence at the house.
    const room = open.filter((c) => clear(c) >= (spots.length ? RODENT_APART_FT : 0));
    const gap = best(room, clear);
    const pick = named || (gap && best(room.filter((c) => dist(c.p, gap.p) <= SLIDE_FT), (c) => Math.min(clear(c), 20) - Math.min(15, nearest(c.p, cover)) - dist(c.p, gap.p) / 4));
    if (!pick) break;
    spots.push(pick);
  }
  return spots.map((spot) => spot.d).sort((a, b) => a - b);
}

module.exports = {
  ROOM_FT,
  TERMITE_SPACING_FT, TERMITE_OFFSET_FT, RODENT_OFFSET_FT,
  polygonArea, isSimplePolygon, pointInPolygon, distanceToPolygonEdge,
  edgeField, alignRings, slide,
  routeAround, pointAt, placeTermite, placeRodent, longestPaved,
};
