'use strict';

/**
 * Wall lengths from the county appraiser's building drawing (Manatee).
 *
 * The county publishes each building section as a list of moves in whole feet ("A1A0CU40R30D40L30") beside its area.
 * It never guesses: a section that does not parse, close, match its area or carry a name we know rejects the whole
 * drawing, and the caller keeps the formula. Pure code; no I/O.
 */

const UNIT = Object.freeze({ U: [0, 1], D: [0, -1], L: [-1, 0], R: [1, 0] });
const MOVES = '(?:V[UDLR]\\d+[UDLR]\\d+|[UDLR]\\d+)*';
const VECT_SHAPE = new RegExp(`^A\\d+A\\d+(${MOVES})C(${MOVES})(?:X(\\d+))?$`);

// 1% of the section, never under 6 sq ft: the county rounds areas to whole feet.
const AREA_FLOOR_SQFT = 6;
const AREA_TOLERANCE = 0.01;
const MIN_HOUSE_SQFT = 400;
const MAX_SPAN_FT = 400;
const MAX_SECTIONS = 40; // far past any real home, so a broken answer cannot tie up the server
const MAX_MOVES_TEXT = 3000;
// First match wins, so "WOOD DECK" is left out before anything else reads it. Whole words: "FINISHED" holds "SHED".
const SECTION_KINDS = Object.freeze([
  ['skip', /\b(?:DECK|DOCK|DETACHED|SHED|UPPER|SECOND|2ND|THIRD|3RD|BALCONY|LOFT)\b/],
  ['cage', /CAGE/],
  ['patio', /PATIO/],
  ['house', /^$|GARAGE|PORCH|^BASE\b|^UTIL\b|CARPORT|LANAI/],
]);

function walk(moves, start) {
  const points = [start];
  let [x, y] = start;
  for (const [, a, n, b, k, c, m] of moves.matchAll(/V([UDLR])(\d+)([UDLR])(\d+)|([UDLR])(\d+)/g)) {
    const steps = a ? [[a, n], [b, k]] : [[c, m]];
    for (const [dir, feet] of steps) {
      x += UNIT[dir][0] * Number(feet);
      y += UNIT[dir][1] * Number(feet);
    }
    points.push([x, y]);
  }
  return points;
}

// X<n>: the drawing gives one wall and a depth; the county closes the box on the RIGHT of the direction of travel (a wall
// running right closes downward). Either side has the same area, so county-wall-sketch.test.js pins it against a house.
function boxFromWall(points, depth) {
  if (points.length !== 2) return null;
  const [[ax, ay], [bx, by]] = points;
  const run = Math.abs(bx - ax) + Math.abs(by - ay);
  if (!run || (ax !== bx && ay !== by)) return null;
  const dx = ((by - ay) / run) * depth;
  const dy = (-(bx - ax) / run) * depth;
  return [[ax, ay], [bx, by], [bx + dx, by + dy], [ax + dx, ay + dy]];
}

/** The section's corners in feet, or null when the drawing does not parse or does not close. */
function decodeSection(vect) {
  const match = VECT_SHAPE.exec(String(vect || '').trim());
  if (!match) return null;
  const start = walk(match[1], [0, 0]).pop();
  const points = walk(match[2], start);
  if (match[3]) return boxFromWall(points, Number(match[3]));
  const [endX, endY] = points.pop();
  if (endX !== start[0] || endY !== start[1]) return null;
  return points.length >= 3 ? points : null;
}

function polygonArea(points) {
  const twice = points.reduce((sum, [x, y], i) => {
    const [nx, ny] = points[(i + 1) % points.length];
    return sum + x * ny - nx * y;
  }, 0);
  return Math.abs(twice / 2);
}

// Where the outline crosses the level line at py. A point is inside when an odd number of crossings lie to its right.
function crossings(points, py) {
  const at = [];
  for (let i = 0, j = points.length - 1; i < points.length; j = i, i += 1) {
    const [ax, ay] = points[i];
    const [bx, by] = points[j];
    if ((ay > py) !== (by > py)) at.push(((bx - ax) * (py - ay)) / (by - ay) + ax);
  }
  return at;
}
const isWithin = (at, px) => at.reduce((odd, x) => (px < x ? !odd : odd), false);
const contains = (points, px, py) => isWithin(crossings(points, py), px);

const wallsOf = (points) => points.map((p, i) => [p, points[(i + 1) % points.length]]);

