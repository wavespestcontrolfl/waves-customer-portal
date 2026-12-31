'use strict';

/**
 * Wall lengths from the Sarasota County appraiser's building drawing (owner 2026-12-28).
 *
 * The county publishes the drawing as a picture beside a list of its sections and their areas. The lines are drawn to
 * scale, so the listed areas give the feet per pixel and prove the reading: every section must match a drawn shape, on one
 * scale, or the drawing is refused and the caller keeps the formula. No text in the picture is read. No network here.
 */

const DARK = 185; // faint wall lines are darker than this, the shading inside a room is lighter
const MAX_PIXELS = 4e6; // far past any picture the county makes
const MIN_LINE_SPAN = 24; // px: longer than a letter, shorter than any house
const MIN_SHAPE_PX = 60; // smaller is the inside of a letter or a gap between lines
const AREA_FLOOR_SQFT = 8;
const AREA_TOLERANCE = 0.02;
const MIN_HOUSE_SQFT = 400;
const CORNER_PX = 1.6; // a wall may wander this far from straight, as a slanted line on a pixel grid does

const NOT_A_SECTION = /^OPEN AREA/;
// Ground stations go around, by the county's own names. A deck, balcony, patio or upper floor alone has no wall in the ground.
const HOUSE = /^(MAIN LIVING|LOWER LIVING|ATT GARAGE|CARPORT|UTILITY|OPEN PORCH|SCREENED PORCH|ENCLOSED PORCH)/;
const NOT_HOUSE = /^(UPPER LIVING|BALCONY|WOOD DECK|PATIO)/;

/** Labels 4- or 8-connected areas of `isIn` pixels: { label, areas: [{ id, size, span, edge }] }. Label 0 is not in any. */
function connected(isIn, width, height, steps) {
  const label = new Int32Array(width * height);
  const areas = [];
  for (let seed = 0; seed < label.length; seed += 1) {
    if (label[seed] || !isIn(seed)) continue;
    const id = areas.length + 1;
    const stack = [seed];
    const box = [width, height, 0, 0];
    let size = 0;
    label[seed] = id;
    while (stack.length) {
      const at = stack.pop();
      const x = at % width; const y = (at - x) / width;
      size += 1;
      box[0] = Math.min(box[0], x); box[1] = Math.min(box[1], y); box[2] = Math.max(box[2], x); box[3] = Math.max(box[3], y);
      const onPage = steps.filter(([dx, dy]) => x + dx >= 0 && x + dx < width && y + dy >= 0 && y + dy < height);
      const fresh = onPage.map(([dx, dy]) => at + dy * width + dx).filter((next) => !label[next] && isIn(next));
      fresh.forEach((next) => { label[next] = id; stack.push(next); });
    }
    areas.push({ id, size, span: Math.max(box[2] - box[0], box[3] - box[1]), edge: !box[0] || !box[1] || box[2] === width - 1 || box[3] === height - 1 });
  }
  return { label, areas };
}

const SIDES = [[1, 0], [-1, 0], [0, 1], [0, -1]];
const AROUND = [...SIDES, [1, 1], [1, -1], [-1, 1], [-1, -1]];

/** Every pixel's shape: 0 for the ground outside, else a shape id. Lines and letters go to the nearest shape. */
function shapesOf(gray, width, height) {
  const dark = connected((i) => gray[i] < DARK, width, height, AROUND);
  const isLine = (i) => dark.label[i] > 0 && dark.areas[dark.label[i] - 1].span >= MIN_LINE_SPAN;
  const open = connected((i) => !isLine(i), width, height, SIDES);
  const isKept = (area) => area.edge || area.size >= MIN_SHAPE_PX;
  const shape = Int32Array.from(open.label, (id) => (id && isKept(open.areas[id - 1]) ? (open.areas[id - 1].edge ? 0 : id) : -1));
  let front = [...shape.keys()].filter((i) => shape[i] >= 0);
  while (front.length) {
    const next = [];
    for (const at of front) {
      const x = at % width;
      const bare = [x < width - 1 && 1, x > 0 && -1, width, -width].filter((step) => step && shape[at + step] === -1);
      bare.forEach((step) => { shape[at + step] = shape[at]; next.push(at + step); });
    }
    front = next;
  }
  const size = new Map();
  for (const id of shape) if (id > 0) size.set(id, (size.get(id) || 0) + 1);
  return { shape, size };
}

