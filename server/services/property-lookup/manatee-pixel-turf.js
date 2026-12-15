/**
 * Shadow-only Manatee County 2025 3-inch RGB+NIR pixel-counting turf measurement.
 *
 * PR 1 (shadow-only, GATE_MANATEE_PIXEL_TURF_SHADOW, default off):
 * - Runs fire-and-forget AFTER property_lookups persistence (0 ms added lookup latency).
 * - Never mutates estimatedTurfSf, turfSource, or any quote/price.
 * - Persists shadow metrics to property_lookups.property_record._pixelTurfShadow only.
 * - Executes all pixel math inside a worker_thread with concurrency=1 so the main
 *   event loop and node-cron ticks are never blocked.
 */
'use strict';

const path = require('path');
const { Worker } = require('worker_threads');
const sharp = require('sharp');
const logger = require('../logger');
const featureGates = require('../../config/feature-gates');
const { wgs84ToFloridaWestFeet, polygonAreaSqFt } = require('./manatee-pixel-turf-math');

const MODEL_VERSION = '2025-gbdt-v1';
const FLIGHT_YEAR = 2025;
const PIX_FT = 0.5;
const BUF_FT = 45.0;
const MAX_LOT_SQFT = 43560; // 1 acre cap per design review
const MAX_SIDE_PX = 1600;
const FETCH_TIMEOUT_MS = 8000;
const WORKER_TIMEOUT_MS = 10000;
const GENERIC_UA = 'Mozilla/5.0 (compatible; ParcelMeasurement/1.0)';

const AERIAL_URL = 'https://www.mymanatee.org/gisimg/rest/services/2025/AERIAL_2025_RGB/ImageServer/exportImage';
const PAO_QUERY_URL = 'https://gis.manateepao.gov/arcgis/rest/services/Website/WebLayers/MapServer/0/query';
const WORKER_PATH = path.join(__dirname, 'manatee-pixel-turf-worker.js');

let activeWorkers = 0;

function isCoordPair(pt) {
  return Array.isArray(pt) && typeof pt[0] === 'number' && typeof pt[1] === 'number';
}

function ringsFromGeometry(polygon) {
  if (!polygon || typeof polygon !== 'object') return null;
  if (polygon.type === 'Polygon') return polygon.coordinates;
  if (Array.isArray(polygon.rings)) return polygon.rings;
  if (!Array.isArray(polygon)) return null;
  return isCoordPair(polygon[0]) ? [polygon] : polygon;
}

function extractSingleRingWgs84(polygon) {
  if (polygon?.type === 'MultiPolygon') return { ring: null, multi: true };
  const rings = ringsFromGeometry(polygon);
  if (!Array.isArray(rings) || rings.length === 0) return { ring: null, multi: false };
  if (rings.length > 1) return { ring: null, multi: true };
  return { ring: isCoordPair(rings[0]?.[0]) ? rings[0] : null, multi: false };
}

function extractAllPolygonRings(geom) {
  if (!geom || typeof geom !== 'object') return null;
  if (geom.type === 'Polygon' && Array.isArray(geom.coordinates)) return geom.coordinates;
  if (geom.type === 'MultiPolygon' && Array.isArray(geom.coordinates)) {
    return geom.coordinates.flat();
  }
  return null;
}

function isResidentialNeighbor(props) {
  const desc = String(props?.CUR_MAN_LUC_DESC || '');
  if (desc.includes('Common') || props?.PAR_COMAREA_FLAG === 'Y') return false;
  if (desc.includes('Residential') || /Duplex|Villa|Townhome|Condo|Mobile Home/i.test(desc)) return true;
  const dor = String(props?.CUR_DOR_LUC_CODE || '').trim();
  return /^0[0-9]/.test(dor);
}

