/**
 * Pure math for the three-county lawn size: a county color photo plus the 2018 USGS height survey.
 * Runs inside lawn-height-worker.js. Every grid is one square foot per cell in EPSG:2237 (Florida West feet), north up.
 *
 * `cellFeatures` is the only definition of what the model sees: the model was trained on this function's own output.
 */
'use strict';

const { boxMeanStd } = require('./manatee-pixel-turf-math');

const FT_PER_M = 3937 / 1200;
const GROUND_BLOCK_FT = 4;
const GROUND_CLASS = 2;
const LOW_FT = 0.8;
const TALL_FT = 7;
const EPS = 0.01;

const box = (grid, w, h, size) => boxMeanStd(grid, w, h, size, false).mean;

/** Keeps the largest (sign 1) or smallest (sign -1) value within a size x size window. */
function extreme(grid, w, h, size, sign) {
  const half = (size - 1) / 2;
  const pass = (src, step, along, lines, lineStep) => {
    const out = new Float32Array(src.length);
    for (let line = 0; line < lines; line += 1) {
      for (let i = 0; i < along; i += 1) {
        let best = -Infinity;
        for (let j = Math.max(0, i - half); j <= Math.min(along - 1, i + half); j += 1) {
          best = Math.max(best, sign * src[line * lineStep + j * step]);
        }
        out[line * lineStep + i * step] = sign * best;
      }
    }
    return out;
  };
  return pass(pass(grid, 1, w, h, w), w, h, w, 1);
}

/** Read from the photo less its outer `trim` feet, the part of a wide photo the model's training photos did not have. */
function percentile(grid, share, w, trim) {
  const h = grid.length / w;
  const inner = (v, i) => i % w >= trim && i % w < w - trim && i >= trim * w && i < (h - trim) * w;
  const sorted = Float32Array.from(trim ? grid.filter(inner) : grid).sort();
  return sorted[Math.floor((sorted.length - 1) * share)];
}

/** Fills the blocks no ground point landed in from the nearest ring of blocks that have one. */
function fillGround(blocks, w, h) {
  const known = Float32Array.from(blocks, (z) => (Number.isNaN(z) ? 0 : 1));
  const sum = Float32Array.from(blocks, (z) => (Number.isNaN(z) ? 0 : z));
  const out = Float32Array.from(blocks);
  for (let size = 3; size < 2 * Math.max(w, h) + 1; size = size * 2 + 1) {
    const share = box(known, w, h, size);
    const mean = box(sum, w, h, size);
    for (let i = 0; i < out.length; i += 1) {
      if (Number.isNaN(out[i]) && share[i] > 1e-6) out[i] = mean[i] / share[i];
    }
  }
  return out;
}

function sampleGround(blocks, bw, bh, x, y) {
  const fx = Math.min(bw - 1, Math.max(0, x / GROUND_BLOCK_FT - 0.5));
  const fy = Math.min(bh - 1, Math.max(0, y / GROUND_BLOCK_FT - 0.5));
  const x0 = Math.floor(fx);
  const y0 = Math.floor(fy);
  const x1 = Math.min(bw - 1, x0 + 1);
  const y1 = Math.min(bh - 1, y0 + 1);
  const top = blocks[y0 * bw + x0] * (1 - fx + x0) + blocks[y0 * bw + x1] * (fx - x0);
  const bottom = blocks[y1 * bw + x0] * (1 - fx + x0) + blocks[y1 * bw + x1] * (fx - x0);
  return top * (1 - fy + y0) + bottom * (fy - y0);
}

/**
 * Turns survey points ({x, y} in feet from the frame's top left, z in meters, kind, strength) into per-cell height grids.
 * Null when the survey has no ground point here.
 */
function heightGrids(points, w, h) {
  const bw = Math.ceil(w / GROUND_BLOCK_FT);
  const bh = Math.ceil(h / GROUND_BLOCK_FT);
  const blocks = new Float32Array(bw * bh).fill(NaN);
  const n = points.x.length;
  const blockOf = (i) => Math.floor(points.y[i] / GROUND_BLOCK_FT) * bw + Math.floor(points.x[i] / GROUND_BLOCK_FT);
  let groundPoints = 0;
  for (let i = 0; i < n; i += 1) {
    if (points.kind[i] !== GROUND_CLASS) continue;
    groundPoints += 1;
    const b = blockOf(i);
    if (!(blocks[b] <= points.z[i])) blocks[b] = points.z[i];
  }
  if (!groundPoints) return null;
  const ground = fillGround(blocks, bw, bh);
  const grid = () => new Float32Array(w * h);
  const out = { top: grid(), count: grid(), low: grid(), mid: grid(), tall: grid(), strength: grid() };
  const nearGround = grid();
  for (let i = 0; i < n; i += 1) {
    const cell = Math.floor(points.y[i]) * w + Math.floor(points.x[i]);
    const up = (points.z[i] - sampleGround(ground, bw, bh, points.x[i], points.y[i])) * FT_PER_M;
    out.top[cell] = out.count[cell] ? Math.max(out.top[cell], up) : up;
    out.count[cell] += 1;
    const layer = up < LOW_FT ? out.low : up < TALL_FT ? out.mid : out.tall;
    layer[cell] += 1;
    if (up < 1) {
      out.strength[cell] += points.strength[i];
      nearGround[cell] += 1;
    }
  }
  for (let i = 0; i < nearGround.length; i += 1) out.strength[i] /= Math.max(nearGround[i], 1);
  return out;
}

