'use strict';

// Georeferenced 4-county public-domain aerial imagery, blank-crop validation, exact local-meter
// scale math, and 3D slope helpers ($0 public ArcGIS endpoints only; no Google tiles).
const sharp = require('sharp');
const logger = require('./logger');

const DEFAULT_CROP_METERS = 60;
const MIN_CROP_METERS = 25;
const MAX_CROP_METERS = 120;
const FETCH_TIMEOUT_MS = 12000;
const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
const EARTH_RADIUS_M = 6378137;
const METERS_PER_FOOT = 0.3048;

const COUNTY_IMAGERY = Object.freeze({
  manatee: Object.freeze({ source: 'manatee_2026_rgb', year: 2026, flown: 'Dec 2025 to Feb 2026', resolutionM: 0.0762, label: 'Manatee County 2026 (3-inch)', exportUrl: 'https://www.mymanatee.org/gisimg/rest/services/2026/AERIAL_2026_RGB/ImageServer/exportImage' }),
  sarasota: Object.freeze({ source: 'sarasota_county_2026_3in', year: 2026, flown: 'Dec 2025 to Jan 2026', resolutionM: 0.0762, label: 'Sarasota County 2026 (3-inch)', exportUrl: 'https://ags3.scgov.net/agsimg/rest/services/Imagery2020s/SC2026/ImageServer/exportImage' }),
  charlotte: Object.freeze({ source: 'charlotte_2026', year: 2026, resolutionM: 0.13, label: 'Charlotte County 2026 (5-inch)', exportUrl: 'https://agis.charlottecountyfl.gov/arcgis/rest/services/Aerials/Aerials2026/MapServer/export' }),
  hillsborough: Object.freeze({ source: 'hillsborough_2023_3in', year: 2023, resolutionM: 0.0762, label: 'Hillsborough County 2023 (3-inch)', exportUrl: 'https://maps.hillsboroughcounty.org/arcgis/rest/services/Aerials/HC_Aerials_2023_WGS/ImageServer/exportImage' }),
});
const USGS_NAIP_FALLBACK = Object.freeze({ source: 'usgs_naip_fl', year: 2024, resolutionM: 0.30, label: 'USGS National Map Aerial (1-ft public domain)', exportUrl: 'https://imagery.nationalmap.gov/arcgis/rest/services/USGSNAIPImagery/ImageServer/exportImage', fallback: true });
const LEGACY_IMAGERY = Object.freeze({
  manatee_2025_rgb: Object.freeze({ source: 'manatee_2025_rgb', year: 2025, resolutionM: 0.076, label: 'Manatee County 2025 (3-inch)', exportUrl: 'https://www.mymanatee.org/gisimg/rest/services/2025/AERIAL_2025_RGB/ImageServer/exportImage' }),
  sarasota_2025_3in: Object.freeze({ source: 'sarasota_2025_3in', year: 2025, resolutionM: 0.0762, label: 'City of Sarasota 2025 (3-inch)', exportUrl: 'https://srqgis.sarasotafl.gov/server/rest/services/Aerials_COS_2025/ImageServer/exportImage' }),
});
const ALL_SOURCES_BY_ID = Object.freeze({
  ...Object.fromEntries(Object.values(COUNTY_IMAGERY).map((s) => [s.source, s])),
  [USGS_NAIP_FALLBACK.source]: USGS_NAIP_FALLBACK,
  ...LEGACY_IMAGERY,
});

const countyKey = (county) => {
  const key = String(county || '').toLowerCase().replace(/\s+county\s*$/, '').trim();
  return Object.hasOwn(COUNTY_IMAGERY, key) ? key : null;
};
const findSourceById = (id) => (Object.hasOwn(ALL_SOURCES_BY_ID, id) ? ALL_SOURCES_BY_ID[id] : null);
const roundCentre = (n) => Number(Number(n).toFixed(5));
const clampCropMeters = (m) => (Number.isFinite(Number(m)) ? Math.min(MAX_CROP_METERS, Math.max(MIN_CROP_METERS, Math.round(Number(m)))) : DEFAULT_CROP_METERS);