function isSingleFamilyResidential(enriched) {
  if (!enriched || enriched.isCommercial || enriched.unitScopedLookup) {
    return { ok: false, reason: 'commercial_or_unit_scoped' };
  }
  const ptype = String(enriched.propertyType || '').trim().toLowerCase();
  const isSfr = ptype === 'single family' || ptype === 'single-family' || ptype === 'single_family' || ptype === 'sfr';
  if (!isSfr) {
    return { ok: false, reason: 'non_sfr_property_type' };
  }
  const yearBuilt = Number(enriched.yearBuilt);
  if (!Number.isFinite(yearBuilt) || yearBuilt <= 0 || yearBuilt >= FLIGHT_YEAR) {
    return { ok: false, reason: 'year_built_ineligible' };
  }
  return { ok: true };
}

function checkEligibility({ parcel, enriched }) {
  if (!parcel || String(parcel.county || '').trim().toLowerCase() !== 'manatee') {
    return { ok: false, reason: 'not_manatee' };
  }
  const sfr = isSingleFamilyResidential(enriched);
  if (!sfr.ok) return sfr;
  const { ring: ringWgs84, multi } = extractSingleRingWgs84(parcel.polygon);
  if (multi) return { ok: false, reason: 'unsupported_multi_ring_polygon' };
  if (!ringWgs84 || ringWgs84.length < 4 || !ringWgs84.every(isCoordPair)) {
    return { ok: false, reason: 'missing_polygon' };
  }
  const ringSp = ringWgs84.map(([lng, lat]) => wgs84ToFloridaWestFeet(lng, lat));
  const lotAreaSf = Math.round(polygonAreaSqFt(ringSp));
  if (lotAreaSf <= 0 || lotAreaSf > MAX_LOT_SQFT) {
    return { ok: false, reason: 'lot_out_of_bounds' };
  }
  return { ok: true, ringSp, lotAreaSf };
}

function ringBounds(ring) {
  let minx = Infinity;
  let miny = Infinity;
  let maxx = -Infinity;
  let maxy = -Infinity;
  for (const [x, y] of ring) {
    if (x < minx) minx = x;
    if (y < miny) miny = y;
    if (x > maxx) maxx = x;
    if (y > maxy) maxy = y;
  }
  return { minx, miny, maxx, maxy };
}

async function fetchBodyWithTimeout(url, fetchImpl, readBody, timeoutMs = FETCH_TIMEOUT_MS) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, {
      headers: { 'User-Agent': GENERIC_UA },
      signal: ctrl.signal,
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await readBody(res);
  } finally {
    clearTimeout(timer);
  }
}

async function fetchAerialBands({ bbox, w, h }, fetchImpl, timeoutMs = FETCH_TIMEOUT_MS) {
  const params = new URLSearchParams({
    bbox: `${bbox.minx},${bbox.miny},${bbox.maxx},${bbox.maxy}`,
    bboxSR: '2237',
    imageSR: '2237',
    size: `${w},${h}`,
    format: 'tiff',
    pixelType: 'U8',
    bandIds: '0,1,2,3',
    renderingRule: JSON.stringify({ rasterFunction: 'None' }),
    interpolation: 'RSP_BilinearInterpolation',
    f: 'image',
  });
  const tiffBuf = await fetchBodyWithTimeout(`${AERIAL_URL}?${params}`, fetchImpl, (r) => r.arrayBuffer(), timeoutMs);
  const raw = await sharp(Buffer.from(tiffBuf)).raw().toBuffer({ resolveWithObject: true });
  if (raw.info.width !== w || raw.info.height !== h || raw.info.channels < 4) {
    throw new Error('aerial_dimension_mismatch');
  }
  const n = w * h;
  const ch = raw.info.channels;
  const src = raw.data;
  const rgb = new Uint8Array(n * 3);
  const nir = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    const off = i * ch;
    rgb[i * 3] = src[off];
    rgb[i * 3 + 1] = src[off + 1];
    rgb[i * 3 + 2] = src[off + 2];
    nir[i] = src[off + 3];
  }
  return { rgb, nir };
}