// Where wall q meets wall p, as fractions along p (both ends of a shared run included).
function cutsAlong([[ax, ay], [bx, by]], [[cx, cy], [dx, dy]]) {
  const rx = bx - ax; const ry = by - ay;
  const sx = dx - cx; const sy = dy - cy;
  const cross = rx * sy - ry * sx;
  const len2 = rx * rx + ry * ry;
  if (cross !== 0) {
    const t = ((cx - ax) * sy - (cy - ay) * sx) / cross;
    const u = ((cx - ax) * ry - (cy - ay) * rx) / cross;
    return t > 0 && t < 1 && u >= 0 && u <= 1 ? [t] : [];
  }
  if ((cx - ax) * ry - (cy - ay) * rx !== 0) return [];
  return [[cx, cy], [dx, dy]]
    .map(([x, y]) => ((x - ax) * rx + (y - ay) * ry) / len2)
    .filter((t) => t > 0 && t < 1);
}

const pointKey = (x, y) => `${Math.round(x * 1000)},${Math.round(y * 1000)}`;

// Every wall cut at each place another wall meets it, one entry per distinct piece. `of`: the sections drawn along it.
function wallPieces(sections) {
  const owners = new Map(sections.flatMap((points, s) => wallsOf(points).map((wall) => [wall, s])));
  const walls = [...owners.keys()];
  const pieces = new Map();
  for (const wall of walls) {
    const [[ax, ay], [bx, by]] = wall;
    const length = Math.hypot(bx - ax, by - ay);
    if (!length) continue;
    const cuts = [...new Set([0, 1, ...walls.flatMap((other) => (other === wall ? [] : cutsAlong(wall, other)))])]
      .sort((a, b) => a - b);
    for (let i = 0; i + 1 < cuts.length; i += 1) {
      const from = [ax + (bx - ax) * cuts[i], ay + (by - ay) * cuts[i]];
      const to = [ax + (bx - ax) * cuts[i + 1], ay + (by - ay) * cuts[i + 1]];
      const key = [pointKey(...from), pointKey(...to)].sort().join('|');
      const piece = {
        feet: length * (cuts[i + 1] - cuts[i]),
        mid: [(from[0] + to[0]) / 2, (from[1] + to[1]) / 2],
        normal: [-(by - ay) / length, (bx - ax) / length],
        of: (pieces.get(key)?.of || new Set()).add(owners.get(wall)),
      };
      if (piece.feet > 0.001) pieces.set(key, piece);
    }
  }
  return [...pieces.values()];
}

// One-foot squares: the sections covering each, and the open ground reachable from outside.
function groundPlan(sections) {
  const xs = sections.flat().map((p) => p[0]);
  const ys = sections.flat().map((p) => p[1]);
  const minX = Math.min(...xs) - 1; const minY = Math.min(...ys) - 1;
  const width = Math.max(...xs) - minX + 1; const height = Math.max(...ys) - minY + 1;
  if (width > MAX_SPAN_FT || height > MAX_SPAN_FT) return null;
  const cover = Array.from({ length: width * height }, () => []);
  sections.forEach((points, s) => {
    const [left, right] = [Math.min(...points.map((p) => p[0])), Math.max(...points.map((p) => p[0]))];
    const [low, high] = [Math.min(...points.map((p) => p[1])), Math.max(...points.map((p) => p[1]))];
    for (let y = low; y < high; y += 1) {
      const at = crossings(points, y + 0.5);
      for (let x = left; x < right; x += 1) {
        if (isWithin(at, x + 0.5)) cover[(y - minY) * width + (x - minX)].push(s);
      }
    }
  });
  const outside = new Uint8Array(cover.length);
  const queue = [0];
  outside[0] = 1;
  while (queue.length) {
    const i = queue.pop();
    const x = i % width;
    const next = [x > 0 && i - 1, x < width - 1 && i + 1, i >= width && i - width, i + width < cover.length && i + width];
    for (const n of next) {
      if (n !== false && !outside[n] && !cover[n].length) { outside[n] = 1; queue.push(n); }
    }
  }
  const isOutside = (px, py) => {
    const cx = Math.floor(px - minX); const cy = Math.floor(py - minY);
    for (let y = cy - 1; y <= cy + 1; y += 1) {
      for (let x = cx - 1; x <= cx + 1; x += 1) {
        if (x < 0 || y < 0 || x >= width || y >= height || outside[y * width + x]) return true;
      }
    }
    return false;
  };
  return { cover, isOutside };
}

