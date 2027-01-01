/**
 * Pure-JS math for Manatee County 5-band (RGB + NIR) pixel-counting turf measurement.
 * Runs inside a worker_thread in production so V8 never blocks the main event loop.
 *
 * All areas are computed in EPSG:2237 (NAD83 / Florida West, US Survey Feet) — never
 * Web Mercator (which overstates area by ~27% at 27.5°N). Integral images use Float64Array
 * to prevent Uint32 sum-of-squares overflow on large parcels.
 */
'use strict';

// EPSG:2237 (NAD83 / Florida West, US Survey Feet) — GRS80 ellipsoid
const GRS80_A = 6378137.0;
const GRS80_F = 1 / 298.257222101;
const GRS80_E2 = 2 * GRS80_F - GRS80_F * GRS80_F;
const GRS80_EP2 = GRS80_E2 / (1 - GRS80_E2);
const FL_WEST_LAT0 = (24 + 20 / 60) * (Math.PI / 180);
const FL_WEST_LON0 = -82.0 * (Math.PI / 180);
const FL_WEST_K0 = 0.999941177;
const FL_WEST_X0_M = 200000.0;
const US_SURVEY_FT_PER_M = 3937 / 1200;

function meridianArc(latRad) {
  const e2 = GRS80_E2;
  const e4 = e2 * e2;
  const e6 = e4 * e2;
  return GRS80_A * (
    (1 - e2 / 4 - (3 * e4) / 64 - (5 * e6) / 256) * latRad
    - ((3 * e2) / 8 + (3 * e4) / 32 + (45 * e6) / 1024) * Math.sin(2 * latRad)
    + ((15 * e4) / 256 + (45 * e6) / 1024) * Math.sin(4 * latRad)
    - ((35 * e6) / 3072) * Math.sin(6 * latRad)
  );
}

const FL_WEST_M0 = meridianArc(FL_WEST_LAT0);

/**
 * Project WGS84/NAD83 [lng, lat] degrees into EPSG:2237 [x, y] US Survey Feet.
 * Matches pyproj EPSG:4326 -> EPSG:2237 to <0.02 ft across Manatee County.
 */
function wgs84ToFloridaWestFeet(lng, lat) {
  const phi = lat * (Math.PI / 180);
  const lam = lng * (Math.PI / 180);
  const sinPhi = Math.sin(phi);
  const cosPhi = Math.cos(phi);
  const tanPhi = Math.tan(phi);
  const N = GRS80_A / Math.sqrt(1 - GRS80_E2 * sinPhi * sinPhi);
  const T = tanPhi * tanPhi;
  const C = GRS80_EP2 * cosPhi * cosPhi;
  const A = cosPhi * (lam - FL_WEST_LON0);
  const A2 = A * A;
  const A3 = A2 * A;
  const A4 = A2 * A2;
  const A5 = A4 * A;
  const A6 = A4 * A2;
  const M = meridianArc(phi);

  const xM = FL_WEST_X0_M + FL_WEST_K0 * N * (
    A
    + ((1 - T + C) * A3) / 6
    + ((5 - 18 * T + T * T + 72 * C - 58 * GRS80_EP2) * A5) / 120
  );
  const yM = FL_WEST_K0 * (
    (M - FL_WEST_M0)
    + N * tanPhi * (
      A2 / 2
      + ((5 - T + 9 * C + 4 * C * C) * A4) / 24
      + ((61 - 58 * T + T * T + 600 * C - 330 * GRS80_EP2) * A6) / 720
    )
  );
  return [xM * US_SURVEY_FT_PER_M, yM * US_SURVEY_FT_PER_M];
}

function polygonAreaSqFt(ring) {
  if (!Array.isArray(ring) || ring.length < 3) return 0;
  let sum = 0;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    sum += ring[j][0] * ring[i][1] - ring[i][0] * ring[j][1];
  }
  return Math.abs(sum) * 0.5;
}

function collectRowCrossings(rings, py, xs) {
  xs.length = 0;
  for (let r = 0; r < rings.length; r++) {
    const ring = rings[r];
    if (ring.length < 3) continue;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const y0 = ring[j][1];
      const y1 = ring[i][1];
      if ((y0 <= py && y1 > py) || (y1 <= py && y0 > py)) {
        xs.push(ring[j][0] + ((py - y0) * (ring[i][0] - ring[j][0])) / (y1 - y0));
      }
    }
  }
}