const near = (a, b) => Math.abs(a - b) <= Math.max(AREA_FLOOR_SQFT, b * AREA_TOLERANCE);

/** Which shapes each listed area is, at one scale: { matched: [[rows, shapeIds]], spare: [shapeIds] }, or null. */
function matchAt(perSqFt, rows, size) {
  const left = new Set(size.keys());
  const matched = [];
  for (const area of [...new Set(rows.map((row) => row.area))].sort((a, b) => b - a)) {
    const ids = [...left].filter((id) => near(size.get(id) / perSqFt, area));
    // A close area may have taken this one's shape: the two are then told apart by nothing, so both go together.
    const same = rows.filter((row) => row.area === area);
    const twin = !ids.length && matched.find(([others]) => near(others[0].area, area));
    if (twin) twin[0].push(...same);
    else if (ids.length) matched.push([same, ids]);
    else return null;
    ids.forEach((id) => left.delete(id));
  }
  return { matched, spare: [...left] };
}

/** The scale at which every listed section is drawn and nothing is left over. */
function readScale(rows, size) {
  const biggest = Math.max(...size.values());
  const openAreas = rows.filter((row) => NOT_A_SECTION.test(row.name)).length;
  const sections = rows.filter((row) => !NOT_A_SECTION.test(row.name));
  for (const area of [...new Set(sections.map((row) => row.area))].sort((a, b) => b - a)) {
    const perSqFt = biggest / area;
    const match = matchAt(perSqFt, sections, size);
    if (match && match.spare.length <= openAreas && match.matched.every(([some, ids]) => ids.length <= some.length)) return { perSqFt, ...match };
  }
  return null;
}

/** The shapes that stand on the ground as house, or a reason they cannot be told. */
function houseShapes(matched) {
  const ids = new Set();
  for (const [rows, shapes] of matched) {
    const house = rows.filter((row) => HOUSE.test(row.name)).length;
    if (rows.some((row) => !HOUSE.test(row.name) && !NOT_HOUSE.test(row.name))) return { reason: 'unknown_section' };
    // Two shapes of one size, only some of them house: which is which cannot be told.
    if (house && house < rows.length && shapes.length > 1) return { reason: 'sections_alike' };
    if (house) shapes.forEach((id) => ids.add(id));
  }
  return { ids };
}

/** The corners of the edge around `isIn`, starting at its top left pixel, in pixels. */
function traceEdge(isIn, start, width) {
  const points = [];
  let [x, y] = [start % width, Math.floor(start / width)];
  const from = [x, y];
  let [dx, dy] = [1, 0];
  do {
    points.push([x, y]);
    x += dx; y += dy;
    // The two pixels ahead, left and right of the way we are going; the house stays on the right.
    const ahead = (side) => isIn(x + (dx + side * dy - 1) / 2, y + (dy - side * dx - 1) / 2);
    if (ahead(1)) [dx, dy] = [dy, -dx];
    else if (!ahead(-1)) [dx, dy] = [-dy, dx];
  } while (x !== from[0] || y !== from[1]);
  return points;
}

/** Drops the points that lie on a straight wall between two corners. */
function straighten(points) {
  const [[ax, ay], [bx, by]] = [points[0], points[points.length - 1]];
  const length = Math.hypot(bx - ax, by - ay);
  let far = 0; let at = 0;
  points.forEach(([x, y], i) => {
    const off = length ? Math.abs((x - ax) * (by - ay) - (y - ay) * (bx - ax)) / length : Math.hypot(x - ax, y - ay);
    if (off > far) { far = off; at = i; }
  });
  if (far <= CORNER_PX) return [points[0], points[points.length - 1]];
  return [...straighten(points.slice(0, at + 1)).slice(0, -1), ...straighten(points.slice(at))];
}

const lengthOf = (points) => points.slice(1).reduce((sum, [x, y], i) => sum + Math.hypot(x - points[i][0], y - points[i][1]), 0);

/**
 * Measure one building's drawing. `gray`: one byte a pixel. `rows`: [{ name, area }] as the county lists them.
 * → { ok: true, wallsFt, aroundCageFt: null, looseCage: false } (the county does not draw pool cages)
 * → { ok: false, reason } when anything in the drawing cannot be trusted.
 */