const EPS = 0.05;
const onSide = (points, { mid: [x, y], normal: [nx, ny] }, side) => contains(points, x + nx * EPS * side, y + ny * EPS * side);
// Both are drawn along one stretch of wall, on opposite sides of it. Corners that touch or overlap, or walls that only run close, do not count.
const shareWall = (outlines, i, j, pieces) => pieces.some((p) => p.of.has(i) && p.of.has(j) && [1, -1].some((side) => onSide(outlines[i], p, side)
  && onSide(outlines[j], p, -side) && !onSide(outlines[i], p, -side) && !onSide(outlines[j], p, side)));

// A corner this close to a wall without touching it is a slip in the drawing, and which side is open cannot be told.
const MIN_GAP_FT = 0.5;
function hasNearMiss(outlines) {
  const walls = outlines.flatMap(wallsOf);
  return outlines.flat().some(([x, y]) => walls.some(([[ax, ay], [bx, by]]) => {
    const length2 = (bx - ax) ** 2 + (by - ay) ** 2 || 1;
    const along = Math.min(1, Math.max(0, ((x - ax) * (bx - ax) + (y - ay) * (by - ay)) / length2));
    const gap = Math.hypot(x - ax - along * (bx - ax), y - ay - along * (by - ay));
    return gap > 0.001 && gap < MIN_GAP_FT;
  }));
}

/** How the drawn sections lie against each other, worked out once for the whole drawing, or a reason it cannot be read. */
function relate(sections) {
  const outlines = sections.map((s) => s.points);
  if (hasNearMiss(outlines)) return { reason: 'section_unreadable' };
  const plan = groundPlan(outlines);
  if (!plan) return { reason: 'drawing_too_large' };
  // Square feet each pair shares; a section with itself is its own ground.
  const shared = sections.map(() => sections.map(() => 0));
  for (const at of plan.cover) for (const i of at) for (const j of at) shared[i][j] += 1;
  // Sections may sit beside each other or one on top of another (a porch over a
  // garage is drawn twice). A section part way inside another is a misread drawing.
  // A sliver the one-foot squares miss cannot be placed against the others.
  if (outlines.some((points, i) => shared[i][i] < polygonArea(points) / 2)) return { reason: 'section_unreadable' };
  const liesOn = (i, j) => shared[i][j] === shared[i][i] || shared[i][j] === shared[j][j];
  const honest = shared.every((row, i) => row.every((feet, j) => feet <= AREA_FLOOR_SQFT || liesOn(i, j)));
  if (!honest) return { reason: 'sections_overlap' };
  const pieces = wallPieces(outlines);
  const at = new Map(sections.map((s, i) => [s, i]));
  // A cage joins only through a wall: drawn over or around the house or another cage, it is not against it. A slab may lie under one.
  // Two cages side by side are one cage drawn in two parts: stations go around both.
  const stacks = (a, b) => (a.kind !== 'cage' && b.kind !== 'cage') || a.kind === 'patio' || b.kind === 'patio';
  const joins = sections.map((a, i) => sections.map((b, j) => i !== j
    && (shareWall(outlines, i, j, pieces) || (stacks(a, b) && liesOn(i, j)))));
  return {
    meets: (a, b) => joins[at.get(a)][at.get(b)],
    // Every square foot of the section lies within the others.
    isInside: (section, others) => {
      const [own, set] = [at.get(section), new Set(others.map((s) => at.get(s)))];
      return plan.cover.every((here) => !here.includes(own) || here.some((i) => set.has(i)));
    },
  };
}

// The sections joined to `seed` through a shared wall or by lying one on the other, directly or through each other.
function joinedTo(seed, others, meets) {
  const joined = [seed];
  let loose = others;
  for (let grew = true; grew;) {
    const near = loose.filter((s) => joined.some((j) => meets(s, j)));
    joined.push(...near);
    loose = loose.filter((s) => !near.includes(s));
    grew = near.length > 0;
  }
  return { joined, loose };
}

/** The outside edge of the joined sections in feet, or a reason it cannot be measured. */
function outsideEdge(sections) {
  const plan = groundPlan(sections);
  const pieces = wallPieces(sections);
  let feet = 0;
  for (const piece of pieces) {
    const { feet: length, mid: [x, y], normal: [nx, ny] } = piece;
    const [left, right] = [1, -1].map((side) => sections.some((points) => onSide(points, piece, side)));
    const open = left ? -1 : 1;
    if (left !== right) {
      // Open ground closed in by the house, or reached only through a gap this grid cannot follow: not ours to guess.
      if (!plan.isOutside(x + nx * EPS * open, y + ny * EPS * open)) return { reason: 'enclosed_ground' };
      feet += length;
    }
  }
  return { feet: Math.ceil(feet - 0.001) }; // up, so rounding never drops a station
}

