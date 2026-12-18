'use strict';

const logger = require('./logger');
const { countyKey, latLngToMercator, mercatorToNorm, normToLocalMeters, measureRunFeet } = require('./roof-imagery-geometry');

const FOOTPRINT_TIMEOUT_MS = 6000;
const SQ_FEET_PER_SQ_METER = 1 / (0.3048 * 0.3048);
const FOOTPRINT_ENDPOINTS = Object.freeze({
  sarasota: 'https://ags3.scgov.net/server/rest/services/Hosted/BuildingFootprint/FeatureServer/0/query',
  fema: 'https://services2.arcgis.com/FiaPA4ga0iQKduv3/arcgis/rest/services/USA_Structures_View/FeatureServer/0/query',
});

function ringContainsPoint(ring, lng, lat) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i, i += 1) {
    const [xi, yi] = ring[i] || [];
    const [xj, yj] = ring[j] || [];
    if (!Number.isFinite(xi) || !Number.isFinite(yi) || !Number.isFinite(xj) || !Number.isFinite(yj)) continue;
    if ((yi > lat) !== (yj > lat) && lng < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}
function ringCentroid(ring) {
  const pts = ring.filter((p) => Array.isArray(p) && Number.isFinite(p[0]) && Number.isFinite(p[1]));
  if (!pts.length) return null;
  const sum = pts.reduce((acc, p) => [acc[0] + p[0], acc[1] + p[1]], [0, 0]);
  return [sum[0] / pts.length, sum[1] / pts.length];
}
function projectFootprintRing(ring, frame) {
  const points = [];
  for (const coord of ring) {
    if (!Array.isArray(coord) || !Number.isFinite(coord[0]) || !Number.isFinite(coord[1])) continue;
    const merc = latLngToMercator(coord[1], coord[0]);
    const norm = mercatorToNorm(merc.x, merc.y, frame.extent);
    if (!norm || norm.x < -0.25 || norm.x > 1.25 || norm.y < -0.25 || norm.y > 1.25) return null;
    points.push({ x: Math.round(norm.x * 10000) / 10000, y: Math.round(norm.y * 10000) / 10000 });
  }
  if (points.length < 4) return null;
  let areaM2 = 0;
  for (let i = 0; i < points.length - 1; i += 1) {
    const a = normToLocalMeters(points[i], frame);
    const b = normToLocalMeters(points[i + 1], frame);
    areaM2 += a.eastM * b.northM - b.eastM * a.northM;
  }
  return { points, perimeterFt: measureRunFeet(points, frame), areaSqFt: Math.round(Math.abs(areaM2 / 2) * SQ_FEET_PER_SQ_METER) };
}
function pickTargetRing(features, lat, lng) {
  const rings = (Array.isArray(features) ? features : []).map((f) => f?.geometry?.rings?.[0]).filter((r) => Array.isArray(r) && r.length >= 4);
  const containing = rings.find((r) => ringContainsPoint(r, lng, lat));
  if (containing) return containing;
  const targetM = latLngToMercator(lat, lng);
  const cosLat = Math.cos((lat * Math.PI) / 180);
  let best = null; let bestDist = 20;
  for (const r of rings) {
    const c = ringCentroid(r);
    if (!c) continue;
    const cm = latLngToMercator(c[1], c[0]);
    const distM = Math.hypot((cm.x - targetM.x) * cosLat, (cm.y - targetM.y) * cosLat);
    if (distM < bestDist) { bestDist = distM; best = r; }
  }
  return best;
}
async function fetchStarterFootprint(lat, lng, county, frame) {
  if (!frame?.extent) return null;
  const useSarasota = countyKey(county) === 'sarasota';
  const url = new URL(useSarasota ? FOOTPRINT_ENDPOINTS.sarasota : FOOTPRINT_ENDPOINTS.fema);
  url.searchParams.set('geometry', `${(lng - 0.00036).toFixed(6)},${(lat - 0.00032).toFixed(6)},${(lng + 0.00036).toFixed(6)},${(lat + 0.00032).toFixed(6)}`);
  url.searchParams.set('geometryType', 'esriGeometryEnvelope');
  url.searchParams.set('inSR', '4326');
  url.searchParams.set('spatialRel', 'esriSpatialRelIntersects');
  url.searchParams.set('outFields', useSarasota ? 'objectid' : 'BUILD_ID');
  url.searchParams.set('returnGeometry', 'true');
  url.searchParams.set('outSR', '4326');
  url.searchParams.set('f', 'json');
  try {
    const res = await fetch(url.toString(), { signal: AbortSignal.timeout(FOOTPRINT_TIMEOUT_MS) });
    if (!res.ok) { await res.body?.cancel?.(); return null; }
    const ring = pickTargetRing((await res.json())?.features, lat, lng);
    const projected = ring ? projectFootprintRing(ring, frame) : null;
    if (!projected) return null;
    return {
      source: useSarasota ? 'sarasota_building_footprint' : 'fema_usa_structures',
      kind: 'starter_wall_outline', autoBillable: false,
      warning: 'Starter wall outline — drag corners out to true roof eave before pricing.',
      ...projected,
    };
  } catch (err) {
    logger.debug(`[roof-imagery] starter footprint unavailable: ${err.message}`);
    return null;
  }
}

module.exports = { fetchStarterFootprint, projectFootprintRing, pickTargetRing };
