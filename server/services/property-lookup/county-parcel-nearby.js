'use strict';

/**
 * Spatial bounding-box lookup of nearby parcels from the free county ArcGIS
 * parcel layers (Manatee / Sarasota / Charlotte). Never requests owner names
 * (`includeOwners` is hardcoded false). Honors COUNTY_PARCEL_GIS_DISABLED.
 */

const logger = require('../logger');
const {
  normalizeCountyName,
  countyParcelGisDisabled,
  _private: {
    COUNTY_LAYERS,
    DEFAULT_TIMEOUT_MS,
    METERS_PER_DEGREE_LAT,
    layerOutFields,
    arcgisErrorMessage,
    ciAttr,
    polygonAreaSqft,
    coarseCoord,
  },
} = require('./county-parcel-gis');

function ringCentroid(rings) {
  const ring = Array.isArray(rings) && Array.isArray(rings[0]) ? rings[0] : null;
  if (!ring || !ring.length) return null;
  let sumLng = 0;
  let sumLat = 0;
  let count = 0;
  for (const pt of ring) {
    if (!Array.isArray(pt) || !Number.isFinite(pt[0]) || !Number.isFinite(pt[1])) continue;
    sumLng += pt[0];
    sumLat += pt[1];
    count += 1;
  }
  return count ? { lng: sumLng / count, lat: sumLat / count } : null;
}

function approxDistanceFeet(lat1, lng1, lat2, lng2) {
  const meanLat = ((lat1 + lat2) / 2) * (Math.PI / 180);
  const dyMeters = (lat2 - lat1) * METERS_PER_DEGREE_LAT;
  const dxMeters = (lng2 - lng1) * METERS_PER_DEGREE_LAT * Math.cos(meanLat);
  return Math.round(Math.hypot(dxMeters, dyMeters) * 3.28084);
}

function buildNearbyEnvelopeParams(layer, lat, lng, radiusMeters) {
  const radius = Math.max(30, Math.min(Number(radiusMeters) || 250, 800));
  const dLat = radius / METERS_PER_DEGREE_LAT;
  const dLng = radius / (METERS_PER_DEGREE_LAT * Math.max(0.2, Math.cos((lat * Math.PI) / 180)));
  return new URLSearchParams({
    f: 'json',
    geometry: JSON.stringify({
      xmin: lng - dLng, ymin: lat - dLat, xmax: lng + dLng, ymax: lat + dLat,
      spatialReference: { wkid: 4326 },
    }),
    geometryType: 'esriGeometryEnvelope',
    inSR: '4326',
    spatialRel: 'esriSpatialRelIntersects',
    outFields: layerOutFields(layer, false).join(','),
    returnGeometry: 'true',
    outSR: '4326',
  });
}

function parseNearbyFeatures(features, layer, countyKey, lat, lng) {
  const seenPins = new Set();
  const parcels = [];
  for (const feature of features) {
    const parsed = layer.parse(ciAttr(feature?.attributes || {}));
    if (!parsed.parcelId || seenPins.has(parsed.parcelId)) continue;
    seenPins.add(parsed.parcelId);
    const rings = Array.isArray(feature?.geometry?.rings) ? feature.geometry.rings : null;
    const center = ringCentroid(rings);
    parcels.push({
      ...parsed,
      county: countyKey,
      lotSqft: parsed.lotSqft || polygonAreaSqft(rings),
      centroid: center,
      distanceFeet: center ? approxDistanceFeet(lat, lng, center.lat, center.lng) : null,
    });
  }
  parcels.sort((a, b) => (a.distanceFeet ?? 1e9) - (b.distanceFeet ?? 1e9));
  return parcels;
}

async function fetchNearbyLayerJson(layer, params, countyKey, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetch(`${layer.url}?${params.toString()}`, { signal: controller.signal });
    if (!resp.ok) throw new Error(`${countyKey} nearby GIS ${resp.status}`);
    const data = await resp.json();
    const gisErr = arcgisErrorMessage(data);
    if (gisErr) throw new Error(`${countyKey} nearby GIS error: ${gisErr}`);
    return data;
  } finally {
    clearTimeout(timer);
  }
}

async function lookupNearbyCountyParcels(opts = {}) {
  if (countyParcelGisDisabled()) return { parcels: [], disabled: true };
  const key = normalizeCountyName(opts.county);
  const layer = key ? COUNTY_LAYERS[key] : null;
  const { lat, lng } = opts;
  if (!layer || !Number.isFinite(lat) || !Number.isFinite(lng)) return { parcels: [], disabled: false };
  const params = buildNearbyEnvelopeParams(layer, lat, lng, opts.radiusMeters ?? 250);
  try {
    const data = await fetchNearbyLayerJson(layer, params, key, opts.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    const parcels = parseNearbyFeatures(Array.isArray(data.features) ? data.features : [], layer, key, lat, lng);
    return { parcels, truncated: Boolean(data.exceededTransferLimit), disabled: false };
  } catch (err) {
    const msg = err ? (err.message || String(err)) : 'nearby_lookup_failed';
    logger.warn('[county-parcel-gis] nearby lookup failed', {
      county: key, latApprox: coarseCoord(lat), lngApprox: coarseCoord(lng), error: msg,
    });
    return { parcels: [], error: msg, disabled: false };
  }
}

module.exports = { lookupNearbyCountyParcels };