// An outline that crosses, touches or retraces itself is a misread drawing, whatever its area says.
function isSimpleOutline(points) {
  const walls = wallsOf(points).filter(([a, b]) => a[0] !== b[0] || a[1] !== b[1]);
  const pieces = wallPieces([points]);
  const drawnFt = walls.reduce((sum, [[ax, ay], [bx, by]]) => sum + Math.hypot(bx - ax, by - ay), 0);
  const edgeFt = pieces.reduce((sum, piece) => sum + piece.feet, 0);
  return walls.length >= 3 && Math.abs(drawnFt - edgeFt) < 0.01 && pieces.length === walls.length
    && new Set(walls.map(([corner]) => pointKey(...corner))).size === walls.length;
}

function readSection(row) {
  const name = String(row?.DESCRIB || '').trim().toUpperCase();
  const [kind] = SECTION_KINDS.find(([, pattern]) => pattern.test(name)) || [];
  if (!kind) return { reason: 'unknown_section' };
  if (kind === 'skip') return { kind };
  const points = decodeSection(row?.VECT);
  if (!points || !isSimpleOutline(points)) return { reason: 'section_unreadable' };
  const area = Number(String(row?.AREA ?? '').replace(/,/g, ''));
  if (!(area > 0) || Math.abs(polygonArea(points) - area) > Math.max(AREA_FLOOR_SQFT, area * AREA_TOLERANCE)) {
    return { reason: 'section_area_mismatch' };
  }
  return { kind, points, main: name === '', porch: /PORCH|LANAI/.test(name) };
}

/**
 * Measure one parcel's drawing.
 * → { ok: true, wallsFt, aroundCageFt, looseCage } (aroundCageFt null without a cage that joins the house)
 * → { ok: false, reason } when anything in the drawing cannot be trusted.
 */
function measureCountyDrawing(rows) {
  if (!Array.isArray(rows) || !rows.length) return { ok: false, reason: 'no_drawing' };
  if (new Set(rows.map((r) => String(r?.CARD ?? ''))).size > 1) return { ok: false, reason: 'several_buildings' };
  const moves = rows.reduce((sum, r) => sum + String(r?.VECT ?? '').length, 0);
  if (rows.length > MAX_SECTIONS || moves > MAX_MOVES_TEXT) return { ok: false, reason: 'drawing_too_large' };
  const sections = rows.map(readSection);
  const bad = sections.find((s) => s.reason);
  if (bad) return { ok: false, reason: bad.reason };
  const mains = sections.filter((s) => s.main);
  if (mains.length !== 1) return { ok: false, reason: 'no_main_section' };
  return measureSections(mains[0], sections.filter((s) => s.kind !== 'skip' && !s.main));
}

function measureSections(main, others) {
  const patios = others.filter((s) => s.kind === 'patio');
  const { reason: unread, meets, isInside } = relate([main, ...others]);
  if (unread) return { ok: false, reason: unread };
  const house = joinedTo(main, others.filter((s) => s.kind === 'house'), meets);
  const ground = groundPlan(house.joined.map((s) => s.points));
  if (ground.cover.filter((at) => at.length).length < MIN_HOUSE_SQFT) return { ok: false, reason: 'house_too_small' };
  const all = joinedTo(main, others.filter((s) => s.kind !== 'patio'), meets);
  // A cage drawn wholly within the house has no outside wall to go around.
  const cages = all.joined.filter((s) => s.kind === 'cage' && !isInside(s, house.joined));
  // A porch roof under the cage belongs to the house. Any other section away
  // from the house means the drawing is more than one building.
  if (house.loose.some((s) => !s.porch || !isInside(s, cages))) return { ok: false, reason: 'not_one_building' };

  const walls = outsideEdge(house.joined.map((s) => s.points));
  // Stations cannot go through a slab: with a cage, the way around includes a joined patio.
  const around = cages.length
    ? outsideEdge(joinedTo(main, [...all.joined.slice(1), ...patios], meets).joined.map((s) => s.points)) : { feet: null };
  const reason = walls.reason || around.reason;
  if (reason) return { ok: false, reason };
  return {
    ok: true,
    wallsFt: walls.feet,
    aroundCageFt: around.feet,
    looseCage: all.loose.some((s) => s.kind === 'cage'),
  };
}

module.exports = { measureCountyDrawing, decodeSection, polygonArea };
