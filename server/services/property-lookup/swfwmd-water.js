/**
 * SWFWMD 2023 Land Use & Land Cover water/wetland proximity lookup ($0/mo).
 *
 * Owner ruling 2026-12-01 ("gis 50ft"): replaces satellite-photo guesswork
 * with Florida's official Southwest Florida Water Management District 2023
 * LULC MapServer (layer 3, FLUCCS 5000-6999: streams/canals, lakes, retention
 * ponds/reservoirs, bays/estuaries, marshes/wetlands) covering Manatee,
 * Sarasota, Charlotte, and Hillsborough counties.
 *
 * Queries SWFWMD with the FDOR parcel polygon and ArcGIS server-side
 * `distance=50` ft (`esriSRUnit_Foot`) buffer so rotated/irregular lots are
 * measured from the actual parcel edge rather than an axis-aligned bounding
 * box (falling back to a 75-ft point buffer when no valid parcel polygon is
 * available or the parcel spans > 600 ft such as an HOA/condo master lot).
 *
 * Cached 180 days on property_record._waterGis (sibling pattern to _floodZone
 * / fema-nfhl.js). A clean zero-hit persists { checked: true, nearWater: false }
 * so dry inland parcels are not re-queried; an outage/timeout returns null and
 * is NOT persisted so vision fallback applies and the next lookup retries.
 *
 * Tunables:
 *   SWFWMD_WATER_URL        — ArcGIS layer query endpoint override
 *   SWFWMD_WATER_TIMEOUT_MS — request timeout in ms (default 3500)
 *   SWFWMD_WATER_DISABLED=1 — kill switch (lookups return null)
 *
 * All logs prefixed `[swfwmd-water]`; coordinates only ever log coarse (2dp)
 * per AGENTS.md PII rules.
 */

const logger = require('../logger');

const DEFAULT_SWFWMD_WATER_URL = 'https://www25.swfwmd.state.fl.us/arcgis12/rest/services/OpenData/LandUseLandCoverPost2014/MapServer/3/query';
const DEFAULT_SWFWMD_WATER_TIMEOUT_MS = 3500;
const WATER_OUT_FIELDS = ['FLUCCSCODE', 'FLUCSDESC'];
const WATER_WHERE = 'FLUCCSCODE >= 5000 AND FLUCCSCODE < 7000';
const WATER_DISTANCE_UNITS = 'esriSRUnit_Foot';
const FEET_PER_DEG_LAT = 364000;
const PARCEL_BUFFER_FT = 50;
const POINT_FALLBACK_BUFFER_FT = 75;
const MAX_PARCEL_SPAN_FT = 600;
const MIN_RING_TWICE_AREA_DEG2 = 1e-12;

function swfwmdWaterUrl() {
  return process.env.SWFWMD_WATER_URL || DEFAULT_SWFWMD_WATER_URL;
}

function swfwmdWaterTimeoutMs() {
  const n = Number(process.env.SWFWMD_WATER_TIMEOUT_MS);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : DEFAULT_SWFWMD_WATER_TIMEOUT_MS;
}

function isSwfwmdWaterDisabled() {
  const flag = process.env.SWFWMD_WATER_DISABLED;
  return flag === '1' || flag === 'true' || flag === 'on';
}

function coarseCoord(value) {
  return Number.isFinite(value) ? Number(value.toFixed(2)) : null;
}

function ringHasArea(ring) {
  let twiceArea = 0;
  for (let i = 0; i < ring.length - 1; i++) {
    twiceArea += ring[i][0] * ring[i + 1][1] - ring[i + 1][0] * ring[i][1];
  }
  return Math.abs(twiceArea) > MIN_RING_TWICE_AREA_DEG2;
}

function normalizePolygonRing(ring) {
  if (!Array.isArray(ring) || ring.length < 3) return null;
  const pts = [];
  for (const pt of ring) {
    if (!Array.isArray(pt) || pt.length < 2) continue;
    const lng = Number(pt[0]);
    const lat = Number(pt[1]);
    if (!Number.isFinite(lng) || !Number.isFinite(lat)) continue;
    pts.push([lng, lat]);
  }
  if (pts.length < 3) return null;
  const first = pts[0];
  const last = pts[pts.length - 1];
  if (first[0] !== last[0] || first[1] !== last[1]) {
    pts.push([first[0], first[1]]);
  }
  return pts.length >= 4 && ringHasArea(pts) ? pts : null;
}

function normalizePolygonRings(polygon) {
  if (!Array.isArray(polygon) || !polygon.length) return null;
  const rings = [];
  for (const ring of polygon) {
    const normalized = normalizePolygonRing(ring);
    if (normalized) rings.push(normalized);
  }
  return rings.length ? rings : null;
}

function polygonBounds(rings) {
  if (!Array.isArray(rings) || !rings.length) return null;
  let xmin = Infinity;
  let ymin = Infinity;
  let xmax = -Infinity;
  let ymax = -Infinity;
  for (const ring of rings) {
    for (const pt of ring) {
      if (pt[0] < xmin) xmin = pt[0];
      if (pt[0] > xmax) xmax = pt[0];
      if (pt[1] < ymin) ymin = pt[1];
      if (pt[1] > ymax) ymax = pt[1];
    }
  }
  return Number.isFinite(xmin) ? { xmin, ymin, xmax, ymax } : null;
}

