/**
 * One home's lawn size from the county photo and the 2018 height survey: grass inside the lot, the street strip, a low
 * and high size, and the reasons to doubt it. Nobody is ever asked to check it; a doubt is only recorded.
 */
'use strict';

const { createLazPerf } = require('laz-perf');
const model = require('./lawn-height-model.json');
const { SURVEY_YEAR, readTilePoints } = require('./lawn-height-points');
const { LAYER, cellFeatures, extreme, grassChance, heightGrids } = require('./lawn-height-math');
const { boxMeanStd, polygonAreaSqFt, rasterizeRings } = require('./manatee-pixel-turf-math');

const BUILDING_CLASS = 6;
const STRIP_FT = 18;
const ROAD_TRACT_SQFT = 80000; // A lot this large beside a home is a road or common tract, which can hold the strip.
const MIN_ROAD_SQFT = 600;
const CORNER_DEGREES = 35;
const EPS_FT = 0.01;
const WATER_RETURNS = 0.3; // Water sends almost no laser pulse back.

// Limits for a size a quote may use, set on 67 outlined Manatee and Charlotte homes and then checked on 39 others.
const MAX_UNSURE = 1; // Half-sure ground, as a share of the lawn found.
const MIN_GRASS_SHARE = 0.25; // A small lawn on a big lot is mostly edges and shade, where the size is least exact.

// About 9 in 10 outlined lawns with no doubts fell inside these shares of the size, and about 8 in 10 with one.
const RANGE = Object.freeze({ sure: [0.8, 1.25], doubt: [0.6, 1.6] });

async function readHeight(tiles, frame) {
  const points = { x: [], y: [], z: [], kind: [], strength: [] };
  const building = new Float32Array(frame.w * frame.h);
  const laz = await createLazPerf();
  for (const tile of tiles) {
    readTilePoints(laz, tile, frame.surveyBox, (east, north, z, kind, strength) => {
      const x = east - frame.left;
      const y = frame.top - north;
      if (!(x >= 0 && y >= 0 && x < frame.w && y < frame.h)) return;
      points.x.push(x);
      points.y.push(y);
      points.z.push(z);
      points.kind.push(kind);
      points.strength.push(strength);
      if (kind === BUILDING_CLASS) building[Math.floor(y) * frame.w + Math.floor(x)] = 1;
    });
  }
  return { ...heightGrids(points, frame.w, frame.h), building };
}

/** Groups touching marked cells: `of[i]` is the cell's group (0 for none) and `sizes[group]` its cell count. */
function groupCells(marked, w) {
  const of = new Int32Array(marked.length);
  const sizes = [0];
  for (let start = 0; start < marked.length; start += 1) {
    if (!marked[start] || of[start]) continue;
    const group = sizes.length;
    const stack = [start];
    of[start] = group;
    sizes.push(0);
    while (stack.length) {
      const i = stack.pop();
      sizes[group] += 1;
      const sides = [i % w ? i - 1 : -1, (i + 1) % w ? i + 1 : -1, i - w, i + w];
      const fresh = sides.filter((j) => marked[j] && !of[j]);
      for (const j of fresh) of[j] = group;
      stack.push(...fresh);
    }
  }
  return { of, sizes };
}

function turnDegrees(before, at, after) {
  const [ax, ay] = [at[0] - before[0], at[1] - before[1]];
  const [bx, by] = [after[0] - at[0], after[1] - at[1]];
  return Math.abs(Math.atan2(ax * by - ay * bx, ax * bx + ay * by) * (180 / Math.PI));
}

/** True for cells within the strip's width of a lot side, leaving out the wedge beyond a sharp corner. */
function besideLot(lot, w, h) {
  const ring = lot.filter((p, i) => i === 0 || Math.hypot(p[0] - lot[i - 1][0], p[1] - lot[i - 1][1]) > EPS_FT);
  if (Math.hypot(ring[0][0] - ring.at(-1)[0], ring[0][1] - ring.at(-1)[1]) <= EPS_FT) ring.pop();
  const sharp = ring.map((p, i) => turnDegrees(ring.at(i - 1), p, ring[(i + 1) % ring.length]) > CORNER_DEGREES);
  const sides = ring.map((p, i) => {
    const j = (i + 1) % ring.length;
    return { p, dx: ring[j][0] - p[0], dy: ring[j][1] - p[1], sharpStart: sharp[i], sharpEnd: sharp[j] };
  });
  return Uint8Array.from({ length: w * h }, (_, i) => {
    const x = (i % w) + 0.5;
    const y = Math.floor(i / w) + 0.5;
    let best = Infinity;
    let wedge = false;
    for (const { p, dx, dy, sharpStart, sharpEnd } of sides) {
      const along = ((x - p[0]) * dx + (y - p[1]) * dy) / (dx * dx + dy * dy);
      const t = Math.min(1, Math.max(0, along));
      const away = Math.hypot(x - p[0] - t * dx, y - p[1] - t * dy);
      if (away >= best) continue;
      best = away;
      wedge = (along < 0 && sharpStart) || (along > 1 && sharpEnd);
    }
    return best <= STRIP_FT && !wedge ? 1 : 0;
  });
}