function isBlankImagery(rgb, nir) {
  let rgbNonZero = 0;
  let nirNonZero = 0;
  for (let i = 0; i < nir.length; i += 17) {
    if (nir[i] > 0) nirNonZero++;
    if (rgb[i * 3] > 0 || rgb[i * 3 + 1] > 0 || rgb[i * 3 + 2] > 0) rgbNonZero++;
  }
  return rgbNonZero === 0 || nirNonZero === 0;
}

async function fetchNeighborResidentialRings(bbox, fetchImpl, timeoutMs = FETCH_TIMEOUT_MS) {
  const qs = new URLSearchParams({
    geometry: `${bbox.minx},${bbox.miny},${bbox.maxx},${bbox.maxy}`,
    geometryType: 'esriGeometryEnvelope',
    inSR: '2237',
    spatialRel: 'esriSpatialRelIntersects',
    outFields: 'PARID,CUR_DOR_LUC_CODE,CUR_MAN_LUC_DESC,PAR_COMAREA_FLAG',
    outSR: '2237',
    f: 'geojson',
  });
  const data = await fetchBodyWithTimeout(`${PAO_QUERY_URL}?${qs}`, fetchImpl, (r) => r.json(), timeoutMs);
  if (!data || data.error || !Array.isArray(data.features)) {
    throw new Error('neighbor_arcgis_error');
  }
  const rings = [];
  for (const f of data.features) {
    if (!isResidentialNeighbor(f?.properties)) continue;
    const polyRings = extractAllPolygonRings(f.geometry);
    if (!polyRings || polyRings.length === 0) throw new Error('neighbor_unsupported_geometry');
    for (const r of polyRings) {
      if (Array.isArray(r) && r.length >= 4 && r.every(isCoordPair)) rings.push(r);
    }
  }
  return rings;
}

function runWorker(payload, timeoutMs = WORKER_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(WORKER_PATH, { workerData: payload });
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      worker.terminate().catch(() => {});
      reject(new Error('worker_timeout'));
    }, timeoutMs);
    worker.once('message', (msg) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(msg);
    });
    worker.once('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    worker.once('exit', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error(`worker_exit_${code}`));
    });
  });
}

function pctDelta(measured, baseline) {
  if (!Number.isFinite(baseline) || baseline <= 0) return null;
  return Math.round(((measured - baseline) / baseline) * 1000) / 10;
}