/** Halves the half-foot photo to one-foot cells: mean red, green, blue and the brightness spread inside each cell. */
function colorCells(rgb, w, h) {
  const grid = () => new Float32Array(w * h);
  const out = { r: grid(), g: grid(), b: grid(), spread: grid() };
  for (let i = 0; i < w * h; i += 1) {
    const first = Math.floor(i / w) * 4 * w + (i % w) * 2;
    let sum = 0;
    let squares = 0;
    for (const at of [first, first + 1, first + 2 * w, first + 2 * w + 1]) {
      const [r, g, b] = [rgb[at * 3], rgb[at * 3 + 1], rgb[at * 3 + 2]];
      out.r[i] += r / 4;
      out.g[i] += g / 4;
      out.b[i] += b / 4;
      const bright = (r + g + b) / 3;
      sum += bright / 4;
      squares += (bright * bright) / 4;
    }
    out.spread[i] = Math.sqrt(Math.max(squares - sum * sum, 0));
  }
  return out;
}

function colorLayers(cells, w, h, trim) {
  const { r, g, b, spread } = cells;
  const bright = r.map((v, i) => (v + g[i] + b[i]) / 3);
  const green = r.map((v, i) => (2 * g[i] - v - b[i]) / (3 * bright[i] + 1));
  const middle = percentile(bright, 0.5, w, trim) + 1;
  const layers = [
    r.map((v, i) => v / (bright[i] + 1)),
    g.map((v, i) => v / (bright[i] + 1)),
    b.map((v, i) => v / (bright[i] + 1)),
    bright, green,
    r.map((v, i) => (v - b[i]) / (3 * bright[i] + 1)),
    spread, box(spread, w, h, 5), box(spread, w, h, 15),
    bright.map((v) => v / middle),
  ];
  for (const grid of [bright, green]) {
    for (const size of [3, 7, 15, 31]) {
      const { mean, std } = boxMeanStd(grid, w, h, size, true);
      layers.push(mean, std);
    }
  }
  return layers;
}

function heightLayers(height, w, h, trim) {
  const { top, strength } = height;
  const scale = percentile(strength, 0.9, w, trim) + 1;
  const shine = strength.map((v) => v / scale);
  const layers = [
    top, extreme(extreme(top, w, h, 3, 1), w, h, 3, -1),
    box(top, w, h, 5), box(top, w, h, 15), extreme(top, w, h, 7, 1),
    shine, box(shine, w, h, 5),
  ];
  for (const size of [5, 11]) {
    const [low, mid, tall] = [height.low, height.mid, height.tall].map((grid) => box(grid, w, h, size));
    layers.push(
      mid.map((v, i) => v / (low[i] + v + EPS)),
      tall.map((v, i) => v / (low[i] + mid[i] + v + EPS)),
    );
  }
  return layers;
}

const HEIGHT_LAYER_COUNT = 11;
/** Where `cellFeatures` puts the inputs that the street strip and the self-checks also read. */
const LAYER = Object.freeze({ bright: 3, green: 4, redOverBlue: 5, heightMean: 28 });

/** One grid per model input. The height inputs are missing (NaN) when `height` is null. */
function cellFeatures({ rgb, height, w, h, trim = 0 }) {
  const missing = new Float32Array(w * h).fill(NaN);
  return [
    ...colorLayers(colorCells(rgb, w, h), w, h, trim),
    ...(height ? heightLayers(height, w, h, trim) : Array.from({ length: HEIGHT_LAYER_COUNT }, () => missing)),
  ];
}

/** The chance (0 to 1) that each cell is mowed grass. Cells left out of `wanted` stay 0: this is the slowest step. */
function grassChance(layers, model, wanted = null) {
  const out = new Float32Array(layers[0].length);
  for (let i = 0; i < out.length; i += 1) {
    if (wanted && !wanted[i]) continue;
    let score = model.base;
    for (const tree of model.trees) {
      let node = 0;
      while (tree.l[node]) {
        const value = layers[tree.f[node]][i];
        const left = Number.isNaN(value) ? tree.m[node] : value <= tree.t[node];
        node = left ? tree.l[node] : tree.r[node];
      }
      score += tree.v[node];
    }
    out[i] = 1 / (1 + Math.exp(-score));
  }
  return out;
}

module.exports = { LAYER, cellFeatures, extreme, grassChance, heightGrids };
