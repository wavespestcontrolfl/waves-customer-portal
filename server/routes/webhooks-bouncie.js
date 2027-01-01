/**
 * Bouncie GPS webhook — Live Service Tracking (PR #52 Phase 2).
 *
 * Separate from the existing /api/bouncie/webhook (mileage + geofence).
 * This receiver's job is to keep `vehicle_locations` fresh for the
 * public /track/:token map. Two webhooks on purpose — mileage and
 * tracking have different failure modes and shouldn't cascade.
 *
 * Verification is fail-closed by default. Configure
 * BOUNCIE_WEBHOOK_SECRET and let Bouncie send it via Authorization or
 * X-Bouncie-Authorization. Temporary rollout escape hatch:
 * BOUNCIE_WEBHOOK_VERIFICATION=log accepts mismatches while logging them.
 *
 * Event model:
 *   - Bouncie docs event names are normalized to trip-start / trip-data /
 *     trip-end / trip-metrics / connect / disconnect.
 *   - IMEI resolved to a technician row; unknown IMEI = log, mark processed, return 200.
 *   - Raw payload logged to bouncie_webhook_log BEFORE processing so a
 *     handler crash can't lose the event.
 *   - Responds 200 synchronously, processes via setImmediate.
 */
const express = require('express');
const router = express.Router();
const db = require('../models/db');
const logger = require('../services/logger');
const mileageService = require('../services/bouncie-mileage');
const gpsArrivalDetector = require('../services/gps-arrival-detector');
const truckClockIn = require('../services/truck-clock-in');
const truckLeftStop = require('../services/truck-left-stop');
const checkEngineAlert = require('../services/check-engine-alert');
const fuelReadings = require('../services/fuel-readings');
const { pingTechLocation, readTechStatus } = require('../services/tech-status');
const { FUTURE_TIMESTAMP_TOLERANCE_MS } = require('../services/customer-tracking-eta');
const {
  inspectBouncieWebhook,
  stringifyBounciePayload,
} = require('../services/bouncie-webhook-security');
const {
  eventTypeFromPayload,
  extractImei,
  normalizeEventType,
  normalizeTripMetricsPayload,
  pointFromPayload,
  tripIdentity,
  webhookDedupeKey,
  tripEndTime,
  explicitTripEndTime,
} = require('../services/bouncie-payload');

// ---------- normalization ----------
// Normalization helpers live in services/bouncie-payload.js so both Bouncie
// receivers parse the same official event names and nested GPS shapes.

// ---------- persistence ----------

function normalizeLocationReportedAt(value, now = new Date()) {
  const parsed = value ? new Date(value) : now;
  const parsedMs = parsed.getTime();
  const nowMs = now.getTime();
  if (!Number.isFinite(parsedMs)) return now;
  if (parsedMs - nowMs > FUTURE_TIMESTAMP_TOLERANCE_MS) return now;
  return parsed;
}