function finiteNonNegOrNull(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function readVisionTurfBaseline(enriched) {
  const src = String(enriched?.turfSource || '').trim().toLowerCase();
  if (src !== 'vision') return null;
  return finiteNonNegOrNull(enriched?.estimatedTurfSf);
}

function buildFallbackPayload(reason, enriched, elapsedMs) {
  return {
    version: MODEL_VERSION,
    flightYear: FLIGHT_YEAR,
    status: 'fallback',
    fallbackReason: reason,
    aiTurfSource: enriched?.turfSource || null,
    aiTurfSf: readVisionTurfBaseline(enriched),
    pixelInLotSf: null,
    pixelStripSf: null,
    pixelTotalSf: null,
    lotSqFt: finiteNonNegOrNull(enriched?.lotSqFt),
    countyTurfCeilingSf: finiteNonNegOrNull(enriched?.countyTurfCeilingSf),
    deltaInLotVsAiPct: null,
    deltaTotalVsAiPct: null,
    elapsedMs,
    measuredAt: new Date().toISOString(),
  };
}

function computePaddedRasterSpec(ringSp) {
  const b = ringBounds(ringSp);
  const bbox = {
    minx: b.minx - BUF_FT,
    miny: b.miny - BUF_FT,
    maxx: b.maxx + BUF_FT,
    maxy: b.maxy + BUF_FT,
  };
  const w = Math.round((bbox.maxx - bbox.minx) / PIX_FT);
  const h = Math.round((bbox.maxy - bbox.miny) / PIX_FT);
  if (w <= 0 || h <= 0 || w > MAX_SIDE_PX || h > MAX_SIDE_PX) return null;
  return { bbox, w, h };
}

function buildOkShadowPayload({ measured, elig, enriched, elapsedMs }) {
  const aiTurfSf = readVisionTurfBaseline(enriched);
  return {
    version: MODEL_VERSION,
    flightYear: FLIGHT_YEAR,
    status: 'ok',
    fallbackReason: null,
    aiTurfSource: enriched?.turfSource || null,
    aiTurfSf,
    pixelInLotSf: measured.inLotSf,
    pixelStripSf: measured.stripSf,
    pixelTotalSf: measured.totalSf,
    lotSqFt: elig.lotAreaSf,
    countyTurfCeilingSf: finiteNonNegOrNull(enriched?.countyTurfCeilingSf),
    deltaInLotVsAiPct: pctDelta(measured.inLotSf, aiTurfSf),
    deltaTotalVsAiPct: pctDelta(measured.totalSf, aiTurfSf),
    elapsedMs,
    measuredAt: new Date().toISOString(),
  };
}

async function runManateePixelTurfShadow({
  parcel,
  enriched,
  fetchImpl = global.fetch,
  workerRunner = runWorker,
  timeoutMs = FETCH_TIMEOUT_MS,
}) {
  const t0 = Date.now();
  const elig = checkEligibility({ parcel, enriched });
  if (!elig.ok) return buildFallbackPayload(elig.reason, enriched, Date.now() - t0);

  const spec = computePaddedRasterSpec(elig.ringSp);
  if (!spec) return buildFallbackPayload('image_too_large', enriched, Date.now() - t0);

  const fetchSettled = await Promise.allSettled([
    fetchAerialBands(spec, fetchImpl, timeoutMs),
    fetchNeighborResidentialRings(spec.bbox, fetchImpl, timeoutMs),
  ]);
  const failed = fetchSettled.find((s) => s.status === 'rejected');
  if (failed) {
    return buildFallbackPayload(`fetch_failed:${failed.reason?.message || 'unknown'}`, enriched, Date.now() - t0);
  }
  const aerial = fetchSettled[0].value;
  const neighborRingsSp = fetchSettled[1].value;

  if (isBlankImagery(aerial.rgb, aerial.nir)) {
    return buildFallbackPayload('blank_imagery', enriched, Date.now() - t0);
  }

  const remainingMs = Math.max(500, timeoutMs - (Date.now() - t0));
  const toPx = ([x, y]) => [(x - spec.bbox.minx) / PIX_FT, (spec.bbox.maxy - y) / PIX_FT];
  const rgbBuf = aerial.rgb.buffer.slice(aerial.rgb.byteOffset, aerial.rgb.byteOffset + aerial.rgb.byteLength);
  const nirBuf = aerial.nir.buffer.slice(aerial.nir.byteOffset, aerial.nir.byteOffset + aerial.nir.byteLength);

  try {
    const measured = await workerRunner({
      rgbBuffer: rgbBuf,
      nirBuffer: nirBuf,
      w: spec.w,
      h: spec.h,
      lotRingPx: elig.ringSp.map(toPx),
      neighborHouseRingsPx: neighborRingsSp.map((ring) => ring.map(toPx)),
      pixFt: PIX_FT,
    }, remainingMs);
    return buildOkShadowPayload({ measured, elig, enriched, elapsedMs: Date.now() - t0 });
  } catch (err) {
    return buildFallbackPayload(`worker_failed:${err?.message || 'unknown'}`, enriched, Date.now() - t0);
  }
}

/**
 * Fire-and-forget shadow scheduler with concurrency=1 queue cap.
 * Never throws; never awaits on the lookup response path.
 */
function scheduleManateePixelTurfShadow({ address, parcel, enriched, attachShadow, attemptId, fetchImpl, workerRunner }) {
  if (!address || typeof attachShadow !== 'function') return false;
  if (activeWorkers >= 1) {
    logger.info('[manatee-pixel-turf] shadow skipped (worker busy)');
    return false;
  }
  activeWorkers++;
  Promise.resolve()
    .then(() => runManateePixelTurfShadow({ parcel, enriched, fetchImpl, workerRunner }))
    .then((shadow) => attachShadow(address, shadow, attemptId))
    .catch((err) => {
      logger.warn('[manatee-pixel-turf] shadow failed', { message: err?.message || 'unknown' });
    })
    .finally(() => {
      activeWorkers = Math.max(0, activeWorkers - 1);
    });
  return true;
}

function maybeScheduleManateePixelTurfShadow(address, lookupResult, attachShadow, attemptId) {
  try {
    if (!address || !lookupResult?.propertyRecord || lookupResult?.meta?.cache === 'hit') return false;
    if (lookupResult.propertyRecord._pixelTurf) return false;
    if (!featureGates.manateePixelTurfShadowLive()) return false;
    const parcel = lookupResult.propertyRecord._parcel;
    const enriched = lookupResult.enriched;
    if (!checkEligibility({ parcel, enriched }).ok) return false;
    return scheduleManateePixelTurfShadow({ address, parcel, enriched, attachShadow, attemptId });
  } catch {
    return false;
  }
}

const LIVE_TIMEOUT_MS = 20000;
const LIVE_PREFETCH_TIMEOUT_MS = 25000;
const LIVE_PREFETCH_TAIL_WAIT_MS = 8000;
const LIVE_MIN_TURF_SQFT = 300;
const LIVE_CEILING_SLACK = 1.15;

/**
 * Starts the Manatee 4-band TIFF + PAO neighbor fetch and pixel worker in parallel
 * BEFORE Google Maps / AI vision calls run (~12-18s), so daytime Manatee ImageServer
 * responses (15-23s) finish with minimal or zero added wait time. Never throws.
 */
function startManateePixelTurfPrefetch(propertyRecord, { timeoutMs = LIVE_PREFETCH_TIMEOUT_MS, fetchImpl, workerRunner } = {}) {
  try {
    if (!featureGates.manateePixelTurfLive() || !propertyRecord?._parcel || activeWorkers >= 1) {
      return null;
    }
    if (propertyRecord.measuredTurfSf != null) return null;
    const yr = Number(propertyRecord.yearBuilt ?? propertyRecord._parcel.yearBuilt);
    const preEnriched = {
      isCommercial: Boolean(propertyRecord.isCommercial),
      propertyType: propertyRecord.propertyType || 'Single Family',
      yearBuilt: yr,
    };
    if (!checkEligibility({ parcel: propertyRecord._parcel, enriched: preEnriched }).ok) {
      return null;
    }
    activeWorkers++;
    const promise = Promise.resolve()
      .then(() => runManateePixelTurfShadow({
        parcel: propertyRecord._parcel,
        enriched: preEnriched,
        fetchImpl,
        workerRunner,
        timeoutMs,
      }))
      .catch(() => null)
      .finally(() => {
        activeWorkers = Math.max(0, activeWorkers - 1);
      });
    return { promise };
  } catch {
    return null;
  }
}

function waitWithTailCap(promise, tailWaitMs) {
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) { settled = true; resolve(null); }
    }, tailWaitMs);
    if (typeof timer.unref === 'function') timer.unref();
    promise.then((val) => {
      if (!settled) { settled = true; clearTimeout(timer); resolve(val); }
    }, () => {
      if (!settled) { settled = true; clearTimeout(timer); resolve(null); }
    });
  });
}

