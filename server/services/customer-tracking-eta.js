const logger = require('./logger');

const STALE_TECH_STATUS_MS = 5 * 60 * 1000;
const FUTURE_TIMESTAMP_TOLERANCE_MS = 2 * 60 * 1000;
const CUSTOMER_TRACKING_ETA_TIMEOUT_MS = 750;

function finiteNumber(value) {
  if (value === null || value === undefined || value === '') return null;
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}

function isFreshTimestamp(value, nowMs = Date.now(), staleMs = STALE_TECH_STATUS_MS) {
  if (!value) return false;
  const updatedMs = new Date(value).getTime();
  return Number.isFinite(updatedMs)
    && updatedMs - nowMs <= FUTURE_TIMESTAMP_TOLERANCE_MS
    && nowMs - updatedMs <= staleMs;
}

// The one straight-line estimate for a truck already on its way: 1.4x road factor, 30 mph, never under a minute. The tracking page, the
// Board and texts use it when Google is slow, off or not worth a paid call, so they all say the same minutes. The drive between two
// planned stops is another number: driveMin (auto-dispatch/geo.js), which adds the time to park and set off.
// Null when a place is missing or is not a number.
function straightLineEta(...places) {
  const [fromLat, fromLng, toLat, toLng] = places.map(finiteNumber);
  if ([fromLat, fromLng, toLat, toLng].includes(null)) return null;
  const R = 3959;
  const dLat = (toLat - fromLat) * Math.PI / 180;
  const dLng = (toLng - fromLng) * Math.PI / 180;
  const a = Math.sin(dLat / 2) ** 2
    + Math.cos(fromLat * Math.PI / 180) * Math.cos(toLat * Math.PI / 180) * Math.sin(dLng / 2) ** 2;
  const dist = R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  const roadDist = dist * 1.4;
  const etaMin = Math.round((roadDist / 30) * 60);
  return {
    minutes: Math.max(1, etaMin),
    distanceMiles: Math.round(roadDist * 10) / 10,
    source: 'haversine',
  };
}

async function calculateBoundedTrackingEta({
  techLat,
  techLng,
  customerLat,
  customerLng,
  techUpdatedAt,
  bouncieService,
  timeoutMs = CUSTOMER_TRACKING_ETA_TIMEOUT_MS,
  logPrefix = 'customer-tracking-eta',
  // false: no provider call (Distance Matrix is a paid API); the straight-line estimate only.
  allowProvider = true,
} = {}) {
  const fromLat = finiteNumber(techLat);
  const fromLng = finiteNumber(techLng);
  const toLat = finiteNumber(customerLat);
  const toLng = finiteNumber(customerLng);
  if (fromLat == null || fromLng == null || toLat == null || toLng == null) return null;
  if (!isFreshTimestamp(techUpdatedAt)) return null;
  if (allowProvider === false) return { ...straightLineEta(fromLat, fromLng, toLat, toLng), techUpdatedAt };

  try {
    const svc = bouncieService || require('./bouncie');
    const etaPromise = Promise.resolve(
      svc.calculateETAFromCoords(fromLat, fromLng, toLat, toLng)
    ).catch((err) => {
      logger.warn(`[${logPrefix}] ETA calculation failed: ${err.message}`);
      return null;
    });
    let timeoutId;
    const timeoutPromise = new Promise((resolve) => {
      timeoutId = setTimeout(() => resolve(null), timeoutMs);
    });
    const eta = await Promise.race([etaPromise, timeoutPromise]).finally(() => {
      clearTimeout(timeoutId);
    });
    // The provider can time out (slow Distance Matrix), throw, or omit the
    // duration. In all of those cases we still have a fresh tech position
    // and a valid destination, so fall back to a synchronous haversine
    // estimate rather than dropping the ETA — otherwise the customer track
    // page renders the live map with no minutes ("—" instead of a number).
    if (!eta || eta.etaMinutes == null) {
      return { ...straightLineEta(fromLat, fromLng, toLat, toLng), techUpdatedAt };
    }
    return {
      minutes: eta.etaMinutes,
      distanceMiles: eta.distanceMiles ?? null,
      source: eta.source || null,
      techUpdatedAt,
    };
  } catch (err) {
    logger.warn(`[${logPrefix}] ETA lookup failed: ${err.message}`);
    return { ...straightLineEta(fromLat, fromLng, toLat, toLng), techUpdatedAt };
  }
}

// The cached-fix floor for a technician row (Codex round-34/35 P2): the instant
// the technician's tracker mapping (bouncie_imei) last CHANGED —
// technicians.bouncie_imei_changed_at, written only by the writer that changes the
// IMEI (never technicians.updated_at, which every ordinary edit restamps). ONE
// rule for every caller — the SMS ETA path and the public tracker — so the text
// and the tracking page always read the same vehicle. NULL means no known remap:
// no cutoff, the tech_status cache is trusted. A value that IS present but
// unreadable cannot prove the device, so it fails closed to "now" (bypass the
// cache; read the configured device directly).
function techMappingCutoff(changedAt) {
  if (changedAt == null || changedAt === '') return null;
  return Number.isFinite(new Date(changedAt).getTime()) ? changedAt : new Date();
}

module.exports = {
  techMappingCutoff,
  STALE_TECH_STATUS_MS,
  FUTURE_TIMESTAMP_TOLERANCE_MS,
  CUSTOMER_TRACKING_ETA_TIMEOUT_MS,
  finiteNumber,
  isFreshTimestamp,
  calculateBoundedTrackingEta,
  straightLineEta,
};
