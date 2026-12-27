const crypto = require('crypto');

function num(value) {
  if (value === null || value === undefined || value === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function firstPresent(...values) {
  return values.find((value) => value !== null && value !== undefined && value !== '');
}

function normalizeEventType(raw) {
  const value = String(raw || 'unknown').trim();
  const compact = value.toLowerCase().replace(/[^a-z0-9]/g, '');
  const map = {
    tripstart: 'trip-start',
    tripdata: 'trip-data',
    tripend: 'trip-end',
    tripmetrics: 'trip-metrics',
    tripcompleted: 'trip-metrics',
    trip: 'trip-metrics',
    connect: 'connect',
    deviceconnect: 'connect',
    disconnect: 'disconnect',
    devicedisconnect: 'disconnect',
    usergeozone: 'userGeozone',
    geozone: 'userGeozone',
    applicationgeozone: 'applicationGeozone',
    mil: 'mil',
  };
  return map[compact] || value;
}

function eventTypeFromPayload(payload = {}) {
  return normalizeEventType(
    payload.eventType ||
    payload.event_type ||
    payload.event ||
    payload.type ||
    'unknown'
  );
}

function extractImei(payload = {}) {
  const data = payload.data && !Array.isArray(payload.data) ? payload.data : null;
  return String(firstPresent(
    payload.imei,
    payload.vehicleId,
    payload.vehicle_id,
    payload.deviceId,
    payload.device_id,
    payload.vehicle?.imei,
    data?.imei,
    data?.vehicleId,
    data?.vehicle_id,
    data?.deviceId,
    data?.device_id
  ) || '');
}

function pointFromSource(source) {
  if (!source) return null;
  const gps = source.gps || source.location || source.position || null;
  const lat = num(firstPresent(source.lat, source.latitude, gps?.lat, gps?.latitude));
  const lng = num(firstPresent(source.lon, source.lng, source.longitude, gps?.lon, gps?.lng, gps?.longitude));
  if (lat == null || lng == null) return null;
  return {
    lat,
    lng,
    heading: num(firstPresent(source.heading, source.bearing, gps?.heading, gps?.bearing)),
    speed_mph: num(firstPresent(source.speed, source.speed_mph, source.speedMph, gps?.speed)),
    ignition: typeof source.ignition === 'boolean' ? source.ignition : null,
    reported_at: firstPresent(source.timestamp, source.ts, gps?.timestamp, gps?.ts),
  };
}

const DERIVED_SPEED_MIN_GAP_MS = 1000;
const DERIVED_SPEED_MAX_GAP_MS = 60 * 1000;
const METERS_PER_SECOND_TO_MPH = 2.2369362920544;

function validLat(value) {
  const parsed = num(value);
  return parsed != null && parsed >= -90 && parsed <= 90 ? parsed : null;
}

function validLng(value) {
  const parsed = num(value);
  return parsed != null && parsed >= -180 && parsed <= 180 ? parsed : null;
}

function haversineMeters(lat1, lng1, lat2, lng2) {
  const R = 6371000;
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLng = (lng2 - lng1) * Math.PI / 180;
  const a = Math.sin(dLat / 2) ** 2
    + Math.cos(lat1 * Math.PI / 180)
    * Math.cos(lat2 * Math.PI / 180)
    * Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function sampleListFromPayload(payload = {}) {
  if (Array.isArray(payload.data)) return payload.data;
  if (Array.isArray(payload.samples)) return payload.samples;
  return null;
}

function parseGpsSample(raw) {
  const candidate = pointFromSource(raw);
  if (!candidate) return null;
  const lat = validLat(candidate.lat);
  const lng = validLng(candidate.lng);
  const ms = Date.parse(String(candidate.reported_at ?? ''));
  if (lat == null || lng == null || !Number.isFinite(ms)) return null;
  return { lat, lng, ms, speedMph: candidate.speed_mph };
}

function findPriorGpsSample(arr, latestMs) {
  let prev = null;
  for (let i = 0; i < arr.length; i++) {
    const sample = parseGpsSample(arr[i]);
    if (!sample) continue;
    const gapMs = latestMs - sample.ms;
    if (gapMs < DERIVED_SPEED_MIN_GAP_MS || gapMs > DERIVED_SPEED_MAX_GAP_MS) continue;
    if (!prev || sample.ms > prev.ms) prev = sample;
  }
  return prev;
}

// Bouncie's buffered trip-data batches omit the `speed` field on 0 mph / creeping
// points. When the latest point has valid coordinates and a timestamp but no
// reported speed, derive ground speed from the newest strictly-earlier valid-GPS
// sample in the same batch (1s–60s prior). Never guesses 0 mph on a 1-point
// packet: without a valid prior sample, speed_mph stays null.
function deriveSpeedMphFromBatch(payload, latestPoint) {
  if (!latestPoint || latestPoint.speed_mph != null) return latestPoint?.speed_mph ?? null;
  const arr = sampleListFromPayload(payload);
  if (!arr || arr.length < 2) return null;
  const latestLat = validLat(latestPoint.lat);
  const latestLng = validLng(latestPoint.lng);
  const latestMs = Date.parse(String(latestPoint.reported_at ?? ''));
  if (latestLat == null || latestLng == null || !Number.isFinite(latestMs)) return null;

  const prevPoint = findPriorGpsSample(arr, latestMs);
  if (!prevPoint) return null;

  const gapMs = latestMs - prevPoint.ms;
  const meters = haversineMeters(prevPoint.lat, prevPoint.lng, latestLat, latestLng);
  // Refuse a physically impossible instantaneous freeze (e.g. GPS chip stuck
  // while driving >25 mph and OBD speed dropped out).
  if (prevPoint.speedMph != null && prevPoint.speedMph > 25 && gapMs <= 10000 && meters < 1) {
    return null;
  }
  const mph = (meters / (gapMs / 1000)) * METERS_PER_SECOND_TO_MPH;
  return Number.isFinite(mph) ? Math.round(mph * 10) / 10 : null;
}

function pickLatestSample(payload = {}) {
  const arr = sampleListFromPayload(payload);
  if (!arr || arr.length === 0) return null;
  let best = arr[0];
  let bestMs = Date.parse(firstPresent(best.timestamp, best.ts, best.gps?.timestamp, 0)) || 0;
  for (let i = 1; i < arr.length; i++) {
    const sample = arr[i];
    const ms = Date.parse(firstPresent(sample.timestamp, sample.ts, sample.gps?.timestamp, 0)) || 0;
    if (ms > bestMs) {
      best = sample;
      bestMs = ms;
    }
  }
  return best;
}

// A block's own time, in every shape pointFromSource reads (timestamp / ts, also nested gps,
// location or position).
function timeFromSource(source) {
  if (!source || typeof source !== 'object') return null;
  const gps = source.gps || source.location || source.position || null;
  return firstPresent(source.timestamp, source.ts, gps?.timestamp, gps?.ts) ?? null;
}

// The time the trip-end block itself states.
function explicitTripEndTime(payload = {}) {
  return timeFromSource(payload.end);
}

// The time a trip-start happened: its start block's own time, else the event's own time.
function tripStartTime(payload = {}) {
  return firstPresent(timeFromSource(payload.start), payload.timestamp, payload.ts) ?? null;
}

// The time a trip-end happened: its own block's time, else the event's own time. Never the
// time of an envelope GPS sample (gps / location / position), which can be older than the stop.
function tripEndTime(payload = {}) {
  const readable = [explicitTripEndTime(payload), payload.timestamp, payload.ts]
    .find((value) => value != null && Number.isFinite(Date.parse(String(value))));
  return readable ?? null;
}

function pointFromPayload(payload = {}, canonicalEventType = eventTypeFromPayload(payload)) {
  if (canonicalEventType === 'trip-data') {
    const point = pointFromSource(pickLatestSample(payload));
    if (!point) return null;
    if (point.speed_mph == null) {
      const derived = deriveSpeedMphFromBatch(payload, point);
      if (derived != null) point.speed_mph = derived;
    }
    return point;
  }
  // A trip-end is where the truck stopped, and the arrival detector stamps this point with the
  // end time. So only the trip-end's own end block gives its position: never the departure
  // (start / connect) point, and never another sample (top level, location, position,
  // disconnect) whose age is unknown. With no end position the receiver falls back to the
  // truck's last location under its 10-minute freshness check (engineOffPoint). An end position
  // with no readable time (neither its own nor the event's) is no point: it is never written.
  if (canonicalEventType === 'trip-end') {
    const point = pointFromSource(payload.end);
    if (!point) return null;
    if (!Number.isFinite(Date.parse(point.reported_at ?? ''))) point.reported_at = tripEndTime(payload);
    return Number.isFinite(Date.parse(point.reported_at ?? '')) ? point : null;
  }
  return (
    pointFromSource(payload) ||
    pointFromSource(payload.location) ||
    pointFromSource(payload.position) ||
    pointFromSource(payload.connect) ||
    pointFromSource(payload.disconnect) ||
    pointFromSource(payload.start) ||
    pointFromSource(payload.end)
  );
}

function milesFromSource(source = {}) {
  const miles = num(firstPresent(
    source.tripDistance,
    source.distanceMiles,
    source.distance_miles,
    source.miles
  ));
  if (miles != null) return miles;

  const meters = num(firstPresent(source.distanceMeters, source.distance_meters));
  if (meters != null) return meters / 1609.344;

  // Legacy webhook payloads used `distance` as meters.
  const legacyMeters = num(source.distance);
  return legacyMeters != null ? legacyMeters / 1609.344 : null;
}

function secondsFromSource(source = {}) {
  const seconds = num(firstPresent(
    source.tripTime,
    source.durationSeconds,
    source.duration_seconds,
    source.duration
  ));
  if (seconds != null) return seconds;

  const minutes = num(firstPresent(
    source.durationMinutes,
    source.duration_minutes,
    source.minutes
  ));
  return minutes != null ? minutes * 60 : null;
}

function normalizeTripMetricsPayload(payload = {}, imei = extractImei(payload)) {
  const source = payload.metrics || (payload.data && !Array.isArray(payload.data) ? payload.data : payload);
  const distanceMiles = milesFromSource(source);
  const durationSeconds = secondsFromSource(source);
  if (distanceMiles == null && durationSeconds == null) return null;

  const transactionId = firstPresent(
    payload.transactionId,
    payload.transaction_id,
    payload.tripId,
    payload.trip_id,
    payload.id,
    source.transactionId,
    source.transaction_id,
    source.tripId,
    source.trip_id,
    source.id
  );
  if (!transactionId) return null;

  const distanceMeters = distanceMiles != null ? distanceMiles * 1609.344 : 0;
  return {
    eventType: 'tripCompleted',
    imei,
    data: {
      ...source,
      imei,
      vehicleId: firstPresent(source.vehicleId, source.vehicle_id, payload.vehicleId, payload.vehicle_id, imei),
      transactionId,
      startTime: firstPresent(source.startTime, source.start_time, payload.startTime, payload.start_time, source.startedAt, source.started_at),
      endTime: firstPresent(source.endTime, source.end_time, payload.endTime, payload.end_time, source.endedAt, source.ended_at, source.timestamp, payload.end?.timestamp),
      distance: distanceMeters,
      distanceMiles: distanceMiles ?? 0,
      duration: durationSeconds ?? 0,
      durationSeconds: durationSeconds ?? 0,
      startLocation: firstPresent(source.startLocation, source.start_location, payload.startLocation, payload.start_location),
      endLocation: firstPresent(source.endLocation, source.end_location, payload.endLocation, payload.end_location),
      maxSpeed: firstPresent(source.maxSpeed, source.max_speed_mph),
      averageSpeed: firstPresent(source.averageDriveSpeed, source.averageSpeed, source.avgSpeed),
      hardBrakes: firstPresent(source.hardBrakingCounts, source.hardBrakingCount, source.hardBrakes),
      hardAccelerations: firstPresent(source.hardAccelerationCounts, source.hardAccelerationCount, source.hardAccelerations, source.hardAccels),
      idleTime: firstPresent(source.totalIdlingTime, source.totalIdleDuration, source.idleTime),
    },
  };
}

function normalizeTripCompletedPayload(payload = {}) {
  if (normalizeEventType(payload.eventType || payload.event_type || payload.type) === 'trip-metrics') {
    return normalizeTripMetricsPayload(payload);
  }
  return payload;
}

function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (!value || typeof value !== 'object') return JSON.stringify(value);
  return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(',')}}`;
}

// The trip a Bouncie event belongs to: the one field the dedupe key already reads
// (transactionId, with its snake_case and tripId spellings). null when absent.
function tripIdentity(payload = {}) {
  const id = firstPresent(payload.transactionId, payload.transaction_id, payload.tripId, payload.trip_id);
  return id === undefined ? null : String(id);
}

function webhookDedupeKey(payload = {}, canonicalEventType = eventTypeFromPayload(payload), namespace = 'default') {
  return crypto
    .createHash('sha256')
    .update(stableJson({
      namespace,
      eventType: canonicalEventType,
      imei: extractImei(payload),
      transactionId: firstPresent(payload.transactionId, payload.transaction_id, payload.tripId, payload.trip_id),
      payload,
    }))
    .digest('hex');
}

module.exports = {
  explicitTripEndTime,
  tripEndTime,
  tripStartTime,
  eventTypeFromPayload,
  extractImei,
  firstPresent,
  haversineMeters,
  normalizeEventType,
  normalizeTripCompletedPayload,
  normalizeTripMetricsPayload,
  num,
  pickLatestSample,
  pointFromPayload,
  pointFromSource,
  stableJson,
  tripIdentity,
  validLat,
  validLng,
  webhookDedupeKey,
};