function canApplyLivePixelTurf(lookupResult) {
  if (!lookupResult?.enriched || !lookupResult?.propertyRecord?._parcel) return false;
  if (lookupResult?.meta?.cache === 'hit') return false;
  if (lookupResult.enriched.measuredTurfSf != null) return false;
  if (lookupResult.enriched.turfObservation === 'unobservable') return false;
  return checkEligibility({
    parcel: lookupResult.propertyRecord._parcel,
    enriched: lookupResult.enriched,
  }).ok;
}

function passesLiveSanityGuards(shadow, enriched) {
  if (!shadow || shadow.status !== 'ok') return false;
  if (!Number.isFinite(shadow.pixelTotalSf) || shadow.pixelTotalSf < LIVE_MIN_TURF_SQFT) return false;
  const ceiling = finiteNonNegOrNull(enriched?.countyTurfCeilingSf);
  if (ceiling !== null && shadow.pixelInLotSf > ceiling * LIVE_CEILING_SLACK) {
    return false;
  }
  return true;
}

function applyPixelTurfToEnriched(enriched, pixelTurf) {
  enriched.estimatedTurfSf = pixelTurf.totalSf;
  enriched.turfSource = 'vision';
  enriched.turfMethod = 'manatee_aerial_pixel';
  enriched.turfCappedToParcel = false;
  enriched.pixelTurf = pixelTurf;
  // In-lot area already passed the county in-lot ceiling check; include accepted curb strip
  // in the ceiling so downstream computeTurfArea never clamps valid curb-strip turf.
  const ceiling = finiteNonNegOrNull(enriched.countyTurfCeilingSf);
  if (ceiling !== null && pixelTurf.stripSf > 0) {
    enriched.countyTurfCeilingSf = Math.round(ceiling + pixelTurf.stripSf);
  }
}