async function upsertLocation(imei, point) {
  if (!imei || !point) return;
  const locationReportedAt = normalizeLocationReportedAt(point.reported_at);
  await db.raw(
    `INSERT INTO vehicle_locations
       (bouncie_imei, lat, lng, heading, speed_mph, ignition, reported_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, NOW())
     ON CONFLICT (bouncie_imei) DO UPDATE SET
       lat = CASE
         WHEN vehicle_locations.reported_at IS NULL
           OR EXCLUDED.reported_at >= vehicle_locations.reported_at
           THEN EXCLUDED.lat
         ELSE vehicle_locations.lat
       END,
       lng = CASE
         WHEN vehicle_locations.reported_at IS NULL
           OR EXCLUDED.reported_at >= vehicle_locations.reported_at
           THEN EXCLUDED.lng
         ELSE vehicle_locations.lng
       END,
       heading = CASE
         WHEN vehicle_locations.reported_at IS NULL
           OR EXCLUDED.reported_at >= vehicle_locations.reported_at
           THEN EXCLUDED.heading
         ELSE vehicle_locations.heading
       END,
       speed_mph = CASE
         WHEN vehicle_locations.reported_at IS NULL
           OR EXCLUDED.reported_at >= vehicle_locations.reported_at
           THEN EXCLUDED.speed_mph
         ELSE vehicle_locations.speed_mph
       END,
       ignition = CASE
         WHEN vehicle_locations.reported_at IS NULL
           OR EXCLUDED.reported_at >= vehicle_locations.reported_at
           THEN EXCLUDED.ignition
         ELSE vehicle_locations.ignition
       END,
       reported_at = CASE
         WHEN vehicle_locations.reported_at IS NULL
           OR EXCLUDED.reported_at >= vehicle_locations.reported_at
           THEN EXCLUDED.reported_at
         ELSE vehicle_locations.reported_at
       END,
       updated_at = CASE
         WHEN vehicle_locations.reported_at IS NULL
           OR EXCLUDED.reported_at >= vehicle_locations.reported_at
           THEN NOW()
         ELSE vehicle_locations.updated_at
       END`,
    [
      imei,
      point.lat,
      point.lng,
      point.heading,
      point.speed_mph,
      point.ignition,
      locationReportedAt,
    ]
  );
}

async function resolveTechnician(imei) {
  if (!imei) return null;
  try {
    const tech = await db('technicians')
      .where({ bouncie_imei: imei })
      .first('id', 'name', 'bouncie_imei', 'active');
    return tech || null;
  } catch (err) {
    logger.error(`[webhooks-bouncie] technician lookup failed: ${err.message}`);
    return null;
  }
}

// ---------- engine-off arrival (owner 2026-11-01) ----------

// A last known location counts as the engine-off position only when it was
// reported at most this long before the trip-end (and never after it).
const ENGINE_OFF_LAST_LOCATION_MAX_MS = 10 * 60 * 1000;
// When a 1-point blank-speed trip-data sample arrives after its trip-end,
// require a tight gap (<= 60s) so a stale highway point can never claim a
// later stop. Slow awaiting_engine_off points keep the 10-minute window.
const LATE_TRIP_DATA_NO_SPEED_MAX_GAP_MS = 60 * 1000;
const CURRENT_SAMPLE_SYNC_TOLERANCE_MS = 2000;

// Serialize webhook processing per IMEI so back-to-back trip-data and trip-end
// packets (often delivered 1-15ms apart) never race across vehicle_locations
// and tech_status writes.
const imeiQueues = new Map();

function enqueueTrackingEvent(imei, task) {
  const key = imei || '__unknown__';
  const prev = imeiQueues.get(key);
  const run = () => new Promise((resolve) => {
    setImmediate(() => {
      Promise.resolve().then(task).finally(resolve);
    });
  });
  const next = prev ? prev.then(run, run) : run();
  const cleanup = () => {
    if (imeiQueues.get(key) === next) imeiQueues.delete(key);
  };
  next.then(cleanup, cleanup);
  imeiQueues.set(key, next);
  return next;
}