function resolveImageryCandidates(lat, lng, county) {
  const key = countyKey(county);
  return key ? [COUNTY_IMAGERY[key], USGS_NAIP_FALLBACK] : [];
}
const resolvePrimarySource = (lat, lng, county) => resolveImageryCandidates(lat, lng, county)[0] || null;

function latLngToMercator(lat, lng) {
  return {
    x: (lng * Math.PI * EARTH_RADIUS_M) / 180,
    y: Math.log(Math.tan(Math.PI / 4 + (lat * Math.PI) / 360)) * EARTH_RADIUS_M,
  };
}
function cropBounds(lat, lng, cropMeters = DEFAULT_CROP_METERS) {
  const { x, y } = latLngToMercator(lat, lng);
  const half = (cropMeters / 2) / Math.cos((lat * Math.PI) / 180);
  return [x - half, y - half, x + half, y + half];
}
const exportPixelSize = (src, cropMeters = DEFAULT_CROP_METERS) => Math.min(1024, Math.max(256, Math.ceil(cropMeters / src.resolutionM)));

function exportRequestUrlForExtent(src, extent, widthPx, heightPx, format = 'image') {
  const params = new URLSearchParams({
    bbox: [extent.xmin, extent.ymin, extent.xmax, extent.ymax].map((n) => Number(n).toFixed(2)).join(','),
    bboxSR: '3857', imageSR: '3857', size: `${widthPx},${heightPx}`, format: 'jpg',
    f: format === 'json' ? 'json' : 'image',
  });
  return `${src.exportUrl}?${params}`;
}
function exportRequestUrl(src, rawLat, rawLng, { format = 'image', cropMeters = DEFAULT_CROP_METERS } = {}) {
  const lat = roundCentre(rawLat);
  const lng = roundCentre(rawLng);
  const px = exportPixelSize(src, cropMeters);
  const [xmin, ymin, xmax, ymax] = cropBounds(lat, lng, cropMeters);
  return exportRequestUrlForExtent(src, { xmin, ymin, xmax, ymax }, px, px, format);
}

// The county's newest photos of a home for a quote: the whole lot, then the house. Addresses only, nothing is fetched.
function countyPhotos(lat, lng, county) {
  const source = COUNTY_IMAGERY[countyKey(county)];
  if (!source || !Number.isFinite(lat) || !Number.isFinite(lng)) return [];
  return [75, 40].map((cropMeters) => ({ url: exportRequestUrl(source, lat, lng, { cropMeters }), flown: source.flown || String(source.year) }));
}

// Building-local East/North metric frame: ground meters = Mercator span * cos(centerLat); 1 ft = 0.3048 m.
function buildMetricFrame({ xmin, ymin, xmax, ymax }, width, height, centerLat) {
  const cosLat = Math.cos((centerLat * Math.PI) / 180);
  const groundWidthM = Math.abs(xmax - xmin) * cosLat;
  const groundHeightM = Math.abs(ymax - ymin) * cosLat;
  const round3 = (n) => Math.round(n * 1000) / 1000;
  return {
    crs: 'EPSG:3857', extent: { xmin, ymin, xmax, ymax }, widthPx: width, heightPx: height, centerLat, cosLat,
    groundWidthM: round3(groundWidthM), groundHeightM: round3(groundHeightM),
    feetPerNormX: round3(groundWidthM / METERS_PER_FOOT), feetPerNormY: round3(groundHeightM / METERS_PER_FOOT),
  };
}
const normToLocalMeters = (p, frame) => ({ eastM: (p.x - 0.5) * frame.groundWidthM, northM: (0.5 - p.y) * frame.groundHeightM });
function mercatorToNorm(mx, my, extent) {
  const dx = extent.xmax - extent.xmin;
  const dy = extent.ymax - extent.ymin;
  return dx > 0 && dy > 0 ? { x: (mx - extent.xmin) / dx, y: (extent.ymax - my) / dy } : null;
}
function measureRunFeet(points, frame) {
  if (!Array.isArray(points) || points.length < 2 || !frame) return 0;
  let totalM = 0;
  for (let i = 1; i < points.length; i += 1) {
    const a = normToLocalMeters(points[i - 1], frame);
    const b = normToLocalMeters(points[i], frame);
    totalM += Math.hypot(b.eastM - a.eastM, b.northM - a.northM);
  }
  return Math.round((totalM / METERS_PER_FOOT) * 100) / 100;
}