/**
 * Re-applies persisted propertyRecord._pixelTurf on cache hits while GATE_MANATEE_PIXEL_TURF_LIVE is on,
 * keeping fresh lookups and public-quote cache reads consistent. Never throws.
 */
function reapplyStoredManateePixelTurf(lookupResult) {
  try {
    if (!featureGates.manateePixelTurfLive()) return false;
    const stored = lookupResult?.propertyRecord?._pixelTurf;
    const enriched = lookupResult?.enriched;
    if (!stored || !enriched || enriched.measuredTurfSf != null || enriched.turfObservation === 'unobservable') {
      return false;
    }
    if (!checkEligibility({ parcel: lookupResult.propertyRecord._parcel, enriched }).ok) {
      return false;
    }
    if (!passesLiveSanityGuards({ status: 'ok', pixelInLotSf: stored.inLotSf, pixelTotalSf: stored.totalSf }, enriched)) {
      return false;
    }
    applyPixelTurfToEnriched(enriched, stored);
    return true;
  } catch {
    return false;
  }
}

async function resolveLiveShadow(lookupResult, { prefetch, timeoutMs, tailWaitMs, fetchImpl, workerRunner }) {
  if (prefetch?.promise) {
    return waitWithTailCap(prefetch.promise, tailWaitMs);
  }
  if (activeWorkers >= 1) return null;
  activeWorkers++;
  try {
    return await runManateePixelTurfShadow({
      parcel: lookupResult.propertyRecord._parcel,
      enriched: lookupResult.enriched,
      fetchImpl,
      workerRunner,
      timeoutMs,
    });
  } finally {
    activeWorkers = Math.max(0, activeWorkers - 1);
  }
}

/**
 * Live Manatee pixel-turf application (PR 2, gated behind GATE_MANATEE_PIXEL_TURF_LIVE).
 * Reuses parallel prefetch when available (started before AI vision), enforces concurrency=1,
 * persists _pixelTurf on propertyRecord for cache-hit parity, and applies in-lot + curb strip.
 */