/**
 * Scanline polygon rasterizer (even-odd fill) for one or more rings in pixel coords.
 */
function rasterizeRings(w, h, rings) {
  const mask = new Uint8Array(w * h);
  if (!rings || rings.length === 0) return mask;
  const xs = [];
  for (let y = 0; y < h; y++) {
    collectRowCrossings(rings, y + 0.5, xs);
    if (xs.length < 2) continue;
    xs.sort((a, b) => a - b);
    const rowOff = y * w;
    for (let k = 0; k + 1 < xs.length; k += 2) {
      const xStart = Math.max(0, Math.ceil(xs[k] - 0.5));
      const xEnd = Math.min(w - 1, Math.floor(xs[k + 1] - 0.5));
      for (let x = xStart; x <= xEnd; x++) mask[rowOff + x] = 1;
    }
  }
  return mask;
}

/**
 * Build a 2D summed-area table (Float64Array of size (h+1)*(w+1)).
 */
function buildIntegral(arr, w, h) {
  const stride = w + 1;
  const sat = new Float64Array(stride * (h + 1));
  for (let y = 0; y < h; y++) {
    let rowSum = 0;
    const srcOff = y * w;
    const dstOff = (y + 1) * stride;
    const prevOff = y * stride;
    for (let x = 0; x < w; x++) {
      rowSum += arr[srcOff + x];
      sat[dstOff + x + 1] = sat[prevOff + x + 1] + rowSum;
    }
  }
  return sat;
}

/**
 * Box mean (and optional std) over k×k window using Float64 integral images.
 */
function boxMeanStd(arr, w, h, k, needStd) {
  const half = (k - 1) >> 1;
  const stride = w + 1;
  const sat = buildIntegral(arr, w, h);
  let satSq = null;
  if (needStd) {
    const sq = new Float64Array(w * h);
    for (let i = 0; i < sq.length; i++) sq[i] = arr[i] * arr[i];
    satSq = buildIntegral(sq, w, h);
  }
  const mean = new Float32Array(w * h);
  const std = needStd ? new Float32Array(w * h) : null;
  for (let y = 0; y < h; y++) {
    const y0 = Math.max(0, y - half);
    const y1 = Math.min(h - 1, y + half);
    const r0 = y0 * stride;
    const r1 = (y1 + 1) * stride;
    const outRow = y * w;
    for (let x = 0; x < w; x++) {
      const x0 = Math.max(0, x - half);
      const x1 = Math.min(w - 1, x + half);
      const area = (y1 - y0 + 1) * (x1 - x0 + 1);
      const sum = sat[r1 + x1 + 1] - sat[r0 + x1 + 1] - sat[r1 + x0] + sat[r0 + x0];
      const m = sum / area;
      mean[outRow + x] = m;
      if (needStd) {
        const sumSq = satSq[r1 + x1 + 1] - satSq[r0 + x1 + 1] - satSq[r1 + x0] + satSq[r0 + x0];
        const v = sumSq / area - m * m;
        std[outRow + x] = v > 0 ? Math.sqrt(v) : 0;
      }
    }
  }
  return { mean, std };
}

function evalGbdtPixel(model, feat) {
  let score = model.initLogOdds;
  const lr = model.learningRate;
  const trees = model.trees;
  for (let ti = 0; ti < trees.length; ti++) {
    const tr = trees[ti];
    const f = tr.f;
    const t = tr.t;
    const l = tr.l;
    const r = tr.r;
    let node = 0;
    while (l[node] !== -1) {
      node = feat[f[node]] <= t[node] ? l[node] : r[node];
    }
    score += lr * tr.v[node];
  }
  return score >= 0 ? 1 : 0;
}

function morphOpening3x3(mask, w, h) {
  const eroded = new Uint8Array(w * h);
  for (let y = 1; y < h - 1; y++) {
    const row = y * w;
    for (let x = 1; x < w - 1; x++) {
      const i = row + x;
      if (mask[i] && mask[i - 1] && mask[i + 1] && mask[i - w] && mask[i + w]) {
        eroded[i] = 1;
      }
    }
  }
  const opened = new Uint8Array(w * h);
  for (let y = 1; y < h - 1; y++) {
    const row = y * w;
    for (let x = 1; x < w - 1; x++) {
      const i = row + x;
      if (eroded[i] || eroded[i - 1] || eroded[i + 1] || eroded[i - w] || eroded[i + w]) {
        opened[i] = 1;
      }
    }
  }
  return opened;
}