// 3D straight installed length from horizontal feet and pitch (rise/12).
function slopeAdjustedFeet(horizontalFt, pitchOver12 = 0, pathKind = 'level') {
  const h = Number(horizontalFt);
  const p = Number(pitchOver12) || 0;
  if (!Number.isFinite(h) || h <= 0) return 0;
  if (!(p > 0) || pathKind === 'level' || pathKind === 'eave' || pathKind === 'ridge') return Math.round(h * 100) / 100;
  const riseRatioSq = (p / 12) ** 2;
  const factor = pathKind === 'hip' || pathKind === 'valley' ? Math.sqrt(1 + riseRatioSq / 2) : Math.sqrt(1 + riseRatioSq);
  return Math.round(h * factor * 100) / 100;
}

function regionStats(data, width, channels, box) {
  let count = 0;
  const sums = [0, 0, 0];
  const sqSums = [0, 0, 0];
  for (let y = box.top; y < box.bottom; y += 1) {
    for (let x = box.left; x < box.right; x += 1) {
      const off = (y * width + x) * channels;
      for (let c = 0; c < 3; c += 1) { const v = data[off + c]; sums[c] += v; sqSums[c] += v * v; }
      count += 1;
    }
  }
  if (!count) return { maxStdDev: 0 };
  let maxStdDev = 0;
  for (let c = 0; c < 3; c += 1) {
    const mean = sums[c] / count;
    maxStdDev = Math.max(maxStdDev, Math.sqrt(Math.max(0, sqSums[c] / count - mean * mean)));
  }
  return { maxStdDev };
}

async function inspectAerialBuffer(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 32) return { usable: false, reason: 'corrupt_image' };
  try {
    const { data, info } = await sharp(buffer).removeAlpha().toColorspace('srgb').raw().toBuffer({ resolveWithObject: true });
    if (info.width < 32 || info.height < 32 || info.channels < 3) return { usable: false, reason: 'corrupt_image' };
    const full = regionStats(data, info.width, info.channels, { left: 0, top: 0, right: info.width, bottom: info.height });
    if (full.maxStdDev < 2.0) return { usable: false, reason: 'blank_image', width: info.width, height: info.height };
    const center = regionStats(data, info.width, info.channels, {
      left: Math.floor(info.width * 0.25), top: Math.floor(info.height * 0.25),
      right: Math.ceil(info.width * 0.75), bottom: Math.ceil(info.height * 0.75),
    });
    if (center.maxStdDev < 2.5) return { usable: false, reason: 'blank_center', width: info.width, height: info.height };
    return { usable: true, width: info.width, height: info.height, centerStdDev: Math.round(center.maxStdDev * 100) / 100 };
  } catch { return { usable: false, reason: 'corrupt_image' }; }
}

async function readCapped(res) {
  const declared = Number(res.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > MAX_IMAGE_BYTES) { await res.body?.cancel?.(); return null; }
  const chunks = [];
  let total = 0;
  for await (const chunk of res.body) {
    total += chunk.length;
    if (total > MAX_IMAGE_BYTES) { await res.body?.cancel?.(); return null; }
    chunks.push(chunk);
  }
  return total ? Buffer.concat(chunks, total) : null;
}

const validExtent = (e) => e && [e.xmin, e.ymin, e.xmax, e.ymax].every(Number.isFinite) && e.xmax > e.xmin && e.ymax > e.ymin;
function isSafeMetaHref(href, sourceExportUrl) {
  try {
    const target = new URL(href);
    return target.protocol === 'https:' && target.hostname === new URL(sourceExportUrl).hostname;
  } catch { return false; }
}