function measureSarasotaDrawing({ gray, width, height }, rows) {
  const refuse = (reason) => ({ ok: false, reason });
  if (!rows.length || !gray?.length) return refuse('no_drawing');
  const listed = rows.map(({ name, area }) => ({ name: String(name).trim().toUpperCase(), area: Number(area) }));
  const { shape, size } = shapesOf(gray, width, height);
  const scale = size.size ? readScale(listed, size) : null;
  if (!scale) return refuse('section_area_mismatch');
  const { ids, reason } = houseShapes(scale.matched);
  if (reason) return refuse(reason);
  const isHouse = (i) => ids.has(shape[i]);
  const houses = connected(isHouse, width, height, SIDES).areas;
  if (houses.length !== 1) return refuse(houses.length ? 'not_one_building' : 'no_main_section');
  if (houses[0].size / scale.perSqFt < MIN_HOUSE_SQFT) return refuse('house_too_small');
  // Open ground the house closes in has walls the outside edge does not count.
  if (connected((i) => !isHouse(i), width, height, AROUND).areas.length !== 1) return refuse('enclosed_ground');
  const isIn = (x, y) => x >= 0 && y >= 0 && x < width && y < height && isHouse(y * width + x);
  const edge = traceEdge(isIn, shape.findIndex((_, i) => isHouse(i)), width);
  const half = Math.floor(edge.length / 2);
  const corners = [...straighten(edge.slice(0, half + 1)), ...straighten([...edge.slice(half), edge[0]]).slice(1)];
  // Up, so rounding never drops a station.
  return { ok: true, wallsFt: Math.ceil(lengthOf(corners) / Math.sqrt(scale.perSqFt)), aroundCageFt: null, looseCage: false };
}

const SKETCH_PATH = /data-src="(\/sketches\/[^"]+)"/g;
const SECTION_ROW = /<tr class="gridrow[^"]*"><td>\d+<\/td><td>([^<]*)<\/td><td>([\d,]+)<\/td>/g;
const LIVING_TOLERANCE = 0.02;

/** The county's building page for one parcel: { rows, picture } or { reason }. The picture's name must carry the parcel. */
function readBuildingPage(html, { parcelId, livingSqFt }) {
  const pictures = [...html.matchAll(SKETCH_PATH)].map(([, path]) => path);
  const rows = [...html.matchAll(SECTION_ROW)].map(([, name, area]) => ({ name, area: Number(area.replace(/,/g, '')) }));
  if (!pictures.length || !rows.length) return { reason: 'no_drawing' };
  if (pictures.length > 1) return { reason: 'several_drawings' };
  if (!pictures[0].includes(`/${parcelId}_`)) throw new Error('county drawing is for another parcel');
  // The page is the lot's first building. Its living area is the whole lot's only when there is no other home on it.
  const living = rows.reduce((sum, row) => sum + (/LIVING AREA/i.test(row.name) ? row.area : 0), 0);
  if (Math.abs(living - livingSqFt) > livingSqFt * LIVING_TOLERANCE) return { reason: 'several_buildings' };
  return { rows, picture: pictures[0] };
}

/** The picture as one gray byte a pixel, cut down to the drawing with a white edge around it. */
async function readPicture(bytes) {
  const sharp = require('sharp');
  const { data, info: { width, height } } = await sharp(bytes, { limitInputPixels: MAX_PIXELS })
    .flatten({ background: '#ffffff' }).toColourspace('b-w').raw().toBuffer({ resolveWithObject: true });
  // Not sharp's trim(): it can take a wall one pixel thick for noise and cut it off.
  const box = [width, height, -1, -1];
  data.forEach((value, i) => {
    if (value >= DARK) return;
    const x = i % width; const y = (i - x) / width;
    box[0] = Math.min(box[0], x); box[1] = Math.min(box[1], y); box[2] = Math.max(box[2], x); box[3] = Math.max(box[3], y);
  });
  if (box[2] < 0) return { gray: null, width: 0, height: 0 };
  const { data: gray, info } = await sharp(data, { raw: { width, height, channels: 1 } })
    .extract({ left: box[0], top: box[1], width: box[2] - box[0] + 1, height: box[3] - box[1] + 1 })
    .extend({ top: 3, bottom: 3, left: 3, right: 3, background: '#ffffff' })
    .toColourspace('b-w').raw().toBuffer({ resolveWithObject: true });
  return { gray, width: info.width, height: info.height };
}

module.exports = { measureSarasotaDrawing, readBuildingPage, readPicture };
