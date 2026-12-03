'use strict';

/**
 * First-party geographic water-crossing overhead for staff-picker straight-line
 * estimates (Days 7+ when Google road times are not queried).
 *
 * Pure geometry over SWFL waterways (Sarasota Bay / Palma Sola Bay barrier
 * islands and Manatee River crossings) — zero external APIs, zero Google data
 * (honors drive-clock.js / Google Maps terms). Same-zone legs (e.g. two stops
 * on Anna Maria Island) add 0 minutes so island clustering keeps its advantage.
 */

const SAME_PLACE_MILES = 0.05;

// Shoreline polyline separating Anna Maria Island / Longboat Key from mainland
// across Palma Sola Bay and Sarasota Bay: west of this line = barrier island.
const AMI_LBK_BOUNDARY = [
  [27.545, -82.700],
  [27.495, -82.690],
  [27.465, -82.685],
  [27.390, -82.645],
  [27.325, -82.605],
];

// Intracoastal boundary separating Lido / Siesta / Casey Key from mainland.
const SIESTA_LIDO_BOUNDARY = [
  [27.325, -82.570],
  [27.270, -82.540],
  [27.210, -82.515],
  [27.140, -82.480],
];

function interpolateLng(points, lat) {
  for (let i = 0; i < points.length - 1; i++) {
    const [latA, lngA] = points[i];
    const [latB, lngB] = points[i + 1];
    if (lat <= latA && lat >= latB) {
      const t = latA === latB ? 0 : (latA - lat) / (latA - latB);
      return lngA + t * (lngB - lngA);
    }
  }
  return null;
}

function finiteCoord(point) {
  if (!point) return null;
  const lat = Number(point.lat ?? point.latitude);
  const lng = Number(point.lng ?? point.longitude);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || (lat === 0 && lng === 0)) return null;
  return { lat, lng };
}

/** Classify a SWFL coordinate into its bridge-separated geographic zone. */
function coastalZone(point) {
  const c = finiteCoord(point);
  if (!c) return null;
  if (c.lat <= 27.545 && c.lat >= 27.325 && c.lng <= -82.58 && c.lng >= -82.80) {
    const shoreLng = interpolateLng(AMI_LBK_BOUNDARY, c.lat);
    if (shoreLng != null && c.lng < shoreLng) return 'ami_lbk';
  }
  if (c.lat < 27.325 && c.lat >= 27.140 && c.lng <= -82.46 && c.lng >= -82.62) {
    const shoreLng = interpolateLng(SIESTA_LIDO_BOUNDARY, c.lat);
    if (shoreLng != null && c.lng < shoreLng) return 'siesta_lido';
  }
  // North of Manatee River (Palmetto, Ellenton, Parrish, Terra Ceia).
  if (c.lat > 27.515 && c.lat <= 27.720 && c.lng >= -82.685 && c.lng <= -82.320) {
    return 'north_manatee';
  }
  return 'mainland';
}

const ISLAND_ZONES = new Set(['ami_lbk', 'siesta_lido']);

/**
 * Extra bridge/causeway minutes to add to a straight-line drive estimate.
 * Returns 0 when both points share a zone or lack valid coordinates.
 */
function waterCrossingExtraMinutes(from, to, straightMiles = null) {
  const a = finiteCoord(from);
  const b = finiteCoord(to);
  if (!a || !b) return 0;
  if (straightMiles != null && straightMiles < SAME_PLACE_MILES) return 0;
  const zoneA = coastalZone(a);
  const zoneB = coastalZone(b);
  if (!zoneA || !zoneB || zoneA === zoneB) return 0;
  const pair = new Set([zoneA, zoneB]);
  if (pair.has('ami_lbk') && pair.has('north_manatee')) return 18;
  if (pair.has('ami_lbk') && pair.has('siesta_lido')) return 10;
  if (ISLAND_ZONES.has(zoneA) || ISLAND_ZONES.has(zoneB)) return 14;
  if (pair.has('north_manatee') && pair.has('mainland')) return 8;
  return 0;
}

/**
 * Zero-cost travel source matching arrival-route's `{ preload, lookup }` shape
 * for off-road staff-picker days (Days 7+). Never marks source as Google.
 */
function createWaterCalibratedEstimateTravel(routeOptimizer) {
  const ro = routeOptimizer || require('../route-optimizer');
  return {
    async preload() {},
    lookup(leg) {
      const from = finiteCoord(leg?.from);
      const to = finiteCoord(leg?.to);
      if (!from || !to) return { minutes: 0, source: 'estimate', reason: 'missing_coords' };
      const miles = ro.haversine(from.lat, from.lng, to.lat, to.lng);
      const base = ro.milesToDriveMinutes(miles);
      const extra = waterCrossingExtraMinutes(from, to, miles);
      return {
        minutes: base + extra,
        source: 'estimate',
        reason: extra > 0 ? 'water_crossing_estimate' : null,
      };
    },
  };
}

/**
 * Attach water-calibrated straight-line travel to staff-picker off-road routes
 * (Days 7+) without altering Google road-checked days.
 */
function applyOffRoadWaterCalibration(routes, onRoads, enabled, routeOptimizer) {
  if (enabled !== true || !Array.isArray(routes) || !routes.length) return;
  const travel = createWaterCalibratedEstimateTravel(routeOptimizer);
  const onRoadSet = new Set(onRoads || []);
  for (const route of routes) {
    if (!onRoadSet.has(route) && route?.context) route.context.travel = travel;
  }
}

function attachOffRoadWaterCalibration(context, enabled, routeOptimizer) {
  if (enabled === true && context && !context.travel) {
    context.travel = createWaterCalibratedEstimateTravel(routeOptimizer);
  }
}

module.exports = {
  coastalZone,
  waterCrossingExtraMinutes,
  createWaterCalibratedEstimateTravel,
  applyOffRoadWaterCalibration,
  attachOffRoadWaterCalibration,
};