async function applyLiveManateePixelTurf(
  lookupResult,
  { prefetch = null, timeoutMs = LIVE_TIMEOUT_MS, tailWaitMs = LIVE_PREFETCH_TAIL_WAIT_MS, fetchImpl, workerRunner } = {},
) {
  try {
    if (!featureGates.manateePixelTurfLive() || !canApplyLivePixelTurf(lookupResult)) return false;
    const shadow = await resolveLiveShadow(lookupResult, { prefetch, timeoutMs, tailWaitMs, fetchImpl, workerRunner });
    if (!passesLiveSanityGuards(shadow, lookupResult.enriched)) return false;
    const pixelTurf = {
      version: shadow.version,
      inLotSf: shadow.pixelInLotSf,
      stripSf: shadow.pixelStripSf,
      totalSf: shadow.pixelTotalSf,
      lotSqFt: shadow.lotSqFt,
      lookupLotSqFt: finiteNonNegOrNull(lookupResult.enriched.lotSqFt),
      aiTurfSf: readVisionTurfBaseline(lookupResult.enriched),
      elapsedMs: shadow.elapsedMs,
    };
    lookupResult.propertyRecord._pixelTurf = pixelTurf;
    applyPixelTurfToEnriched(lookupResult.enriched, pixelTurf);
    return true;
  } catch (err) {
    logger.warn('[manatee-pixel-turf] live apply fell back to AI', { message: err?.message || 'unknown' });
    return false;
  }
}

/**
 * Shared parcel-bound pixel-turf resolver for both admin (translateV2CallToV1Input)
 * and public-quote (/calculate) paths. Invalidates parcel-bound pixel turf whenever
 * the requested lot differs from the lookup's measured lot.
 */
function isPixelTurfLotStale(profile, lotSqFt) {
  if (profile?.turfMethod !== 'manatee_aerial_pixel') return false;
  const origLot = Number(profile.pixelTurf?.lookupLotSqFt || profile.lotSqFt);
  return origLot > 0 && Math.abs(Number(lotSqFt) - origLot) > 1;
}

function resolvePixelTurfFieldsForEngine(profile, lotSqFt) {
  if (isPixelTurfLotStale(profile, lotSqFt)) {
    return { estimatedTurfSf: undefined, turfSource: null, pixelTurfStripSf: undefined };
  }
  const strip = profile?.turfMethod === 'manatee_aerial_pixel' && Number(profile.pixelTurf?.stripSf) > 0
    ? Number(profile.pixelTurf.stripSf)
    : undefined;
  return {
    estimatedTurfSf: profile?.estimatedTurfSf,
    turfSource: profile?.turfSource || null,
    pixelTurfStripSf: strip,
  };
}

function applyTrustedTurfToPublicEngineInput(engineInput, trustedTurf, lot, condoScopeLotFlag, num) {
  const parcelCapStale = isPixelTurfLotStale(trustedTurf, lot)
    || (trustedTurf.turfCappedToParcel === true && Number(trustedTurf.lotSqFt) > 0 && Math.abs(Number(lot) - Number(trustedTurf.lotSqFt)) > 1);
  if (parcelCapStale || condoScopeLotFlag) return;
  const resolved = resolvePixelTurfFieldsForEngine(trustedTurf, lot);
  engineInput.estimatedTurfSf = num(resolved.estimatedTurfSf);
  if (resolved.turfSource) engineInput.turfSource = resolved.turfSource;
  if (trustedTurf.turfCappedToParcel === true) engineInput.turfCappedToParcel = true;
  if (resolved.pixelTurfStripSf) engineInput.pixelTurfStripSf = resolved.pixelTurfStripSf;
}

module.exports = {
  checkEligibility,
  runManateePixelTurfShadow,
  scheduleManateePixelTurfShadow,
  maybeScheduleManateePixelTurfShadow,
  applyLiveManateePixelTurf,
  startManateePixelTurfPrefetch,
  reapplyStoredManateePixelTurf,
  isPixelTurfLotStale,
  resolvePixelTurfFieldsForEngine,
  applyTrustedTurfToPublicEngineInput,
  _private: {
    extractSingleRingWgs84,
    isResidentialNeighbor,
    isBlankImagery,
    pctDelta,
    getActiveWorkers: () => activeWorkers,
  },
};