function floodFillComponent(mask, visited, queue, start, w, h, targetVal) {
  let head = 0;
  let tail = 0;
  queue[tail++] = start;
  visited[start] = 1;
  let touchesBorder = false;
  const pushIf = (idx) => {
    if (!visited[idx] && mask[idx] === targetVal) {
      visited[idx] = 1;
      queue[tail++] = idx;
    }
  };
  while (head < tail) {
    const cur = queue[head++];
    const cx = cur % w;
    const cy = (cur - cx) / w;
    if (cx === 0 || cy === 0 || cx === w - 1 || cy === h - 1) touchesBorder = true;
    if (cx > 0) pushIf(cur - 1);
    if (cx + 1 < w) pushIf(cur + 1);
    if (cy > 0) pushIf(cur - w);
    if (cy + 1 < h) pushIf(cur + w);
  }
  return { count: tail, touchesBorder };
}

function filterComponents(mask, w, h, minPx, targetVal) {
  const n = w * h;
  const visited = new Uint8Array(n);
  const out = new Uint8Array(mask);
  const queue = new Int32Array(n);
  for (let i = 0; i < n; i++) {
    if (visited[i] || mask[i] !== targetVal) continue;
    const { count, touchesBorder } = floodFillComponent(mask, visited, queue, i, w, h, targetVal);
    if (targetVal === 1 && count < minPx) {
      for (let k = 0; k < count; k++) out[queue[k]] = 0;
    } else if (targetVal === 0 && !touchesBorder && count < minPx) {
      for (let k = 0; k < count; k++) out[queue[k]] = 1;
    }
  }
  return out;
}

/**
 * Classify RGB+NIR pixels into a cleaned binary turf mask (Uint8Array of 0/1).
 */
function computeTurfMask(rgb, nir, w, h, model, pixFt) {
  const n = w * h;
  const sqPerPx = pixFt * pixFt;
  const bright = new Float32Array(n);
  const ndvi = new Float32Array(n);
  const sat = new Float32Array(n);
  const nirF = new Float32Array(n);

  for (let i = 0; i < n; i++) {
    const r = rgb[i * 3];
    const g = rgb[i * 3 + 1];
    const b = rgb[i * 3 + 2];
    const ni = nir[i];
    nirF[i] = ni;
    bright[i] = (r + g + b) / 3;
    ndvi[i] = (ni - r) / (ni + r + 1e-3);
    const mx = r >= g ? (r >= b ? r : b) : (g >= b ? g : b);
    const mn = r <= g ? (r <= b ? r : b) : (g <= b ? g : b);
    sat[i] = mx - mn;
  }

  const { mean: m5, std: s5 } = boxMeanStd(bright, w, h, 5, true);
  const { mean: m15, std: s15 } = boxMeanStd(bright, w, h, 15, true);
  const { mean: nd15, std: nds15 } = boxMeanStd(ndvi, w, h, 15, true);
  const { mean: nd41 } = boxMeanStd(ndvi, w, h, 41, false);
  const { mean: n7, std: ns7 } = boxMeanStd(nirF, w, h, 7, true);
  const { mean: sat15 } = boxMeanStd(sat, w, h, 15, false);

  const raw = new Uint8Array(n);
  const feat = new Float32Array(21);
  for (let i = 0; i < n; i++) {
    const r = rgb[i * 3];
    const g = rgb[i * 3 + 1];
    const b = rgb[i * 3 + 2];
    const ni = nirF[i];
    feat[0] = r;
    feat[1] = g;
    feat[2] = b;
    feat[3] = ni;
    feat[4] = bright[i];
    feat[5] = ndvi[i];
    feat[6] = sat[i];
    feat[7] = 2 * g - r - b;
    feat[8] = r / (g + 1);
    feat[9] = b / (g + 1);
    feat[10] = ni / (bright[i] + 1);
    feat[11] = m5[i];
    feat[12] = s5[i];
    feat[13] = m15[i];
    feat[14] = s15[i];
    feat[15] = nd15[i];
    feat[16] = nds15[i];
    feat[17] = nd41[i];
    feat[18] = n7[i];
    feat[19] = ns7[i];
    feat[20] = sat15[i];
    raw[i] = evalGbdtPixel(model, feat);
  }

  const opened = morphOpening3x3(raw, w, h);
  const noSpecks = filterComponents(opened, w, h, Math.round(15 / sqPerPx), 1);
  const filled = filterComponents(noSpecks, w, h, Math.round(150 / sqPerPx), 0);
  return { turfMask: filled, bright, ndvi };
}