/** The lots other people live on. A very large tract beside the home is left out, and so is the home's own lot. */
function otherLots(lots, inside, w, h) {
  const home = new Uint8Array(w * h);
  const any = new Uint8Array(w * h);
  const lotCells = inside.reduce((a, b) => a + b, 0);
  for (const rings of lots) {
    if (!rings.length) continue;
    const mask = rasterizeRings(w, h, rings);
    if (mask.reduce((sum, v, i) => sum + (v && inside[i]), 0) > lotCells / 2) continue;
    const small = polygonAreaSqFt(rings[0]) < ROAD_TRACT_SQFT;
    for (let i = 0; i < mask.length; i += 1) {
      any[i] |= mask[i];
      if (small) home[i] |= mask[i];
    }
  }
  return { home, any };
}

/** The mowed strip between the lot and the street, in square feet. Zero where no street is seen beside the lot. */
function streetStrip({ county, chance, layers, inside, lots, frame, returns, useHeight }) {
  const { w, h } = frame;
  const { home, any } = otherLots(lots, inside, w, h);
  const open = inside.map((v, i) => (v || home[i] ? 0 : 1));
  const flat = (i) => !useHeight || layers[LAYER.heightMean][i] < 3;
  const gray = (i) => Math.abs(layers[LAYER.green][i]) < 0.03 && layers[LAYER.bright][i] > 90;
  const paved = open.map((v, i) => (v && chance[i] < 0.4 && gray(i) && flat(i) ? 1 : 0));
  const { of, sizes } = groupCells(paved, w);
  const road = Float32Array.from(of, (group) => (sizes[group] >= MIN_ROAD_SQFT ? 1 : 0));
  const byRoad = extreme(road, w, h, 2 * STRIP_FT + 1, 1);
  // Charlotte draws no lot over its road land, which is wider than the photo's edge, so open dry land there counts too.
  const wet = boxMeanStd(returns.map((v) => (v < WATER_RETURNS ? 1 : 0)), w, h, 15, false).mean;
  const byWater = extreme(wet.map((v) => (v > 0.5 ? 1 : 0)), w, h, 51, 1);
  const roadLand = (i) => county === 'charlotte' && !any[i] && !byWater[i];
  const beside = besideLot(frame.lot, w, h);
  let cells = 0;
  for (let i = 0; i < open.length; i += 1) {
    if (open[i] && beside[i] && chance[i] > 0.5 && (byRoad[i] || roadLand(i))) cells += 1;
  }
  return cells;
}

/** The share of the home's building that the lot line leaves outside. */
function buildingOutside(building, inside, w, h) {
  const { of, sizes } = groupCells(extreme(extreme(building, w, h, 3, 1), w, h, 3, -1), w);
  const within = sizes.map(() => 0);
  for (let i = 0; i < of.length; i += 1) if (of[i] && inside[i]) within[of[i]] += 1;
  const main = within.indexOf(Math.max(...within));
  return within[main] ? 1 - within[main] / sizes[main] : 0;
}

function doubts({ size, inLot, chance, layers, inside, frame, height, returns, yearBuilt }) {
  const { w, h } = frame;
  const lotCells = inside.reduce((a, b) => a + b, 0);
  const share = (test) => inside.reduce((sum, v, i) => sum + (v && test(i) ? 1 : 0), 0) / lotCells;
  // A cell counts fully when grass is as likely as not, and not at all when the photo settles it.
  const unsure = chance.reduce((sum, p, i) => sum + (inside[i] ? 4 * p * (1 - p) : 0), 0);
  const bare = (i) => layers[LAYER.bright][i] > 150 && layers[LAYER.redOverBlue][i] > 0.02 && height.top[i] < 2;
  const outside = yearBuilt > SURVEY_YEAR ? 0 : buildingOutside(height.building, inside, w, h);
  const found = {
    water_or_sand: share((i) => returns[i] < WATER_RETURNS) > 0.05 || share(bare) > 0.3,
    // More than half outside is a building that is not this home's.
    lot_line_off: outside >= 0.05 && outside < 0.5,
    hard_to_read: unsure / Math.max(size, 500) > MAX_UNSURE,
    little_grass: inLot / lotCells < MIN_GRASS_SHARE,
    little_lawn: size < 800,
  };
  return Object.keys(found).filter((reason) => found[reason]);
}

/** Call only from lawn-height-worker.js: the decoder adds crash handlers to the process it runs in. */
async function measureLawn({ county, rgb, tiles, lots, frame, yearBuilt }) {
  const { w, h } = frame;
  const height = await readHeight(tiles, frame);
  if (!height.top) return { status: 'fallback', reason: 'no_height_here' };
  // Heights from before the house was built describe another lot, so a newer home is read from the photo alone.
  const useHeight = !(yearBuilt > SURVEY_YEAR);
  const layers = cellFeatures({ rgb, height: useHeight ? height : null, w, h });
  const chance = grassChance(layers, model);
  const inside = rasterizeRings(w, h, [frame.lot]);
  const returns = boxMeanStd(height.count, w, h, 5, false).mean;
  const inLot = chance.reduce((sum, v, i) => sum + (inside[i] ? v : 0), 0);
  const strip = streetStrip({ county, chance, layers, inside, lots, frame, returns, useHeight });
  const size = inLot + strip;
  const reasons = doubts({ size, inLot, chance, layers, inside, frame, height, returns, yearBuilt });
  const [low, high] = reasons.length ? RANGE.doubt : RANGE.sure;
  return {
    status: 'ok', version: model.version, inLotSf: Math.round(inLot), stripSf: strip, totalSf: Math.round(size),
    lowSf: Math.round(size * low), highSf: Math.round(size * high), reasons,
  };
}

module.exports = { measureLawn };