function parseLoggedPayload(raw) {
  if (!raw) return null;
  if (typeof raw === 'object') return raw;
  if (typeof raw !== 'string') return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function extractTripEndMs(payload, ownPoint = null) {
  return [explicitTripEndTime(payload), ownPoint?.reported_at, tripEndTime(payload)]
    .map((value) => Date.parse(String(value ?? '')))
    .find((ms) => Number.isFinite(ms)) ?? NaN;
}

function canReconcileDelayedEngineOff({ eventType, arrival, point, techStatus }) {
  if (eventType !== 'trip-data' || arrival?.arrivalMarked) return false;
  if (!techStatus?.current_job_id) return false;
  const awaiting = arrival?.reason === 'awaiting_engine_off';
  const blankSpeedInside = arrival?.reason === 'inside_radius_moving_too_fast' && point?.speed_mph == null;
  if (!awaiting && !blankSpeedInside) return false;
  const pointMs = Date.parse(String(point?.reported_at ?? ''));
  const techMs = Date.parse(String(techStatus.location_updated_at ?? ''));
  return Number.isFinite(pointMs)
    && Number.isFinite(techMs)
    && Math.abs(techMs - pointMs) <= CURRENT_SAMPLE_SYNC_TOLERANCE_MS;
}

async function findMatchingRecentTripEnd({ imei, tripId, pointMs, maxGapMs }) {
  if (!imei || !tripId || !Number.isFinite(pointMs)) return null;
  let rows;
  try {
    const since = new Date(Date.now() - ENGINE_OFF_LAST_LOCATION_MAX_MS);
    rows = await db('bouncie_webhook_log')
      .where('vehicle_imei', imei)
      .where('received_at', '>=', since)
      .whereIn('event_type', ['trip-end', 'tripEnd'])
      .orderBy('id', 'desc')
      .limit(10)
      .select('id', 'payload', 'webhook_verified');
  } catch (err) {
    logger.warn(`[webhooks-bouncie] delayed trip-end lookup failed: ${err.message}`);
    return null;
  }
  for (const row of rows || []) {
    const logged = parseLoggedPayload(row.payload);
    if (!logged || normalizeEventType(eventTypeFromPayload(logged)) !== 'trip-end') continue;
    if (tripIdentity(logged) !== tripId) continue;
    // A trip-end carrying its own end GPS is authoritative; never override it.
    if (pointFromPayload(logged, 'trip-end')) continue;
    const endedMs = extractTripEndMs(logged);
    if (!Number.isFinite(endedMs)) continue;
    const gapMs = endedMs - pointMs;
    if (gapMs >= 0 && gapMs <= maxGapMs) return { logId: row.id, endedMs, verified: row.webhook_verified === true };
  }
  return null;
}

// Bouncie frequently delivers trip-end milliseconds before the trip's final
// trip-data batch. When that final trip-data lands inside the arrival radius
// without already triggering immediate arrival, reconcile it against the
// already-logged trip-end for the same trip. Returns the arrival with the
// engine-off point that marked it and whether that trip-end was verified.
async function maybeReconcileDelayedEngineOff({ tech, eventType, payload, point, techStatus, arrival }) {
  if (!canReconcileDelayedEngineOff({ eventType, arrival, point, techStatus })) return null;
  const tripId = tripIdentity(payload);
  if (!tripId) return null;
  const pointMs = Date.parse(String(point.reported_at));
  const maxGapMs = arrival.reason === 'awaiting_engine_off'
    ? ENGINE_OFF_LAST_LOCATION_MAX_MS
    : LATE_TRIP_DATA_NO_SPEED_MAX_GAP_MS;
  const match = await findMatchingRecentTripEnd({ imei: tech.bouncie_imei, tripId, pointMs, maxGapMs });
  if (!match) return null;

  const delayedEngineOffPoint = {
    lat: point.lat,
    lng: point.lng,
    heading: point.heading ?? null,
    ignition: false,
    speed_mph: 0,
    reported_at: new Date(match.endedMs).toISOString(),
    engine_off: true,
    position_source: 'last_location',
    last_location_gap_s: Math.round((match.endedMs - pointMs) / 1000),
  };
  try {
    const marked = await gpsArrivalDetector.maybeMarkArrivedFromGps({
      techStatus,
      point: delayedEngineOffPoint,
    });
    return marked?.arrivalMarked ? { arrival: marked, point: delayedEngineOffPoint, verified: match.verified } : null;
  } catch (err) {
    logger.error(`[webhooks-bouncie] delayed engine-off arrival check failed: ${err.message}`);
    return null;
  }
}

// The engine-off point of a trip-end: its own GPS, else the truck's last known
// location (stored coordinates reused exactly), else a position-less marker the
// detector records as engine_off_no_position. ignition false, speed 0,
// reported_at = the trip-end time. Only the provider's own trip-end time counts,
// never "now": an undated or replayed trip-end would otherwise pass the
// detector's freshness and en-route checks as a fresh engine-off. Without one,
// null: the event is handled as before and never as an engine-off.
async function engineOffPoint({ imei, payload, ownPoint }) {
  // The first READABLE time: the end block's own, the point's, then the event's.
  const endedMs = extractTripEndMs(payload, ownPoint);
  if (!Number.isFinite(endedMs)) return null;
  const endedAt = new Date(endedMs);
  const base = { ignition: false, speed_mph: 0, reported_at: endedAt.toISOString(), engine_off: true };
  if (ownPoint) {
    return { ...ownPoint, ...base, position_source: 'trip_end_gps', last_location_gap_s: null };
  }

  let last = null;
  try {
    last = await db('vehicle_locations').where({ bouncie_imei: imei }).first('lat', 'lng', 'heading', 'reported_at');
  } catch (err) {
    logger.warn(`[webhooks-bouncie] engine-off last location lookup failed: ${err.message}`);
  }
  const gapMs = last?.reported_at ? endedAt.getTime() - new Date(last.reported_at).getTime() : NaN;
  const gapSeconds = Number.isFinite(gapMs) ? Math.round(gapMs / 1000) : null;
  if (last?.lat != null && last?.lng != null && gapMs >= 0 && gapMs <= ENGINE_OFF_LAST_LOCATION_MAX_MS) {
    return { ...base, lat: last.lat, lng: last.lng, heading: last.heading ?? null, position_source: 'last_location', last_location_gap_s: gapSeconds };
  }
  return { ...base, position_source: null, last_location_gap_s: gapSeconds };
}

const isEngineOffArrivalEvent = (eventType) => eventType === 'trip-end';

// The point the rest of the event runs on. With no usable engine-off position
// only the detector's not-marked diagnostic runs and the event carries no point:
// nothing is upserted or pinged, and truck clock-in has no position to read.
async function engineOffArrivalPoint({ tech, payload, ownPoint }) {
  const point = await engineOffPoint({ imei: tech.bouncie_imei, payload, ownPoint });
  if (!point) return ownPoint;
  if (point.lat != null) return point;
  try {
    const techStatus = await readTechStatus(tech.id, { requireBouncieImei: tech.bouncie_imei });
    await gpsArrivalDetector.maybeMarkArrivedFromGps({ techStatus, point });
  } catch (err) {
    logger.error(`[webhooks-bouncie] engine-off no-position check failed: ${err.message}`);
  }
  return null;
}

// ---------- event processing ----------

// Writes a GPS point to vehicle_locations and tech_status and returns the status
// the arrival detector reads. An engine-off on a borrowed last location carries
// the truck's OLDER observation: writing it back under the trip-end time would
// make a delayed real sample read as older and be dropped, so it is never
// persisted and the stored status is read as it stands.
async function recordPoint({ tech, point }) {
  const borrowedPosition = point.position_source === 'last_location';
  if (!borrowedPosition) await upsertLocation(tech.bouncie_imei, point);

  // Also keep tech_status fresh so the dispatch board's left-pane
  // roster + map markers update in real-time. pingTechLocation
  // preserves semantic statuses (en_route / on_site / wrapping_up)
  // so an admin's flip won't get clobbered by the next Bouncie
  // ping a minute later — see services/tech-status.js header.
  // Wrapped in catch so a tech_status failure doesn't kill the
  // log-mark-processed update below; the GPS history in
  // vehicle_locations is already committed at this point and is
  // the system of record for the customer-facing track map.
  try {
    if (borrowedPosition) return await readTechStatus(tech.id, { requireBouncieImei: tech.bouncie_imei });
    return await pingTechLocation({
      tech_id: tech.id,
      lat: point.lat,
      lng: point.lng,
      ignition: point.ignition,
      speed_mph: point.speed_mph,
      reported_at: point.reported_at,
      // Same compare-and-write guard as the Bouncie API fallback (round-37 P2): the
      // tech was resolved by this IMEI at the top of the request; drop the point if
      // the mapping moved meanwhile.
      requireBouncieImei: tech.bouncie_imei,
    });
  } catch (err) {
    logger.error(`[webhooks-bouncie] ${borrowedPosition ? 'readTechStatus' : 'pingTechLocation'} failed: ${err.message}`);
    return null;
  }
}


async function handleTrackedPoint({ tech, eventType, payload, point, logId, verified }) {
  const techStatus = await recordPoint({ tech, point });

  let arrival = null;
  try {
    arrival = await gpsArrivalDetector.maybeMarkArrivedFromGps({ techStatus, point });
  } catch (err) {
    logger.error(`[webhooks-bouncie] gps arrival detector failed: ${err.message}`);
  }

  // Paid time starts when the truck parks (owner 2026-12-29): an arrival the late sample confirms is
  // clocked at the engine-off time, never at the sample's, and only on a verified engine-off.
  let clockIn = { point, arrival, verified };
  if (!arrival?.arrivalMarked) {
    const delayed = await maybeReconcileDelayedEngineOff({
      tech, eventType, payload, point, techStatus, arrival,
    });
    if (delayed) clockIn = { ...delayed, verified: verified && delayed.verified };
  }

  // Truck clock-in (GATE_TRUCK_CLOCK_IN; off = returns at once). After the
  // detector so it can read whether this very point marked an arrival. Own
  // try/catch: a failure here never changes the detector's work or the 200.
  try {
    await truckClockIn.maybeClockInFromTruck({
      tech, eventType, logId, payload, ...clockIn,
    });
  } catch (err) {
    logger.error(`[webhooks-bouncie] truck clock-in failed: ${err.message}`);
  }
  // "Finish Dana P.?" when the truck left an open stop. Never waited for: a push must not hold up the truck's next event.
  void truckLeftStop.noteTruckPosition({ tech, techStatus, point });
}

// `verified`: the receiver matched the webhook secret under the enforce verification mode (log and
// disabled modes accept unmatched requests). Passed to truck clock-in and to the spoken alerts; nothing else reads it.
// What Waves says in the glasses now that the engine is off (services/spoken-alerts.js, its own push to the
// technician's iPhone). Runs with or without a usable position. Never waited for, and a failure never reaches the event.
function noteEngineOffForSpeech(event) {
  void Promise.resolve()
    .then(() => require('../services/spoken-alerts').noteEngineOff(event))
    .catch((err) => logger.warn(`[webhooks-bouncie] spoken alert note failed (${err.code || err.name || 'error'})`));
}

async function processTrackingEvent({ logId, eventType, payload, verified = false }) {
  try {
    const normalizedEventType = normalizeEventType(eventType);
    const imei = extractImei(payload);
    // Before the technician lookup: a vehicle nobody is assigned to can have its light on too. Never waited for.
    if (verified) {
      void checkEngineAlert.noteCheckEngineLight({ eventType: normalizedEventType, payload });
      void fuelReadings.noteFuelAtTripEnd({ eventType: normalizedEventType, payload });
    }
    const tech = await resolveTechnician(imei);
    if (!tech) {
      logger.warn(`[webhooks-bouncie] unknown IMEI ${imei || '(missing)'} for event ${normalizedEventType}`);
      if (logId) {
        await db('bouncie_webhook_log')
          .where('id', logId)
          .update({ processed: true, error: `unknown IMEI ${imei || '(missing)'}` })
          .catch(() => {});
      }
      return;
    }

    let point = null;
    if (normalizedEventType === 'trip-metrics') {
      const metricsEvent = normalizeTripMetricsPayload(payload, tech.bouncie_imei);
      if (metricsEvent) await mileageService.processTripWebhook(metricsEvent);
    } else {
      point = pointFromPayload(payload, normalizedEventType);
    }

    if (isEngineOffArrivalEvent(normalizedEventType)) {
      point = await engineOffArrivalPoint({ tech, payload, ownPoint: point });
    }

    if (point) {
      await handleTrackedPoint({ tech, eventType: normalizedEventType, payload, point, logId, verified });
    }
    if (isEngineOffArrivalEvent(normalizedEventType)) noteEngineOffForSpeech({ tech, payload, point, verified });

    if (logId) {
      await db('bouncie_webhook_log')
        .where('id', logId)
        .update({ processed: true })
        .catch(() => {});
    }
  } catch (err) {
    logger.error(`[webhooks-bouncie] processing error: ${err.message}`);
    if (logId) {
      await db('bouncie_webhook_log')
        .where('id', logId)
        .update({ error: err.message })
        .catch(() => {});
    }
  }
}

// ---------- routes ----------

// GET /api/webhooks/bouncie/ping  (header: Authorization or X-Bouncie-Authorization)
// Header-only on purpose: query strings leak into Railway access logs and
// any upstream proxy logs, so the secret can't ride in the URL.
router.get('/ping', (req, res) => {
  const verify = inspectBouncieWebhook(req);
  if (!verify.accepted || !verify.matched) {
    return res.status(401).json({ ok: false });
  }
  res.json({ ok: true, timestamp: new Date().toISOString() });
});

// POST /api/webhooks/bouncie
router.post('/', async (req, res) => {
  const verify = inspectBouncieWebhook(req);
  if (!verify.accepted) {
    logger.warn(`[webhooks-bouncie] secret ${verify.reason} — rejected (${verify.mode})`);
    return res.status(401).json({ ok: false });
  }
  if (!verify.matched) {
    logger.warn(`[webhooks-bouncie] secret ${verify.reason} — accepted (${verify.mode})`);
  }

  const payload = req.body || {};
  const eventType = eventTypeFromPayload(payload);
  const imei = extractImei(payload);
  const dedupeKey = webhookDedupeKey(payload, eventType, 'bouncie-live-tracking');

  let logId = null;
  let duplicate = false;
  try {
    const [row] = await db('bouncie_webhook_log')
      .insert({
        event_type: eventType,
        vehicle_imei: imei,
        payload: stringifyBounciePayload(payload),
        dedupe_key: dedupeKey,
        processed: false,
        webhook_verified: Boolean(verify.verifiedEnforced),
      })
      .onConflict('dedupe_key')
      .ignore()
      .returning('id');
    duplicate = !row;
    logId = row && (row.id || row);
  } catch (logErr) {
    logger.error(`[webhooks-bouncie] failed to log event: ${logErr.message}`);
  }

  logger.info(
    `[webhooks-bouncie] accepted ${eventType} imei=${imei || '(missing)'} key=${verify.from || 'none'}`
  );

  // Answer fast; process in the background so Bouncie never sees a slow 2xx.
  res.status(200).json({ ok: true });

  const verified = verify.matched === true && verify.mode === 'enforce';
  if (duplicate) {
    logger.info(`[webhooks-bouncie] duplicate ${eventType} imei=${imei || '(missing)'} skipped`);
    // Safe to repeat (it reads the log, rings once): a redelivery raises a bell that failed the first time.
    if (verified) void checkEngineAlert.noteCheckEngineLight({ eventType, payload });
    return;
  }

  enqueueTrackingEvent(imei, () => processTrackingEvent({
    logId,
    eventType,
    payload,
    verified,
  }).catch((err) => {
    logger.error(`[webhooks-bouncie] setImmediate error: ${err.message}`);
  }));
});

module.exports = router;

router._test = {
  normalizeTripMetricsPayload,
  normalizeLocationReportedAt,
  engineOffPoint,
  enqueueTrackingEvent,
  processTrackingEvent,
  upsertLocation,
};