function buildSearchGeometry({ lat, lng, polygon = null, bufferFt = PARCEL_BUFFER_FT }) {
  const buf = Number.isFinite(bufferFt) && bufferFt > 0 ? bufferFt : PARCEL_BUFFER_FT;
  const rings = normalizePolygonRings(polygon);
  const bounds = rings ? polygonBounds(rings) : null;
  if (bounds) {
    const midLat = (bounds.ymin + bounds.ymax) / 2;
    const cosLat = Math.max(0.2, Math.cos((midLat * Math.PI) / 180));
    const widthFt = (bounds.xmax - bounds.xmin) * FEET_PER_DEG_LAT * cosLat;
    const heightFt = (bounds.ymax - bounds.ymin) * FEET_PER_DEG_LAT;
    if (Math.max(widthFt, heightFt) <= MAX_PARCEL_SPAN_FT) {
      return {
        geometry: {
          rings,
          spatialReference: { wkid: 4326 },
        },
        geometryType: 'esriGeometryPolygon',
        distanceFt: buf,
        bufferFt: buf,
        geometryMode: 'parcel_50ft',
      };
    }
  }

  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  const fb = POINT_FALLBACK_BUFFER_FT;
  return {
    geometry: {
      x: lng,
      y: lat,
      spatialReference: { wkid: 4326 },
    },
    geometryType: 'esriGeometryPoint',
    distanceFt: fb,
    bufferFt: fb,
    geometryMode: 'point_75ft',
  };
}

function classifyFluccsWaterFeatures(features = []) {
  const codes = new Set();
  const descs = new Set();
  for (const feature of Array.isArray(features) ? features : []) {
    const attrs = feature?.attributes || {};
    const code = Number(attrs.FLUCCSCODE);
    if (!Number.isFinite(code) || code < 5000 || code >= 7000) continue;
    codes.add(code);
    const desc = String(attrs.FLUCSDESC ?? '').trim();
    if (desc) descs.add(desc);
  }

  const fluccsCodes = [...codes].sort((a, b) => a - b);
  const descriptions = [...descs];
  if (!fluccsCodes.length) {
    return {
      nearWater: false,
      waterProximity: 'NONE',
      waterDistance: 'NONE',
      fluccsCodes,
      descriptions,
    };
  }

  let waterProximity = 'LAKE_ADJACENT';
  if (fluccsCodes.some((c) => (c >= 5100 && c < 5200) || (c >= 5400 && c < 5500))) {
    waterProximity = 'CANAL_ADJACENT';
  } else if (fluccsCodes.some((c) => c >= 6000 && c < 7000)) {
    waterProximity = 'WETLAND_ADJACENT';
  }

  return {
    nearWater: true,
    waterProximity,
    waterDistance: 'ADJACENT',
    fluccsCodes,
    descriptions,
  };
}

async function lookupWaterGisByParcel({ lat, lng, polygon = null } = {}, options = {}) {
  if (isSwfwmdWaterDisabled()) {
    logger.info('[swfwmd-water] skipped — SWFWMD_WATER_DISABLED');
    return null;
  }

  const search = buildSearchGeometry({ lat, lng, polygon, bufferFt: options.bufferFt });
  if (!search) return null;

  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
    ? Math.floor(options.timeoutMs)
    : swfwmdWaterTimeoutMs();

  const params = new URLSearchParams({
    f: 'json',
    where: WATER_WHERE,
    geometry: JSON.stringify(search.geometry),
    geometryType: search.geometryType,
    inSR: '4326',
    spatialRel: 'esriSpatialRelIntersects',
    distance: String(search.distanceFt),
    units: WATER_DISTANCE_UNITS,
    outFields: WATER_OUT_FIELDS.join(','),
    returnGeometry: 'false',
  });

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const t0 = Date.now();

  try {
    const resp = await fetch(swfwmdWaterUrl(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: params.toString(),
      signal: controller.signal,
    });
    if (!resp.ok) throw new Error(`SWFWMD LULC ${resp.status}`);
    const data = await resp.json();
    if (data?.error) throw new Error(`SWFWMD LULC error: ${data.error.message || data.error.code}`);

    const classification = classifyFluccsWaterFeatures(data?.features);
    logger.info('[swfwmd-water] checked', {
      nearWater: classification.nearWater,
      waterProximity: classification.waterProximity,
      geometryMode: search.geometryMode,
      latApprox: coarseCoord(lat),
      lngApprox: coarseCoord(lng),
      elapsedMs: Date.now() - t0,
    });
    return {
      checked: true,
      ...classification,
      bufferFt: search.bufferFt,
      geometryMode: search.geometryMode,
      source: 'swfwmd_lulc_2023',
    };
  } catch (err) {
    logger.warn('[swfwmd-water] lookup failed', {
      error: err?.message || String(err),
      latApprox: coarseCoord(lat),
      lngApprox: coarseCoord(lng),
      elapsedMs: Date.now() - t0,
    });
    if (options.rethrowErrors) throw err;
    return null;
  } finally {
    clearTimeout(timer);
  }
}

module.exports = {
  lookupWaterGisByParcel,
  swfwmdWaterTimeoutMs,
  _private: {
    normalizePolygonRings,
    polygonBounds,
    buildSearchGeometry,
    classifyFluccsWaterFeatures,
    isSwfwmdWaterDisabled,
    PARCEL_BUFFER_FT,
    POINT_FALLBACK_BUFFER_FT,
    MAX_PARCEL_SPAN_FT,
  },
};