function scoreEdgeStripBand(rectMask, insideMask, houseMask, bigPave, pave, stripMask) {
  let rectPx = 0;
  let outPx = 0;
  let candPx = 0;
  let bigPaveHits = 0;
  let paveHits = 0;
  for (let k = 0; k < rectMask.length; k++) {
    if (!rectMask[k]) continue;
    rectPx++;
    if (insideMask[k]) continue;
    outPx++;
    if (houseMask[k]) continue;
    candPx++;
    bigPaveHits += bigPave[k];
    paveHits += pave[k];
  }
  const ok = rectPx > 0 && outPx >= 0.5 * rectPx && candPx >= 4
    && bigPaveHits / candPx >= 0.15 && paveHits / candPx >= 0.30;
  if (!ok) return;
  for (let k = 0; k < rectMask.length; k++) {
    if (rectMask[k] && !insideMask[k] && !houseMask[k]) stripMask[k] = 1;
  }
}

/**
 * Deterministic 18 ft street-facing curb strip mask (outside residential lots,
 * bordering >= 2,000 sq ft connected pavement).
 */
function computeStreetStripMask(turfMask, bright, ndvi, w, h, lotRingPx, neighborHouseRingsPx, pixFt) {
  const n = w * h;
  const sqPerPx = pixFt * pixFt;
  const pave = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    if (!turfMask[i] && ndvi[i] < 0.05 && bright[i] > 60) pave[i] = 1;
  }
  const bigPave = filterComponents(pave, w, h, Math.round(2000 / sqPerPx), 1);
  const insideMask = rasterizeRings(w, h, [lotRingPx]);
  const houseMask = new Uint8Array(n);
  for (let i = 0; i < neighborHouseRingsPx.length; i++) {
    const single = rasterizeRings(w, h, [neighborHouseRingsPx[i]]);
    for (let k = 0; k < n; k++) houseMask[k] |= single[k];
  }
  const stripMask = new Uint8Array(n);
  const bandPx = 18.0 / pixFt;

  for (let i = 0; i + 1 < lotRingPx.length; i++) {
    const p0 = lotRingPx[i];
    const p1 = lotRingPx[i + 1];
    const len = Math.hypot(p1[0] - p0[0], p1[1] - p0[1]);
    if (len < 2) continue;
    const nx = -(p1[1] - p0[1]) / len;
    const ny = (p1[0] - p0[0]) / len;
    for (const sgn of [1, -1]) {
      const ox = sgn * nx * bandPx;
      const oy = sgn * ny * bandPx;
      const rect = [p0, p1, [p1[0] + ox, p1[1] + oy], [p0[0] + ox, p0[1] + oy], p0];
      scoreEdgeStripBand(rasterizeRings(w, h, [rect]), insideMask, houseMask, bigPave, pave, stripMask);
    }
  }
  return { insideMask, stripMask };
}

function measureParcelPixels({ rgb, nir, w, h, lotRingPx, neighborHouseRingsPx, pixFt, model }) {
  const sqPerPx = pixFt * pixFt;
  const { turfMask, bright, ndvi } = computeTurfMask(rgb, nir, w, h, model, pixFt);
  const { insideMask, stripMask } = computeStreetStripMask(
    turfMask, bright, ndvi, w, h, lotRingPx, neighborHouseRingsPx || [], pixFt,
  );
  let inPx = 0;
  let stripPx = 0;
  for (let i = 0; i < turfMask.length; i++) {
    if (!turfMask[i]) continue;
    if (insideMask[i]) inPx++;
    else if (stripMask[i]) stripPx++;
  }
  const inLotSf = Math.round(inPx * sqPerPx);
  const stripSf = Math.round(stripPx * sqPerPx);
  return {
    inLotSf,
    stripSf,
    totalSf: inLotSf + stripSf,
  };
}

module.exports = {
  wgs84ToFloridaWestFeet,
  polygonAreaSqFt,
  rasterizeRings,
  boxMeanStd,
  computeTurfMask,
  computeStreetStripMask,
  measureParcelPixels,
};
