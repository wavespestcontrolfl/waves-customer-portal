const db = require('../models/db');
const logger = require('./logger');
const trackTransitions = require('./track-transitions');
const { ensureCustomerGeocoded } = require('./geocoder');
const { recordAuditEvent } = require('./audit-log');
const { stampedAddressDiverges } = require('./stamped-address');
const { linkedIdsToWatch } = require('./linked-day-arrival');
const { etDateString } = require('../utils/datetime-et');
const { isStaffMaintenanceEnabled } = require('../middleware/staff-maintenance');

const SETTINGS_KEYS = [
  'gps_arrival.enabled',
  'gps_arrival.radius_meters',
  'gps_arrival.immediate_radius_meters',
  'gps_arrival.max_speed_mph',
  'gps_arrival.immediate_max_speed_mph',
];

const DEFAULT_CONFIG = {
  enabled: true,
  radiusMeters: 175,
  immediateRadiusMeters: 55,
  maxSpeedMph: 12,
  immediateMaxSpeedMph: 2, // standing still, not rolling in (owner 2026-12-28)
};

const CONFIG_CACHE_MS = 60 * 1000;
const GEOCODE_TIMEOUT_MS = 1200;
const MAX_SAMPLE_AGE_MS = 10 * 60 * 1000;
const SAMPLE_TIMESTAMP_TOLERANCE_MS = 2 * 60 * 1000;
const EN_ROUTE_TIMESTAMP_TOLERANCE_MS = 2 * 60 * 1000;
const NOT_MARKED_ACTION = 'gps_arrival.not_marked';
const NOT_MARKED_MEMO_MAX = 2000;
let configCache = null;
// visit:reason keys already written (or found written) by this process, so a
// parked truck costs no query per sample. The audit_log lookup behind it is
// the durable half: it survives restarts and a second instance.
const notMarkedRecorded = new Set();