async function fetchExportMeta(src, lat, lng, cropMeters, fallbackExtent, fallbackUrl) {
  try {
    const res = await fetch(exportRequestUrl(src, lat, lng, { format: 'json', cropMeters }), { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    if (!res.ok || !String(res.headers.get('content-type') || '').includes('json')) {
      await res.body?.cancel?.();
      return { extent: fallbackExtent, imageUrl: fallbackUrl };
    }
    const meta = await res.json();
    if (!meta?.href || !validExtent(meta.extent) || !isSafeMetaHref(meta.href, src.exportUrl)) {
      return { extent: fallbackExtent, imageUrl: fallbackUrl };
    }
    const { xmin, ymin, xmax, ymax } = meta.extent;
    return { extent: { xmin, ymin, xmax, ymax }, imageUrl: meta.href };
  } catch { return { extent: fallbackExtent, imageUrl: fallbackUrl }; }
}

async function fetchCandidateImage(src, rawLat, rawLng, { cropMeters = DEFAULT_CROP_METERS, requestMeta = false } = {}) {
  const lat = roundCentre(rawLat);
  const lng = roundCentre(rawLng);
  const [xmin, ymin, xmax, ymax] = cropBounds(lat, lng, cropMeters);
  const fallbackExtent = { xmin, ymin, xmax, ymax };
  const fallbackUrl = exportRequestUrl(src, lat, lng, { format: 'image', cropMeters });
  const { extent, imageUrl } = requestMeta
    ? await fetchExportMeta(src, lat, lng, cropMeters, fallbackExtent, fallbackUrl)
    : { extent: fallbackExtent, imageUrl: fallbackUrl };
  const res = await fetch(imageUrl, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  if (!res.ok || !String(res.headers.get('content-type') || '').startsWith('image/')) { await res.body?.cancel?.(); return null; }
  const buffer = await readCapped(res);
  if (!buffer) return null;
  const check = await inspectAerialBuffer(buffer);
  if (!check.usable) { logger.warn(`[roof-imagery] rejected ${src.source} crop reason=${check.reason}`); return null; }
  return {
    buffer, data: buffer.toString('base64'), mimeType: 'image/jpeg',
    source: src.source, year: src.year, label: src.label, resolutionM: src.resolutionM, fallbackUsed: Boolean(src.fallback),
    imageUrl: exportRequestUrlForExtent(src, extent, check.width, check.height, 'image'),
    frame: buildMetricFrame(extent, check.width, check.height, lat),
  };
}

async function fetchGeoreferencedAerial(lat, lng, county, { cropMeters = DEFAULT_CROP_METERS, requestMeta = false, allowFallback = true } = {}) {
  const candidates = resolveImageryCandidates(lat, lng, county);
  for (const src of (allowFallback ? candidates : candidates.slice(0, 1))) {
    try {
      const result = await fetchCandidateImage(src, lat, lng, { cropMeters, requestMeta });
      if (result) return result;
    } catch (err) { logger.warn(`[roof-imagery] fetch failed source=${src.source}: ${err.message}`); }
  }
  return null;
}

function buildReferenceLinks(lat, lng) {
  const safeLat = Number(lat).toFixed(6);
  const safeLng = Number(lng).toFixed(6);
  return {
    streetView: `https://www.google.com/maps/@?api=1&map_action=pano&viewpoint=${safeLat},${safeLng}`,
    appleLookAround: `https://maps.apple.com/?ll=${safeLat},${safeLng}&t=h`,
  };
}

module.exports = {
  DEFAULT_CROP_METERS, COUNTY_IMAGERY, USGS_NAIP_FALLBACK, LEGACY_IMAGERY,
  countyKey, findSourceById, roundCentre, clampCropMeters, countyPhotos,
  resolveImageryCandidates, resolvePrimarySource, latLngToMercator, cropBounds,
  exportRequestUrl, exportRequestUrlForExtent, buildMetricFrame, normToLocalMeters, mercatorToNorm,
  measureRunFeet, slopeAdjustedFeet, inspectAerialBuffer, isSafeMetaHref, fetchGeoreferencedAerial, buildReferenceLinks,
};