function finiteNumber(value) {
  if (value === null || value === undefined || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function validLatitude(value) {
  const number = finiteNumber(value);
  return number != null && number >= -90 && number <= 90 ? number : null;
}

function validLongitude(value) {
  const number = finiteNumber(value);
  return number != null && number >= -180 && number <= 180 ? number : null;
}

function parseBoolean(value, fallback) {
  if (value === true || value === false) return value;
  if (value === null || value === undefined || value === '') return fallback;
  const normalized = String(value).trim().toLowerCase();
  if (['true', '1', 'yes', 'on', 'enabled'].includes(normalized)) return true;
  if (['false', '0', 'no', 'off', 'disabled'].includes(normalized)) return false;
  return fallback;
}

function positiveNumber(value, fallback) {
  const number = finiteNumber(value);
  return number != null && number > 0 ? number : fallback;
}

function applySetting(config, key, value) {
  switch (key) {
    case 'gps_arrival.enabled':
      config.enabled = parseBoolean(value, config.enabled);
      break;
    case 'gps_arrival.radius_meters':
      config.radiusMeters = positiveNumber(value, config.radiusMeters);
      break;
    case 'gps_arrival.immediate_radius_meters':
      config.immediateRadiusMeters = positiveNumber(value, config.immediateRadiusMeters);
      break;
    case 'gps_arrival.max_speed_mph':
      config.maxSpeedMph = positiveNumber(value, config.maxSpeedMph);
      break;
    case 'gps_arrival.immediate_max_speed_mph':
      config.immediateMaxSpeedMph = positiveNumber(value, config.immediateMaxSpeedMph);
      break;
    default:
      break;
  }
}

function applyEnv(config) {
  config.enabled = parseBoolean(process.env.GPS_ARRIVAL_ENABLED, config.enabled);
  config.radiusMeters = positiveNumber(process.env.GPS_ARRIVAL_RADIUS_METERS, config.radiusMeters);
  config.immediateRadiusMeters = positiveNumber(
    process.env.GPS_ARRIVAL_IMMEDIATE_RADIUS_METERS,
    config.immediateRadiusMeters
  );
  config.maxSpeedMph = positiveNumber(process.env.GPS_ARRIVAL_MAX_SPEED_MPH, config.maxSpeedMph);
  config.immediateMaxSpeedMph = positiveNumber(
    process.env.GPS_ARRIVAL_IMMEDIATE_MAX_SPEED_MPH,
    config.immediateMaxSpeedMph
  );
  return config;
}

async function loadConfig(configOverride = null) {
  if (configOverride) {
    return applyEnv({ ...DEFAULT_CONFIG, ...configOverride });
  }

  const now = Date.now();
  if (configCache && now - configCache.loadedAt < CONFIG_CACHE_MS) {
    return configCache.config;
  }

  const config = { ...DEFAULT_CONFIG };
  try {
    const rows = await db('system_settings')
      .whereIn('key', SETTINGS_KEYS)
      .select('key', 'value');
    for (const row of rows || []) {
      applySetting(config, row.key, row.value);
    }
  } catch (err) {
    logger.warn(`[gps-arrival] settings lookup failed; using defaults: ${err.message}`);
  }

  configCache = { loadedAt: now, config: applyEnv(config) };
  return configCache.config;
}

function distanceMeters(fromLat, fromLng, toLat, toLng) {
  const lat1 = validLatitude(fromLat);
  const lng1 = validLongitude(fromLng);
  const lat2 = validLatitude(toLat);
  const lng2 = validLongitude(toLng);
  if ([lat1, lng1, lat2, lng2].some((value) => value == null)) return null;

  const earthRadiusMeters = 6371000;
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLng = (lng2 - lng1) * Math.PI / 180;
  const a = Math.sin(dLat / 2) ** 2
    + Math.cos(lat1 * Math.PI / 180)
    * Math.cos(lat2 * Math.PI / 180)
    * Math.sin(dLng / 2) ** 2;
  return earthRadiusMeters * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

// Engine-off arrival (owner 2026-11-01).
const engineOffContext = (point) => ({ engineOff: point?.engine_off === true });
// An engine-off marker the receiver could not give a position.
const engineOffWithoutPosition = (point) => point?.engine_off === true && validLatitude(point.lat) == null;
// An engine-off on the truck's borrowed last location.
const borrowedEngineOff = (point) => point?.engine_off === true && point?.position_source === 'last_location';

function buildSpeedDecision({ distance, speedMph, ignition, config }) {
  const speed = finiteNumber(speedMph);
  const stoppedSignal = ignition === false;
  const slowEnough = stoppedSignal || (speed != null && speed <= config.maxSpeedMph);
  const closeEnoughSpeed = stoppedSignal || (speed != null && speed <= config.immediateMaxSpeedMph);

  if (distance <= config.immediateRadiusMeters && closeEnoughSpeed) {
    return { arrived: true, reason: 'inside_immediate_radius' };
  }

  if (distance <= config.radiusMeters && slowEnough) {
    return { arrived: true, reason: 'inside_arrival_radius_slow' };
  }

  if (distance <= config.radiusMeters) {
    return { arrived: false, reason: 'inside_radius_moving_too_fast' };
  }

  return { arrived: false, reason: 'outside_arrival_radius' };
}

// The engine-off point (a trip-end the receiver flagged) marks inside
// the arrival radius, and so does a truck standing still inside the immediate
// radius, so one left running (A/C) still arrives. A truck still rolling in never
// marks: the time on site starts when it parks (owner 2026-12-28; at 20 mph the
// immediate rule started it up to a minute early). A sample only the slow rule
// would have marked is recorded as awaiting_engine_off.
function buildArrivalDecision({ distance, speedMph, ignition, config, engineOff = false }) {
  if (distance == null) return { arrived: false, reason: 'invalid_distance' };
  if (engineOff) {
    return distance <= config.radiusMeters
      ? { arrived: true, reason: 'engine_off_in_radius' }
      : { arrived: false, reason: 'engine_off_outside_radius' };
  }
  const decision = buildSpeedDecision({ distance, speedMph, ignition, config });
  return decision.reason === 'inside_arrival_radius_slow'
    ? { arrived: false, reason: 'awaiting_engine_off' }
    : decision;
}

function isAcceptedCurrentSample({ techLat, techLng, point }) {
  const pointLat = validLatitude(point?.lat);
  const pointLng = validLongitude(point?.lng);
  if (pointLat == null || pointLng == null) return false;
  const sampleDistance = distanceMeters(techLat, techLng, pointLat, pointLng);
  return sampleDistance != null && sampleDistance <= 15;
}

function timestampMs(value) {
  if (!value) return null;
  const ms = new Date(value).getTime();
  return Number.isFinite(ms) ? ms : null;
}

function validateSampleTiming({ techStatus, point, service, now = Date.now() }) {
  const pointMs = timestampMs(point?.reported_at);
  const techMs = timestampMs(techStatus?.location_updated_at);

  if (pointMs == null || techMs == null) {
    return { ok: false, reason: 'missing_location_timestamp' };
  }
  // An engine-off on a borrowed last location is timed by its trip-end:
  // the position was reported up to 10 minutes earlier and never written back, so
  // the stored location may be older than the trip-end, but never newer (the truck
  // moved on after the engine-off). A trip-end with its own GPS is a sample.
  if (borrowedEngineOff(point)) {
    if (techMs > pointMs + SAMPLE_TIMESTAMP_TOLERANCE_MS) return { ok: false, reason: 'stale_location_sample' };
    return validateEventTiming({ pointMs, service, now });
  }
  return validateEventTiming({ pointMs, techMs, service, now });
}

// The event's own time against the visit: fresh, close to the stored location's
// time when it is this event's own (techMs null = a borrowed or missing engine-off
// position: nothing to match, so the event's time must not be in the future), and
// not before the visit went en route.
function validateEventTiming({ pointMs, techMs = null, service, now = Date.now() }) {
  const enRouteMs = timestampMs(service?.en_route_at);
  if (enRouteMs == null) {
    return { ok: false, reason: 'missing_en_route_timestamp' };
  }
  if (now - pointMs > MAX_SAMPLE_AGE_MS) {
    return { ok: false, reason: 'stale_location_sample' };
  }
  const offBy = techMs == null ? pointMs - now : Math.abs(pointMs - techMs);
  if (offBy > SAMPLE_TIMESTAMP_TOLERANCE_MS) {
    return { ok: false, reason: 'stale_location_sample' };
  }
  if (pointMs < enRouteMs - EN_ROUTE_TIMESTAMP_TOLERANCE_MS) {
    return { ok: false, reason: 'sample_before_en_route' };
  }

  return { ok: true };
}

async function withTimeout(promise, timeoutMs, fallbackValue = null) {
  let timeoutId;
  const timeout = new Promise((resolve) => {
    timeoutId = setTimeout(() => resolve(fallbackValue), timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timeoutId));
}

function extractDestination(service) {
  const serviceLat = validLatitude(service?.service_lat);
  const serviceLng = validLongitude(service?.service_lng);
  if (serviceLat != null && serviceLng != null) {
    return { lat: serviceLat, lng: serviceLng, source: 'scheduled_service' };
  }

  // A visit whose stamped service address DIVERGES from the primary
  // (secondary/rental booking) must never arrival-detect against the
  // customer's PRIMARY coords — a tech near the primary home would
  // auto-flip the rental job to on-site (codex round-3 P1). Every phone
  // booking stamps, so a non-divergent stamp (ordinary primary-address
  // booking) keeps the fallback (codex round-4 P1). No destination =
  // no auto-flip; the tech flips manually.
  if (stampedAddressDiverges(service)) return null;

  const customerLat = validLatitude(service?.customer_latitude);
  const customerLng = validLongitude(service?.customer_longitude);
  if (customerLat != null && customerLng != null) {
    return { lat: customerLat, lng: customerLng, source: 'customer' };
  }

  return null;
}

async function resolveDestination(service) {
  const existing = extractDestination(service);
  if (existing || !service?.customer_id) return existing;
  // The geocode fallback resolves the customer's PRIMARY address. A visit
  // whose stamp diverges from the primary must not arrival-detect against
  // the primary home — leave the destination unresolved (manual flip).
  if (stampedAddressDiverges(service)) return null;

  try {
    const geocoded = await withTimeout(
      ensureCustomerGeocoded(service.customer_id),
      GEOCODE_TIMEOUT_MS,
      null
    );
    const lat = validLatitude(geocoded?.lat);
    const lng = validLongitude(geocoded?.lng);
    return lat != null && lng != null
      ? { lat, lng, source: 'customer_geocode' }
      : null;
  } catch (err) {
    logger.warn(`[gps-arrival] customer geocode failed for ${service.customer_id}: ${err.message}`);
    return null;
  }
}

async function loadCurrentService(currentJobId) {
  if (!currentJobId) return null;
  return db('scheduled_services as s')
    .leftJoin('customers as c', 's.customer_id', 'c.id')
    .leftJoin('service_visits as sv', 's.visit_id', 'sv.id')
    .where('s.id', currentJobId)
    .first(
      's.id',
      's.customer_id',
      's.technician_id',
      's.track_state',
      's.status',
      's.cancelled_at',
      's.completed_at',
      's.arrived_at',
      's.en_route_at',
      's.scheduled_date',
      's.visit_id',
      'sv.en_route_at as visit_en_route_at',
      // The earliest en-route time among the stop's current members.
      db.raw('(select min(m.en_route_at) from scheduled_services m where m.visit_id = s.visit_id) as group_en_route_at'),
      's.lat as service_lat',
      's.lng as service_lng',
      's.service_address_line1 as service_address_line1',
      's.service_address_zip as service_address_zip',
      's.service_address_city as service_address_city',
      'c.address_line1 as customer_address_line1',
      'c.zip as customer_zip',
      'c.city as customer_city',
      'c.latitude as customer_latitude',
      'c.longitude as customer_longitude'
    );
}

function isEnRouteService(service) {
  if (!service) return false;
  if (service.cancelled_at || service.completed_at) return false;
  if (['on_property', 'complete', 'cancelled'].includes(service.track_state)) return false;
  if (['on_site', 'completed', 'cancelled', 'skipped', 'no_show'].includes(service.status)) return false;
  return service.track_state === 'en_route' || service.status === 'en_route';
}

function sampleAgeSeconds(point, now = Date.now()) {
  const pointMs = timestampMs(point?.reported_at);
  return pointMs == null ? null : Math.round((now - pointMs) / 1000);
}

function auditAction({ notMarked, result }) {
  if (notMarked) return NOT_MARKED_ACTION;
  return result?.ok ? 'gps_arrival.mark_on_property' : 'gps_arrival.mark_on_property_failed';
}

// Which attempt of the visit a not_marked row belongs to. A rescheduled or
// restarted visit reuses its row, so the schedule day + en_route_at tell the
// attempts apart. NULL-safe: a missing part reads 'none', never NULL.
function attemptDay(value) {
  const day = String(value instanceof Date ? value.toISOString() : value || '').slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(day) ? day : 'none';
}

function attemptKey(service) {
  const dayPart = attemptDay(service?.scheduled_date);
  // A grouped stop is ONE physical visit: its members carry slightly different
  // en_route_at values, so the attempt is the EARLIEST current member time
  // (the same value whichever member is the current job, and renewed when the
  // members are rewound and restarted). The stop's own stamp can lag behind a
  // restart, so it is only the fallback.
  const enRouteMs = timestampMs(service?.visit_id
    ? (service.group_en_route_at || service.visit_en_route_at)
    : service?.en_route_at);
  if (service?.visit_id) return `${dayPart}|visit:${enRouteMs == null ? 'none' : new Date(enRouteMs).toISOString()}`;
  return `${dayPart}|${enRouteMs == null ? 'none' : new Date(enRouteMs).toISOString()}`;
}

// What a not_marked row is deduplicated on: the grouped stop when the row
// belongs to one (any member can be the tech's current job), else the row.
function stopKey(service) {
  return service?.visit_id ? `visit:${service.visit_id}` : `service:${service?.id}`;
}

// Where the engine-off position came from (set by the Bouncie receiver).
function engineOffMetadata(point) {
  if (point?.engine_off !== true) return {};
  return {
    engine_off: true,
    position_source: point.position_source ?? null,
    last_location_gap_s: point.last_location_gap_s ?? null,
  };
}

function auditMetadata({ service, techStatus, destination, distance, point, decision, result, error, notMarked }) {
  if (notMarked) {
    return {
      reason: notMarked.reason,
      stop: stopKey(service),
      attempt: attemptKey(service),
      detail: notMarked.detail || null,
      tech_id: techStatus?.tech_id || null,
      destination_source: destination.source,
      distance_m: distance == null ? null : Math.round(distance),
      speed_mph: finiteNumber(point?.speed_mph),
      ignition: point?.ignition ?? null,
      sample_age_s: sampleAgeSeconds(point),
      ...engineOffMetadata(point),
    };
  }
  return {
    tech_id: techStatus.tech_id || null,
    destination_source: destination.source,
    distance_meters: distance == null ? null : Math.round(distance),
    speed_mph: finiteNumber(point?.speed_mph),
    ignition: point?.ignition ?? null,
    decision_reason: decision.reason,
    mark_on_property_result: result || null,
    error: error ? error.message : null,
    ...engineOffMetadata(point),
  };
}

// The one audit writer for this detector. Three row kinds: an arrival marked
// (gps_arrival.mark_on_property), a mark that failed (..._failed), and, with
// `notMarked` ({ reason, detail }), gps_arrival.not_marked: the truck was
// inside the arrival radius and no arrival was marked. `trx` + `critical`
// (recordAuditEvent's own options) make a write join a transaction and report
// its failure instead of swallowing it.
async function auditArrival({ trx = null, critical = false, ...args }) {
  const { service } = args;
  await recordAuditEvent({
    actor_type: 'system:gps-arrival',
    action: auditAction(args),
    resource_type: 'scheduled_service',
    resource_id: service.id,
    metadata: auditMetadata(args),
    trx,
    critical,
  });
}

// At most one not_marked row per visit attempt + reason, across restarts and
// instances. The existence check and the insert run in ONE transaction that
// holds an advisory lock on (visit, reason, attempt), so two instances cannot
// both insert. A rescheduled or restarted visit is a new attempt and records
// again. The in-memory key is taken before the first await (two samples racing
// in one process cannot both pass) and spares a parked truck any query after
// the first sample; it is RELEASED when the lookup or the write fails, so a
// later sample can record the row.
const sameInstant = (a, b) => timestampMs(a) === timestampMs(b);
const sameDay = (a, b) => attemptDay(a) === attemptDay(b);

// Under the row lock: is this still the miss the caller observed? The row
// must be open with no arrival, be the SAME appointment attempt (a reschedule
// resets the row and leaves it open), and, for a grouped stop, no member may
// have arrived (the primary flips before the fan-out reaches its siblings).
async function stillTheObservedMiss(trx, snapshot, fresh) {
  if (!fresh || !isOpenWithoutArrival(fresh)) return false;
  if (!sameDay(fresh.scheduled_date, snapshot.scheduled_date) || !sameInstant(fresh.en_route_at, snapshot.en_route_at)) return false;
  if ((fresh.visit_id || null) !== (snapshot.visit_id || null)) return false;
  if (!fresh.visit_id) return true;
  // Every member is share-locked, so a fan-out cannot flip a sibling between
  // this check and the insert. NOWAIT: a member a lifecycle write holds makes
  // this diagnostic give up (a later sample retries) instead of waiting, so it
  // can never be part of a lock cycle with the fan-out.
  const members = await trx('scheduled_services')
    .where({ visit_id: fresh.visit_id })
    .orderBy('id')
    .forShare()
    .noWait()
    .select('id', 'arrived_at', 'track_state', 'status', 'en_route_at');
  if (members.some((m) => m.arrived_at || m.track_state === 'on_property' || m.status === 'on_site')) return false;
  // The grouped attempt is the earliest member en_route_at: it must still be
  // the one the caller keyed this row on (a sibling restarted since = a new
  // attempt, which a later sample records under its own key).
  const times = members.map((m) => timestampMs(m.en_route_at)).filter((ms) => ms != null);
  const lockedGroupMs = times.length ? Math.min(...times) : null;
  return lockedGroupMs === timestampMs(snapshot.group_en_route_at);
}

async function writeNotMarkedOnce(serviceId, reason, row) {
  const attempt = attemptKey(row.service);
  const stop = stopKey(row.service);
  const key = `${stop}:${reason}:${attempt}`;
  if (notMarkedRecorded.has(key)) return;
  if (notMarkedRecorded.size >= NOT_MARKED_MEMO_MAX) notMarkedRecorded.clear();
  notMarkedRecorded.add(key);
  try {
    await db.transaction(async (trx) => {
      await trx.raw(
        'SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?::text))',
        ['gps_arrival_not_marked', key],
      );
      // Serialized with the insert: another signal (manual, geofence, a
      // concurrent sample) can have marked the arrival since the caller's
      // snapshot. The persisted row decides, for every path.
      // FOR SHARE NOWAIT: a lifecycle write (manual, geofence, another sample)
      // that starts later waits for this insert, so the state read and the row
      // stay one decision; one already in flight makes this diagnostic give
      // up (the claim is released and a later sample retries). It never waits
      // on a lifecycle lock, so it cannot join a lock cycle.
      const fresh = await trx('scheduled_services').where({ id: serviceId }).forShare().noWait()
        .first('arrived_at', 'completed_at', 'cancelled_at', 'track_state', 'status', 'scheduled_date', 'en_route_at', 'visit_id');
      if (!(await stillTheObservedMiss(trx, row.service, fresh))) return;
      const existing = await trx('audit_log')
        .where({ resource_type: 'scheduled_service', action: NOT_MARKED_ACTION })
        .whereRaw("metadata->>'stop' = ? AND metadata->>'reason' = ? AND metadata->>'attempt' = ?", [stop, reason, attempt])
        .first('id');
      if (!existing) await auditArrival({ ...row, trx, critical: true });
    });
  } catch (err) {
    notMarkedRecorded.delete(key);
    throw err;
  }
}

// Diagnostics only; the caller's result never changes. Records ONLY when the
// sample is inside the arrival radius of the visit (a far-away sample is
// normal driving). The destination is the STORED one (visit, then customer
// coordinates): a refusal never triggers a geocode (an outbound call plus a
// customer row write); with none stored, nothing is recorded. Never throws.
// `ignoreRadius` (engine-off reasons only): the engine turning off is the event,
// so the row is written wherever the truck stopped, and with no position at all.
async function recordNotMarked({ service, techStatus, point, config, reason, detail = null, destination = null, distance = null, ignoreRadius = false }) {
  try {
    // The one guard every path shares: a visit that already arrived (by
    // timestamp or by lifecycle state) or is closed is never a miss.
    if (!isOpenWithoutArrival(service)) return;
    const dest = destination || extractDestination(service);
    const dist = distance ?? (dest ? distanceMeters(point?.lat, point?.lng, dest.lat, dest.lng) : null);
    if (!dest || (!ignoreRadius && (dist == null || dist > config.radiusMeters))) return;
    await writeNotMarkedOnce(service.id, reason, {
      service, techStatus, destination: dest, distance: dist, point, notMarked: { reason, detail },
    });
  } catch (err) {
    logger.warn(`[gps-arrival] not-marked diagnostic failed for ${service?.id}: ${err.message}`);
  }
}

// A sample that tech_status did not accept as its current position (older than
// what tech_status already holds). The visit is looked up only to find out
// whether the truck was inside the radius of an en-route job.
async function recordSupersededSample({ techStatus, point, config }) {
  try {
    const service = await loadCurrentService(techStatus.current_job_id);
    if (!service || !isEnRouteService(service)) return;
    await recordNotMarked({ service, techStatus, point, config, reason: 'stale_location_sample' });
  } catch (err) {
    logger.warn(`[gps-arrival] superseded-sample diagnostic failed: ${err.message}`);
  }
}

// A trip-end with no usable engine-off position (no GPS of its own and no fresh
// last location): nothing to judge, so the visit gets the not-marked row only.
// The trip-end's own time must be fresh and not before this visit went en route,
// so a delayed trip-end from an earlier trip never claims this visit's row.
async function recordEngineOffNoPosition({ techStatus, point, config }) {
  try {
    const service = await loadCurrentService(techStatus.current_job_id);
    if (!service || !isEnRouteService(service)) return;
    if (service.technician_id && techStatus.tech_id && service.technician_id !== techStatus.tech_id) return;
    const pointMs = timestampMs(point?.reported_at);
    if (pointMs == null || !validateEventTiming({ pointMs, service }).ok) return;
    await recordNotMarked({ service, techStatus, point, config, reason: 'engine_off_no_position', ignoreRadius: true });
  } catch (err) {
    logger.warn(`[gps-arrival] engine-off no-position diagnostic failed: ${err.message}`);
  }
}

function serviceRejection({ service, techStatus, point }) {
  if (service.technician_id && techStatus.tech_id && service.technician_id !== techStatus.tech_id) {
    return 'technician_mismatch';
  }
  if (!isEnRouteService(service)) return 'service_not_en_route';
  const timing = validateSampleTiming({ techStatus, point, service });
  return timing.ok ? null : timing.reason;
}

// An open visit with no arrival yet. A visit that already arrived (by its
// lifecycle state, whether or not arrived_at is stamped) or closed, and keeps
// pinging from its own driveway, is not a missed arrival.
function isOpenWithoutArrival(service) {
  return !service.arrived_at && !service.completed_at && !service.cancelled_at
    && !['on_property', 'complete', 'cancelled'].includes(service.track_state)
    && !['on_site', 'completed', 'cancelled', 'skipped', 'no_show'].includes(service.status);
}

// Re-read after a mark that failed or threw: the persisted row decides.
//   'open'     still en route with no arrival: a real miss
//   'arrived'  on property for this technician: the flip committed during
//              this call (the visit was en route when it was loaded)
//   'unknown'  unreadable, gone, reassigned or closed some other way
// An unknown row records nothing and confirms nothing: a miss that cannot
// be confirmed is not written as one, and neither is an arrival.
async function persistedArrivalOutcome(serviceId, techId) {
  let fresh;
  try {
    fresh = await loadCurrentService(serviceId);
  } catch (err) {
    logger.warn(`[gps-arrival] arrival re-read failed for ${serviceId}: ${err.message}`);
    return 'unknown';
  }
  if (!fresh) return 'unknown';
  if (isOpenWithoutArrival(fresh)) return 'open';
  const reassigned = fresh.technician_id && techId && fresh.technician_id !== techId;
  if (fresh.track_state === 'on_property' && !fresh.cancelled_at && !reassigned) return 'arrived';
  return 'unknown';
}

async function markAndAudit({ service, techStatus, destination, distance, point, decision, config }) {
  let result = null;
  try {
    // techStatus.tech_id is the tech reporting this GPS sample; the caller
    // already rejected a tech/assignment mismatch, so it's the one arriving.
    result = await trackTransitions.markOnProperty(service.id, { actingTechId: techStatus.tech_id });
    await auditArrival({ service, techStatus, destination, distance, point, decision, result });
    // A grouped stop can land the primary on property and still answer
    // visit_fanout_incomplete (ok false): the arrival happened, so it is not a
    // miss. Judge by the returned state, not result.ok alone.
    // Any other returned failure is judged by the persisted row too: a
    // concurrent request can have arrived and completed the visit meanwhile.
    if (!result?.ok && result?.state !== 'on_property'
      && await persistedArrivalOutcome(service.id, techStatus.tech_id) === 'open') {
      await recordNotMarked({
        service, techStatus, point, config, destination, distance,
        reason: 'mark_on_property_failed', detail: result?.reason || null,
      });
    }
    return {
      ok: result?.ok === true,
      reason: result?.ok ? 'marked_on_property' : 'mark_on_property_failed',
      state: result?.state || null,
      distanceMeters: distance,
      result,
      // The truck's arrival at this stop happened on this call (truck clock-in
      // reads these). A grouped stop that answers visit_fanout_incomplete still
      // landed the primary on property, so the returned state counts too.
      arrivalMarked: result?.ok === true || result?.state === 'on_property',
      serviceId: service.id,
    };
  } catch (err) {
    logger.error(`[gps-arrival] markOnProperty failed for ${service.id}: ${err.message}`);
    await auditArrival({ service, techStatus, destination, distance, point, decision, result, error: err });
    // markOnProperty can commit the flip and then throw in its post-flip work,
    // so the throw alone proves neither a miss nor an arrival: judge by the
    // persisted row. A committed flip still counts as this call's arrival
    // (truck clock-in): later samples cannot recover it, since the visit is
    // no longer en route.
    const persisted = await persistedArrivalOutcome(service.id, techStatus.tech_id);
    if (persisted === 'open') {
      await recordNotMarked({
        service, techStatus, point, config, destination, distance,
        reason: 'mark_on_property_failed', detail: err.message,
      });
    }
    return {
      ok: false,
      reason: 'mark_on_property_threw',
      distanceMeters: distance,
      arrivalMarked: persisted === 'arrived',
      serviceId: service.id,
    };
  }
}

// ---- Linked jobs (owner 2026-12-27: one En route tap for the group, "regardless of what home we show up to first") ----
// The other homes of a linked group are watched too. Only the engine turning off marks one the technician did not tap (a
// slow drive past is no arrival), and only the nearest home of the group counts.

// When the group was last worked today: the point must be later than that, as it must be later than a tapped En route.
function lastWorkedToday(services) {
  const today = etDateString();
  const stamps = services.flatMap((s) => [s.en_route_at, s.arrived_at])
    .filter((at) => at && etDateString(new Date(at)) === today).map(timestampMs);
  return stamps.length ? new Date(Math.max(...stamps)).toISOString() : null;
}

/**
 * The home of the technician's linked group the truck is at: { service, destination, distance, started }, or null when
 * there is no such group today or the truck is outside every home's radius. A home already reached is not the answer
 * while the technician is on the way to a tapped one; otherwise it is, so a truck still in its driveway marks no
 * neighbor. A failed read is null: the tapped visit is judged alone, as before.
 */
async function nearestLinkedHome({ techStatus, config }) {
  try {
    const ids = await linkedIdsToWatch(db, techStatus.tech_id, techStatus.current_job_id);
    const services = (await Promise.all(ids.map(loadCurrentService))).filter(Boolean);
    const isTapped = (s) => s.id === techStatus.current_job_id && isEnRouteService(s);
    const candidates = services.some(isTapped) ? services.filter(isOpenWithoutArrival) : services;
    const rank = (s) => (isTapped(s) || !isOpenWithoutArrival(s) ? 0 : 1);
    const [nearest] = candidates.map((service) => ({ service, destination: extractDestination(service) }))
      .filter((home) => home.destination)
      .map((home) => ({ ...home, distance: distanceMeters(techStatus.lat, techStatus.lng, home.destination.lat, home.destination.lng) }))
      .sort((a, b) => a.distance - b.distance || rank(a.service) - rank(b.service));
    if (!nearest || nearest.distance > config.radiusMeters) return null;
    // Only this customer's own homes say the group was started: a tap for one customer is not a tap for another.
    return { ...nearest, started: lastWorkedToday(services.filter((s) => s.customer_id === nearest.service.customer_id)) };
  } catch (err) {
    logger.warn(`[gps-arrival] linked jobs unreadable for technician ${techStatus.tech_id}: ${err.message}`);
    return null;
  }
}

// The engine went off at a linked home other than the current job: this call's answer, or null to judge the current job.
async function arrivalAtLinkedHome({ techStatus, point, config }) {
  if (point?.engine_off !== true) return null;
  const home = await nearestLinkedHome({ techStatus, config });
  if (!home || home.service.id === techStatus.current_job_id) return null;
  if (!isOpenWithoutArrival(home.service)) return { ok: false, reason: 'linked_home_already_reached' };
  const timing = validateSampleTiming({ techStatus, point, service: { en_route_at: home.started } });
  if (!timing.ok) return { ok: false, reason: timing.reason };
  return markAndAudit({ ...home, techStatus, point, config, decision: { arrived: true, reason: 'engine_off_at_linked_home' } });
}

async function maybeMarkArrivedFromGps({ techStatus, point, configOverride = null } = {}) {
  // The live-tracking Bouncie receiver stays online during Staff maintenance
  // so customer maps and raw location freshness keep working. Its arrival
  // detector is nevertheless a Staff lifecycle writer: markOnProperty changes
  // the scheduled service and semantic tech status. Suppress that transition
  // before config/database work while the Phase-B interlock is closed.
  if (isStaffMaintenanceEnabled()) {
    logger.info('[gps-arrival] Staff maintenance suppressed automatic arrival transition');
    return {
      ok: false,
      reason: 'staff_maintenance',
      code: 'STAFF_MAINTENANCE',
    };
  }

  const config = await loadConfig(configOverride);
  if (!config.enabled) return { ok: false, reason: 'disabled' };

  const currentJobId = techStatus?.current_job_id;
  // Between two linked homes there is no current job: only the engine turning off can say which one this is.
  if (!currentJobId && point?.engine_off !== true) return { ok: false, reason: 'no_current_job' };

  if (engineOffWithoutPosition(point)) {
    await recordEngineOffNoPosition({ techStatus, point, config });
    return { ok: false, reason: 'engine_off_no_position' };
  }

  const techLat = validLatitude(techStatus.lat);
  const techLng = validLongitude(techStatus.lng);
  if (techLat == null || techLng == null) {
    return { ok: false, reason: 'missing_tech_location' };
  }
  if (!isAcceptedCurrentSample({ techLat, techLng, point })) {
    await recordSupersededSample({ techStatus, point, config });
    return { ok: false, reason: 'stale_location_sample' };
  }

  const accepted = { techStatus: { ...techStatus, lat: techLat, lng: techLng }, point, config };
  return (await arrivalAtLinkedHome(accepted)) || arrivalAtCurrentJob(accepted);
}

// Is this accepted sample the arrival at the technician's current job?
async function arrivalAtCurrentJob({ techStatus, point, config }) {
  if (!techStatus.current_job_id) return { ok: false, reason: 'no_current_job' };
  let service;
  try {
    service = await loadCurrentService(techStatus.current_job_id);
  } catch (err) {
    logger.warn(`[gps-arrival] current service lookup failed for ${techStatus.current_job_id}: ${err.message}`);
    return { ok: false, reason: 'service_lookup_failed' };
  }

  if (!service) return { ok: false, reason: 'service_not_found' };
  const rejection = serviceRejection({ service, techStatus, point });
  if (rejection) {
    if (isOpenWithoutArrival(service)) {
      await recordNotMarked({ service, techStatus, point, config, reason: rejection });
    }
    return { ok: false, reason: rejection };
  }

  const destination = await resolveDestination(service);
  if (!destination) {
    return { ok: false, reason: 'missing_destination' };
  }

  const distance = distanceMeters(techStatus.lat, techStatus.lng, destination.lat, destination.lng);
  const decision = buildArrivalDecision({
    distance,
    speedMph: point?.speed_mph,
    ignition: point?.ignition,
    config,
    ...engineOffContext(point),
  });

  if (!decision.arrived) {
    await recordNotMarked({
      service, techStatus, point, config, destination, distance, reason: decision.reason,
      ignoreRadius: decision.reason === 'engine_off_outside_radius',
    });
    return {
      ok: false,
      reason: decision.reason,
      distanceMeters: distance,
    };
  }

  // Rolling slowly past the tapped home to a nearer linked one: the engine turning off decides which it is.
  if (point?.engine_off !== true) {
    const nearest = await nearestLinkedHome({ techStatus, config });
    if (nearest && nearest.service.id !== service.id) return { ok: false, reason: 'nearer_linked_home', distanceMeters: distance };
  }

  return markAndAudit({ service, techStatus, destination, distance, point, decision, config });
}

function resetConfigCache() {
  configCache = null;
  notMarkedRecorded.clear();
}

module.exports = {
  maybeMarkArrivedFromGps,
  // Shared with the pin check after a visit (pin-parked-check.js): the one
  // distance function and the one arrival-radius setting, never a copy.
  distanceMeters,
  validLatitude,
  validLongitude,
  loadArrivalConfig: loadConfig,
  // Shared with the field flag's GPS check (field-lead-gps.js): the one rule for where a visit is.
  extractDestination,
  _test: {
    DEFAULT_CONFIG,
    buildArrivalDecision,
    distanceMeters,
    finiteNumber,
    isAcceptedCurrentSample,
    validateSampleTiming,
    loadConfig,
    resetConfigCache,
  },
};
