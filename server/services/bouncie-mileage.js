/**
 * Bouncie Enhanced Mileage Service
 *
 * Trip classification, job matching, daily/monthly summaries,
 * IRS mileage reporting, and dashboard analytics.
 *
 * This is a standalone service — does NOT modify existing bouncie.js.
 */

const db = require('../models/db');
const logger = require('./logger');
const { etDateString, etParts, addETDays, dateOnlyString, parseETDateTime } = require('../utils/datetime-et');
const { firstPresent, num } = require('./bouncie-payload');
const { isInternalTestContact } = require('./internal-test-customers');

// Classification method tokens (must stay <= 20 chars for mileage_log.classification_method varchar(20)).
const AUTO_JOB_MATCH_METHOD = 'auto_job_match';
const AUTO_JOB_RETURN_METHOD = 'auto_job_return';
const ALL_BUSINESS_METHOD = 'auto_all_business';
const RATE_PENDING_JOB_METHOD = 'rate_pending_job';
const AUTO_REVERTED_METHOD = 'auto_reverted';
const JOB_RETURN_LOOKBACK_DAYS = 45;
const PROTECTED_CLASSIFICATION_METHODS = Object.freeze(['manual', 'manual_review', AUTO_REVERTED_METHOD]);
const WORKED_JOB_STATUSES = Object.freeze(['completed', 'on_site', 'en_route']);

// ─── Helpers ─────────────────────────────────────────────────────

/**
 * Haversine distance in meters between two lat/lng points
 */
function haversineMeters(lat1, lng1, lat2, lng2) {
  const R = 6371000; // earth radius in meters
  const toRad = (deg) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) *
    Math.sin(dLng / 2) * Math.sin(dLng / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
}

/**
 * IRS standard business mileage rate, DATE-effective. The IRS normally sets
 * ONE rate per calendar year, but occasionally revises it mid-year when fuel
 * prices spike (2011, 2022, and again 2026) — the date-effective table exists
 * to model those splits authoritatively rather than assume a single annual
 * rate. Accepts a 'YYYY-MM-DD' string or Date (per-trip money paths MUST pass
 * the trip date); a bare year number resolves at that year's OPENING rate and
 * is reserved for year-granularity report displays.
 *
 * 2026 IS a mid-year split: 72.5¢ Jan 1–Jun 30 (Notice 2026-10), then 76¢
 * from Jul 1 (Announcement 2026-11, IRB 2026-29, effective 2026-07-01 due to
 * fuel-price increases — supersedes Notice 2026-10 for H2). Verified verbatim
 * against irs.gov/irb/2026-29_irb. Verify each rate against a real IRS notice
 * before adding it; per-trip money paths resolve the rate at the trip date so
 * H1 and H2 trips carry the correct figure.
 */
const IRS_MILEAGE_RATE_TABLE = [
  { from: '2024-01-01', rate: 0.67 },  // Notice 2024-08
  { from: '2025-01-01', rate: 0.70 },  // Notice 2025-05
  { from: '2026-01-01', rate: 0.725 }, // Notice 2026-10
  { from: '2026-07-01', rate: 0.76 },  // Announcement 2026-11 (IRB 2026-29)
];
// The table is authoritative only within [FROM, THROUGH]. The final entry is
// effective FROM its date but NOT forever — the IRS sets a new rate yearly, so
// a date past the horizon has no verified rate; and dates before the first
// entry belong to years with their own (uncarried) rates. FAIL CLOSED (rate 0)
// on BOTH ends rather than silently reusing an adjacent year's rate. Extend the
// table and bump these when adding a verified IRS rate.
const IRS_RATE_COVERED_FROM = '2024-01-01';
const IRS_RATE_COVERED_THROUGH = '2026-12-31';

function getIrsRate(tripDate) {
  let dstr;
  if (typeof tripDate === 'number') {
    dstr = `${tripDate}-01-01`;
  } else if (tripDate instanceof Date) {
    // ET calendar day, NOT the server's local (UTC on Railway) day — an
    // instant near midnight would otherwise land on the wrong date and, at a
    // mid-year rate boundary like 2026-07-01, pick the wrong rate.
    dstr = etDateString(tripDate);
  } else {
    dstr = String(tripDate || '').slice(0, 10);
  }
  // Outside the verified window (either end) → 0 (fail closed). A visible run
  // of $0 deductions signals "add the IRS rate", never a silently-wrong figure.
  if (dstr < IRS_RATE_COVERED_FROM || dstr > IRS_RATE_COVERED_THROUGH) {
    logger.warn(`[bouncie-mileage] no verified IRS mileage rate for ${dstr} (outside ${IRS_RATE_COVERED_FROM}..${IRS_RATE_COVERED_THROUGH}) — returning 0; add the published rate`);
    return 0;
  }
  let rate = IRS_MILEAGE_RATE_TABLE[0].rate;
  for (const entry of IRS_MILEAGE_RATE_TABLE) {
    if (entry.from <= dstr) rate = entry.rate;
    else break;
  }
  return rate;
}

function tripDateForBouncieStart(startTime) {
  return startTime ? etDateString(new Date(startTime)) : etDateString();
}

function locationLat(location) {
  return num(firstPresent(location?.lat, location?.latitude));
}

function locationLng(location) {
  return num(firstPresent(location?.lon, location?.lng, location?.longitude));
}

function tripDistanceMiles(trip) {
  const explicitMiles = num(firstPresent(
    trip.distanceMiles,
    trip.distance_miles,
    trip.tripDistance,
    trip.metrics?.tripDistance,
    trip.miles
  ));
  if (explicitMiles != null) return parseFloat(explicitMiles.toFixed(2));

  const meters = num(firstPresent(trip.distanceMeters, trip.distance_meters, trip.distance));
  return meters != null ? parseFloat((meters / 1609.344).toFixed(2)) : 0;
}

function tripDurationSeconds(trip) {
  const seconds = num(firstPresent(
    trip.durationSeconds,
    trip.duration_seconds,
    trip.duration,
    trip.tripTime,
    trip.metrics?.tripTime
  ));
  if (seconds != null) return seconds;
  const minutes = num(firstPresent(trip.durationMinutes, trip.duration_minutes));
  return minutes != null ? minutes * 60 : 0;
}

function speedMph(value) {
  const parsed = num(value);
  return parsed != null ? parseFloat(parsed.toFixed(1)) : null;
}

function stableFallbackTripId(imei, trip, tripDate, distanceMiles, durationSeconds) {
  const start = firstPresent(trip.startTime, trip.start_time, trip.startedAt, trip.started_at);
  const end = firstPresent(trip.endTime, trip.end_time, trip.endedAt, trip.ended_at);
  return [
    imei || 'unknown-imei',
    start || end || tripDate,
    distanceMiles,
    Math.round(durationSeconds || 0),
  ].join('-');
}

function timeStringToMinutes(value) {
  if (!value) return null;
  const [hours, minutes] = String(value).split(':').map((part) => parseInt(part, 10));
  if (!Number.isFinite(hours) || !Number.isFinite(minutes)) return null;
  return hours * 60 + minutes;
}

function windowDistanceMinutes(service, eventTime) {
  if (!eventTime || !service.window_start || !service.window_end) return 0;
  const parts = etParts(new Date(eventTime));
  const eventMinutes = parts.hour * 60 + parts.minute;
  const start = timeStringToMinutes(service.window_start);
  const end = timeStringToMinutes(service.window_end);
  if (start == null || end == null) return 0;
  if (eventMinutes >= start && eventMinutes <= end) return 0;
  return eventMinutes < start ? start - eventMinutes : eventMinutes - end;
}

// ─── Trip-to-Job Matching ────────────────────────────────────────

/**
 * Find the closest scheduled service / customer within 200m of trip endpoint
 * @param {number} endLat
 * @param {number} endLng
 * @param {string} tripDate - YYYY-MM-DD
 * @returns {{ customer_id, job_id, customer_name, distance_m } | null}
 */
function isTestServiceContact(svc) {
  return isInternalTestContact({
    customerId: svc.customer_id,
    firstName: svc.first_name,
    lastName: svc.last_name,
    email: svc.email,
    phone: svc.phone,
  });
}

function pickBestJobMatch(services, endLat, endLng, eventTime) {
  let best = null;
  let bestScore = Infinity;
  for (const svc of services) {
    if (isTestServiceContact(svc)) continue;
    const dist = haversineMeters(endLat, endLng, parseFloat(svc.latitude), parseFloat(svc.longitude));
    const timeDistance = windowDistanceMinutes(svc, eventTime);
    if (timeDistance > 240 || dist >= 200) continue;
    const score = dist + timeDistance * 2;
    if (score >= bestScore) continue;
    bestScore = score;
    best = {
      customer_id: svc.customer_id,
      job_id: svc.job_id,
      technician_id: svc.technician_id,
      customer_name: `${svc.first_name || ''} ${svc.last_name || ''}`.trim(),
      distance_m: Math.round(dist),
    };
  }
  return best;
}

async function matchTripToJob(endLat, endLng, tripDate, options = {}) {
  if (!endLat || !endLng) return null;
  const { technicianId = null, eventTime = null, conn = db } = options;

  try {
    const loadServices = async (scopeToTech) => {
      let query = conn('scheduled_services as ss')
        .join('customers as c', 'ss.customer_id', 'c.id')
        .where('ss.scheduled_date', tripDate)
        .whereIn('ss.status', WORKED_JOB_STATUSES)
        .whereNotNull('c.latitude')
        .whereNotNull('c.longitude')
        .select(
          'ss.id as job_id',
          'ss.customer_id',
          'ss.technician_id',
          'ss.window_start',
          'ss.window_end',
          'ss.status',
          'c.first_name',
          'c.last_name',
          'c.email',
          'c.phone',
          'c.latitude',
          'c.longitude'
        );
      if (scopeToTech && technicianId) query = query.where('ss.technician_id', technicianId);
      return query;
    };

    let services = await loadServices(true);
    if (!services.length && technicianId) {
      services = await loadServices(false);
    }

    return pickBestJobMatch(services, endLat, endLng, eventTime);
  } catch (err) {
    logger.error(`[bouncie-mileage] matchTripToJob error: ${err.message}`);
    return null;
  }
}

/**
 * Pure classification patch for a worked-job match (owner 2026-12-18 "miles rec").
 * - Personal geo-fence matches stay personal ($0).
 * - Dates past the verified IRS rate horizon fail closed as rate_pending_job ($0)
 *   so they never freeze at $0 business and self-heal once the rate is added.
 * - Verified dates auto-tag as business under 'auto_job_match' (1-step reversible).
 */
function buildJobMatchClassification({ distanceMiles, tripDate, jobMatch, currentPurpose }) {
  if (!jobMatch || currentPurpose === 'personal') return null;
  const tripDay = dateOnlyString(tripDate);
  const irsRate = getIrsRate(tripDay);
  const distSuffix = jobMatch.distance_m != null ? ` (${jobMatch.distance_m}m)` : '';
  const label = `${jobMatch.customer_name || 'customer'}${distSuffix}`;
  if (!(irsRate > 0)) {
    return {
      is_business: false,
      purpose: 'unclassified',
      method: RATE_PENDING_JOB_METHOD,
      irs_rate: 0,
      deduction_amount: 0,
      notes: `Job matched — ${label}. Awaiting verified IRS mileage rate.`,
    };
  }
  const miles = Math.max(0, Number(distanceMiles) || 0);
  return {
    is_business: true,
    purpose: 'business',
    method: AUTO_JOB_MATCH_METHOD,
    irs_rate: irsRate,
    deduction_amount: parseFloat((miles * irsRate).toFixed(2)),
    notes: `Auto business — job match: ${label}. Reversible.`,
  };
}

// ─── Trip Classification ─────────────────────────────────────────

/**
 * Classify a trip as business or personal based on geo-fences.
 *
 * Logic:
 * - If start OR end is within a 'personal' geo-fence → personal
 * - If start OR end is within a 'business' or 'supplier' fence → business
 * - Default: unclassified/non-business until a job or business fence matches
 *
 * @returns {{ is_business: boolean, purpose: string, method: string, notes: string }}
 *   purpose is the canonical state the row is written with: 'personal' for a
 *   personal-fence match (operator-configured, definitive), else 'unclassified'
 *   (business/suggested/needs-review all await operator confirmation at $0).
 */
async function classifyTrip(startLat, startLng, endLat, endLng) {
  const defaultResult = { is_business: false, purpose: 'unclassified', method: 'needs_review', notes: 'Unclassified: no job or business/personal fence match' };

  if (!startLat || !startLng || !endLat || !endLng) {
    return { is_business: false, purpose: 'unclassified', method: 'needs_review', notes: 'Unclassified: missing start/end coordinates' };
  }

  try {
    const fences = await db('geo_fences').where('is_active', true);

    for (const fence of fences) {
      const fLat = parseFloat(fence.lat);
      const fLng = parseFloat(fence.lng);
      const radius = fence.radius_meters || 200;

      const startDist = haversineMeters(startLat, startLng, fLat, fLng);
      const endDist = haversineMeters(endLat, endLng, fLat, fLng);
      const startInside = startDist <= radius;
      const endInside = endDist <= radius;

      if ((startInside || endInside) && fence.fence_type === 'personal') {
        return {
          is_business: false,
          purpose: 'personal', // definitive — operator-configured personal fence
          method: 'auto',
          notes: `Personal: matched geo-fence "${fence.name}" (${fence.fence_type})`,
        };
      }
    }

    // Check for business/supplier fences
    for (const fence of fences) {
      const fLat = parseFloat(fence.lat);
      const fLng = parseFloat(fence.lng);
      const radius = fence.radius_meters || 200;

      const startDist = haversineMeters(startLat, startLng, fLat, fLng);
      const endDist = haversineMeters(endLat, endLng, fLat, fLng);

      if ((startDist <= radius || endDist <= radius) &&
          (fence.fence_type === 'business' || fence.fence_type === 'supplier' || fence.fence_type === 'customer_zone')) {
        // SUGGEST, don't auto-deduct. Under the manual-review policy every
        // synced trip stays unclassified at $0 until an operator confirms it —
        // a geo-fence proximity match is a hint, not substantiation, so it
        // must not set is_business/deduction on its own (same rule as job
        // matches). Personal fences above stay non-business ($0 either way).
        return {
          is_business: false,
          purpose: 'unclassified', // suggestion only — awaits operator confirm
          method: 'geo_fence_suggested',
          notes: `Suggested business — geo-fence "${fence.name}" (${fence.fence_type}). Confirm in Tax Center.`,
        };
      }
    }

    return defaultResult;
  } catch (err) {
    logger.error(`[bouncie-mileage] classifyTrip error: ${err.message}`);
    return { ...defaultResult, fenceCheckFailed: true };
  }
}

// ─── Webhook Trip Processing ─────────────────────────────────────

// The truck a Bouncie tracker rides in: the row carrying the tracker's number, else the truck of
// the technician the tracker is set up for.
async function vehicleForTracker(imei) {
  const technician = imei
    ? await db('technicians').where({ bouncie_imei: String(imei) }).first('id', 'name', 'vehicle_name')
    : null;
  const equipment = await db('equipment')
    .where('vin', imei)
    .orWhere('serial_number', imei)
    .first();
  const assignedVehicle = equipment || (technician
    ? await db('equipment')
      .where({ assigned_to: technician.id, category: 'vehicle' })
      .whereNotIn('status', ['retired', 'sold', 'lost'])
      .first()
    : null);
  return { technician, assignedVehicle };
}

// The truck whose odometer a tracker reads: the row with the tracker's VIN, else vehicleForTracker's
// answer. A row carrying some other VIN is a different truck, so it is no match.
async function truckForOdometer({ imei, vin }) {
  const trackerVin = String(vin || '').toUpperCase();
  const byVin = trackerVin
    ? await db('equipment').where({ category: 'vehicle' }).whereRaw('upper(vin) = ?', [trackerVin]).first('id', 'name')
    : null;
  if (byVin) return byVin;
  // Without a tracker number the lookup below would match any row whose serial number is blank.
  if (!imei) return null;
  const { assignedVehicle } = await vehicleForTracker(imei);
  const rowVin = String(assignedVehicle?.vin || '').toUpperCase();
  const otherTruck = trackerVin && rowVin && ![trackerVin, String(imei).toUpperCase()].includes(rowVin);
  return otherTruck ? null : assignedVehicle;
}

// The odometer the dash shows, from the tracker's newest trip end; null when it never sent one. Each trip end arrives twice:
// the copy with a trip number matched the dash on 2026-12-26 (33,408.6 against 33,408.5), the copy without read 27,139.
async function dashMiles({ imei, vin }) {
  const row = await db('bouncie_webhook_log')
    .where({ event_type: 'trip-end', vehicle_imei: String(imei), webhook_verified: true })
    .whereRaw("payload->'end'->>'tripNumber' IS NOT NULL AND UPPER(payload->>'vin') = ?", [String(vin || '').toUpperCase()])
    // By the trip's own end time (UTC text): a late delivery is not the newest trip.
    .orderByRaw("payload->'end'->>'timestamp' COLLATE \"C\" DESC NULLS LAST, id DESC")
    .first(db.raw("payload->'end'->>'odometer' as odometer"));
  return Number(row?.odometer) || null;
}

/**
 * Save each tracker's odometer as its truck's miles. The tracker wins over a typed number.
 * The reading is the dash's (dashMiles) or the vehicle list's, whichever is higher: the list ran about 340 miles low on
 * 2026-12-26, and is all there is for a tracker with no trip end yet.
 * Two trackers that lead to one truck save nothing: either could be the wrong one.
 * updated_at stays put: it is the version an open Edit form is checked against.
 *
 * @param {Array} vehicles - from bouncie.getVehicles()
 */
async function saveTruckMiles(vehicles) {
  try {
    const readings = [];
    for (const vehicle of vehicles) {
      if (!vehicle.imei) continue;
      const miles = Math.floor(Math.max(Number(vehicle.odometer) || 0, await dashMiles(vehicle) || 0));
      if (!(miles > 0)) continue;
      readings.push({ miles, truckId: (await truckForOdometer(vehicle))?.id });
    }
    for (const { miles, truckId } of readings) {
      if (truckId && readings.filter((r) => r.truckId === truckId).length === 1) {
        await db('equipment').where({ id: truckId }).update({ current_miles: miles });
      } else {
        logger.warn('[bouncie-mileage] a tracker does not lead to one truck on the Equipment page; its miles were not saved');
      }
    }
  } catch (err) {
    logger.error(`[bouncie-mileage] saveTruckMiles failed: ${err.message}`);
  }
}

/**
 * Process a Bouncie tripCompleted webhook event.
 * Classifies the trip, matches to a job, and inserts into mileage_log.
 *
 * @param {object} event - Bouncie webhook payload
 */
async function processTripWebhook(event) {
  try {
    const trip = event.data || event;
    const imei = event.imei || trip.imei || trip.vehicleId || '';

    const startLat = firstPresent(locationLat(trip.startLocation), trip.startLat);
    const startLng = firstPresent(locationLng(trip.startLocation), trip.startLng);
    const endLat = firstPresent(locationLat(trip.endLocation), trip.endLat);
    const endLng = firstPresent(locationLng(trip.endLocation), trip.endLng);

    const distanceMiles = tripDistanceMiles(trip);
    const durationSeconds = tripDurationSeconds(trip);
    const durationMinutes = Math.round(durationSeconds / 60);

    const startTime = firstPresent(trip.startTime, trip.start_time, trip.startedAt, trip.started_at);
    const tripDate = tripDateForBouncieStart(startTime || trip.endTime || trip.end_time);

    const tripId = trip.transactionId || trip.transaction_id || trip.tripId || trip.trip_id || trip.id ||
      stableFallbackTripId(imei, trip, tripDate, distanceMiles, durationSeconds);

    // Dedup check
    const existing = await db('mileage_log').where('bouncie_trip_id', tripId).first();
    if (existing) {
      logger.info(`[bouncie-mileage] Trip ${tripId} already exists, skipping`);
      return existing;
    }

    const { technician, assignedVehicle } = await vehicleForTracker(imei);

    // Classify trip
    const classification = await classifyTrip(startLat, startLng, endLat, endLng);

    // Match and auto-tag only after complete coordinates passed personal-fence checks;
    // partial-coordinate or fence-error trips defer to the 1 AM backfill + auto-match cron.
    const { irsRate, deductionAmount, jobMatch } = await resolveWebhookJobClassification(classification, {
      startLat,
      startLng,
      endLat,
      endLng,
      distanceMiles,
      tripDate,
      technicianId: technician?.id,
      eventTime: firstPresent(trip.endTime, trip.end_time, trip.endedAt, trip.ended_at, startTime),
    });

    const startAddr = trip.startLocation?.address ||
      (startLat && startLng ? `${startLat}, ${startLng}` : 'Unknown');
    const endAddr = trip.endLocation?.address ||
      (endLat && endLng ? `${endLat}, ${endLng}` : 'Unknown');

    // Count existing trips for today to set sequence
    const tripCount = await db('mileage_log')
      .where('vehicle_id', imei)
      .where('trip_date', tripDate)
      .count('id as cnt')
      .first();
    const sequence = (parseInt(tripCount.cnt) || 0) + 1;
    const reportedAvgSpeed = speedMph(firstPresent(trip.averageSpeed, trip.averageDriveSpeed, trip.avgSpeed));
    const calculatedAvgSpeed = (distanceMiles && durationMinutes)
      ? speedMph(distanceMiles / (durationMinutes / 60))
      : null;

    const [inserted] = await db('mileage_log')
      .insert({
        vehicle_id: imei,
        vehicle_name: assignedVehicle ? assignedVehicle.name : (trip.nickName || technician?.vehicle_name || imei),
        trip_date: tripDate,
        start_address: startAddr,
        end_address: endAddr,
        distance_miles: distanceMiles,
        duration_minutes: durationMinutes,
        // Canonical purpose from classifyTrip: 'personal' for a personal-fence
        // match (definitive), else 'unclassified'. A business classification
        // is never auto-set (suggestion-only), so is_business here is false.
        purpose: classification.purpose || (classification.is_business ? 'business' : 'unclassified'),
        irs_rate: irsRate,
        deduction_amount: deductionAmount,
        bouncie_trip_id: tripId,
        source: 'bouncie',
        equipment_id: assignedVehicle ? assignedVehicle.id : null,
        customer_id: jobMatch ? jobMatch.customer_id : null,
        job_id: jobMatch ? jobMatch.job_id : null,
        technician_id: technician ? technician.id : jobMatch?.technician_id || null,
        start_lat: startLat,
        start_lng: startLng,
        end_lat: endLat,
        end_lng: endLng,
        start_odometer: firstPresent(trip.startOdometer, trip.start_odometer) || null,
        end_odometer: firstPresent(trip.endOdometer, trip.end_odometer) || null,
        max_speed_mph: firstPresent(trip.maxSpeed, trip.max_speed_mph) ? Math.round(firstPresent(trip.maxSpeed, trip.max_speed_mph)) : null,
        avg_speed_mph: reportedAvgSpeed ?? calculatedAvgSpeed,
        hard_brakes: firstPresent(trip.hardBrakes, trip.hardBrakingCounts, trip.hardBrakingCount) || 0,
        hard_accels: firstPresent(trip.hardAccelerations, trip.hardAccelerationCounts, trip.hardAccelerationCount, trip.hardAccels) || 0,
        idle_minutes: firstPresent(trip.idleTime, trip.totalIdlingTime, trip.totalIdleDuration)
          ? Math.round(firstPresent(trip.idleTime, trip.totalIdlingTime, trip.totalIdleDuration) / 60)
          : 0,
        fuel_consumed_gal: trip.fuelConsumed || null,
        fuel_economy_mpg: (trip.fuelConsumed && trip.fuelConsumed > 0)
          ? parseFloat((distanceMiles / trip.fuelConsumed).toFixed(1))
          : null,
        is_business: classification.is_business,
        classification_method: classification.method,
        classification_notes: classification.notes,
        route_date: tripDate,
        trip_sequence: sequence,
      })
      .returning('*');

    const logState = classification.is_business
      ? `business (${classification.method})`
      : (jobMatch ? `unclassified (${classification.method})` : 'unclassified');
    logger.info(`[bouncie-mileage] Processed trip ${tripId}: ${distanceMiles}mi, ${logState}`);

    // Update daily summary
    if (assignedVehicle) {
      await computeDailySummary(assignedVehicle.id, tripDate);
    }

    return inserted;
  } catch (err) {
    logger.error(`[bouncie-mileage] processTripWebhook error: ${err.message}`);
    throw err;
  }
}

// ─── Daily Summary ───────────────────────────────────────────────

/**
 * Compute (or recompute) the daily summary for a vehicle on a given date.
 * Aggregates all trips from mileage_log and upserts into mileage_daily_summary.
 *
 * @param {string} equipmentId - UUID
 * @param {string} date - YYYY-MM-DD
 */
async function computeDailySummary(equipmentId, date) {
  try {
    const trips = await db('mileage_log')
      .where('equipment_id', equipmentId)
      .where('trip_date', date);

    if (trips.length === 0) return null;

    const totalMiles = trips.reduce((sum, t) => sum + parseFloat(t.distance_miles || 0), 0);
    // business vs personal are DISTINCT from unclassified: only an explicit
    // purpose counts, so an unreviewed trip isn't miscounted as personal (which
    // would misstate the business %). total = business + personal + unclassified.
    const businessTrips = trips.filter(t => t.is_business === true);
    const personalTrips = trips.filter(t => t.purpose === 'personal');
    const businessMiles = businessTrips.reduce((sum, t) => sum + parseFloat(t.distance_miles || 0), 0);
    const personalMiles = personalTrips.reduce((sum, t) => sum + parseFloat(t.distance_miles || 0), 0);
    const businessPct = totalMiles > 0 ? parseFloat(((businessMiles / totalMiles) * 100).toFixed(2)) : 100;

    const totalDriveMin = trips.reduce((sum, t) => sum + (t.duration_minutes || 0), 0);
    const totalIdleMin = trips.reduce((sum, t) => sum + (t.idle_minutes || 0), 0);
    const customerStops = trips.filter(t => t.customer_id).length;

    const totalFuel = trips.reduce((sum, t) => sum + parseFloat(t.fuel_consumed_gal || 0), 0);
    const avgMpg = totalFuel > 0 ? parseFloat((totalMiles / totalFuel).toFixed(1)) : null;

    const hardBrakes = trips.reduce((sum, t) => sum + (t.hard_brakes || 0), 0);
    const hardAccels = trips.reduce((sum, t) => sum + (t.hard_accels || 0), 0);
    const maxSpeed = Math.max(...trips.map(t => t.max_speed_mph || 0));

    const odometers = trips.filter(t => t.start_odometer || t.end_odometer);
    const odometerStart = odometers.length > 0
      ? Math.min(...odometers.map(t => t.start_odometer || Infinity))
      : null;
    const odometerEnd = odometers.length > 0
      ? Math.max(...odometers.map(t => t.end_odometer || 0))
      : null;

    const irsRate = getIrsRate(date);
    // SUM the persisted per-trip deductions (each already rounded at its own
    // date-effective rate) rather than recomputing round(businessMiles × rate)
    // — recomputing drifts by cents from the per-trip totals the P&L, IRS
    // report, and backfill all use, so the summary must sum the same values.
    const irsDeduction = parseFloat(
      trips.reduce((sum, t) => sum + parseFloat(t.deduction_amount || 0), 0).toFixed(2),
    );

    // Count completed jobs and revenue for this vehicle's technician on this date
    const equipment = await db('equipment').where('id', equipmentId).first();
    let jobsCompleted = 0;
    let revenueGenerated = 0;

    if (equipment && equipment.assigned_to) {
      const jobs = await db('scheduled_services')
        .where('technician_id', equipment.assigned_to)
        .where('scheduled_date', date)
        .where('status', 'completed');
      jobsCompleted = jobs.length;
      revenueGenerated = jobs.reduce((sum, j) => sum + parseFloat(j.price || 0), 0);
    }

    const summary = {
      equipment_id: equipmentId,
      summary_date: date,
      technician_id: equipment ? equipment.assigned_to : null,
      total_miles: parseFloat(totalMiles.toFixed(2)),
      business_miles: parseFloat(businessMiles.toFixed(2)),
      personal_miles: parseFloat(personalMiles.toFixed(2)),
      business_pct: businessPct,
      trip_count: trips.length,
      total_drive_minutes: totalDriveMin,
      total_idle_minutes: totalIdleMin,
      customer_stops: customerStops,
      fuel_consumed_gal: totalFuel > 0 ? parseFloat(totalFuel.toFixed(3)) : null,
      avg_mpg: avgMpg,
      hard_brakes: hardBrakes,
      hard_accels: hardAccels,
      max_speed_mph: maxSpeed > 0 ? maxSpeed : null,
      odometer_start: odometerStart === Infinity ? null : odometerStart,
      odometer_end: odometerEnd || null,
      irs_rate: irsRate,
      irs_deduction: irsDeduction,
      jobs_completed: jobsCompleted,
      revenue_generated: parseFloat(revenueGenerated.toFixed(2)),
    };

    // Upsert
    const existing = await db('mileage_daily_summary')
      .where({ equipment_id: equipmentId, summary_date: date })
      .first();

    if (existing) {
      await db('mileage_daily_summary')
        .where('id', existing.id)
        .update({ ...summary, updated_at: db.fn.now() });
    } else {
      await db('mileage_daily_summary').insert(summary);
    }

    logger.info(`[bouncie-mileage] Daily summary for ${equipmentId} on ${date}: ${totalMiles.toFixed(1)}mi, ${trips.length} trips`);
    return summary;
  } catch (err) {
    logger.error(`[bouncie-mileage] computeDailySummary error: ${err.message}`);
    throw err;
  }
}

// ─── Monthly Summary ─────────────────────────────────────────────

/**
 * Compute (or recompute) the monthly summary for a vehicle.
 *
 * @param {string} equipmentId - UUID
 * @param {string} monthDate - any date in the month, e.g. '2026-03-01'
 */
async function computeMonthlySummary(equipmentId, monthDate) {
  try {
    const d = new Date(monthDate);
    const monthStart = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-01`;
    const nextMonth = new Date(d.getFullYear(), d.getMonth() + 1, 1);
    const monthEnd = nextMonth.toISOString().split('T')[0];

    const dailies = await db('mileage_daily_summary')
      .where('equipment_id', equipmentId)
      .where('summary_date', '>=', monthStart)
      .where('summary_date', '<', monthEnd)
      .orderBy('summary_date');

    if (dailies.length === 0) return null;

    const totalMiles = dailies.reduce((s, d) => s + parseFloat(d.total_miles || 0), 0);
    const businessMiles = dailies.reduce((s, d) => s + parseFloat(d.business_miles || 0), 0);
    const personalMiles = dailies.reduce((s, d) => s + parseFloat(d.personal_miles || 0), 0);
    const businessPct = totalMiles > 0 ? parseFloat(((businessMiles / totalMiles) * 100).toFixed(2)) : 100;
    const tripCount = dailies.reduce((s, d) => s + (d.trip_count || 0), 0);
    const driveDays = dailies.length;
    const avgDailyMiles = parseFloat((totalMiles / driveDays).toFixed(2));

    const totalFuel = dailies.reduce((s, d) => s + parseFloat(d.fuel_consumed_gal || 0), 0);
    const fuelCostEstimated = parseFloat((totalFuel * 3.50).toFixed(2)); // ~$3.50/gal estimate
    const avgMpg = totalFuel > 0 ? parseFloat((totalMiles / totalFuel).toFixed(1)) : null;

    const irsRate = getIrsRate(monthStart);
    // Sum the daily deductions (which themselves sum persisted per-trip
    // values) rather than recomputing businessMiles × rate — keeps the monthly
    // figure equal to the P&L/CSV to the cent and correct across a mid-year
    // rate change within the month.
    const irsDeduction = parseFloat(
      dailies.reduce((s, d) => s + parseFloat(d.irs_deduction || 0), 0).toFixed(2),
    );

    const hardBrakesTotal = dailies.reduce((s, d) => s + (d.hard_brakes || 0), 0);
    const hardAccelsTotal = dailies.reduce((s, d) => s + (d.hard_accels || 0), 0);

    // Driving score: start at 100, deduct for hard events
    // -2 per hard brake, -1 per hard accel, capped to [0, 100]
    const eventPenalty = (hardBrakesTotal * 2) + (hardAccelsTotal * 1);
    const rawScore = 100 - Math.min(eventPenalty, 100);
    const drivingScore = Math.max(0, Math.min(100, rawScore));

    const summary = {
      equipment_id: equipmentId,
      summary_month: monthStart,
      total_miles: parseFloat(totalMiles.toFixed(2)),
      business_miles: parseFloat(businessMiles.toFixed(2)),
      personal_miles: parseFloat(personalMiles.toFixed(2)),
      business_pct: businessPct,
      trip_count: tripCount,
      drive_days: driveDays,
      avg_daily_miles: avgDailyMiles,
      fuel_consumed_gal: totalFuel > 0 ? parseFloat(totalFuel.toFixed(3)) : null,
      fuel_cost_estimated: fuelCostEstimated,
      avg_mpg: avgMpg,
      irs_rate: irsRate,
      irs_deduction: irsDeduction,
      hard_brakes_total: hardBrakesTotal,
      hard_accels_total: hardAccelsTotal,
      driving_score: drivingScore,
    };

    // Upsert
    const existing = await db('mileage_monthly_summary')
      .where({ equipment_id: equipmentId, summary_month: monthStart })
      .first();

    if (existing) {
      await db('mileage_monthly_summary')
        .where('id', existing.id)
        .update({ ...summary, updated_at: db.fn.now() });
    } else {
      await db('mileage_monthly_summary').insert(summary);
    }

    logger.info(`[bouncie-mileage] Monthly summary for ${equipmentId} ${monthStart}: ${totalMiles.toFixed(1)}mi, score ${drivingScore}`);
    return summary;
  } catch (err) {
    logger.error(`[bouncie-mileage] computeMonthlySummary error: ${err.message}`);
    throw err;
  }
}

// ─── Dashboard ───────────────────────────────────────────────────

/**
 * Get dashboard stats: today's driving, MTD stats, live vehicle location
 */
/** The "today" figures for one set of mileage_log rows (all vehicles, or one). */
function dayStats(rows) {
  const miles = (list) => list.reduce((s, t) => s + parseFloat(t.distance_miles || 0), 0);
  return {
    total_miles: parseFloat(miles(rows).toFixed(2)),
    business_miles: parseFloat(miles(rows.filter(t => t.is_business)).toFixed(2)),
    trip_count: rows.length,
    drive_minutes: rows.reduce((s, t) => s + (t.duration_minutes || 0), 0),
    idle_minutes: rows.reduce((s, t) => s + (t.idle_minutes || 0), 0),
    customer_stops: rows.filter(t => t.customer_id).length,
    irs_deduction: parseFloat(rows.reduce((s, t) => s + parseFloat(t.deduction_amount || 0), 0).toFixed(2)),
  };
}

/** The month-to-date figures for one set of mileage_log rows (all vehicles, or one). */
function monthStats(rows) {
  const miles = (list) => list.reduce((s, t) => s + parseFloat(t.distance_miles || 0), 0);
  const totalMiles = miles(rows);
  const uniqueDays = new Set(rows.map(t => t.trip_date)).size;
  return {
    total_miles: parseFloat(totalMiles.toFixed(2)),
    business_miles: parseFloat(miles(rows.filter(t => t.is_business)).toFixed(2)),
    trip_count: rows.length,
    irs_deduction: parseFloat(rows.reduce((s, t) => s + parseFloat(t.deduction_amount || 0), 0).toFixed(2)),
    fuel_consumed_gal: parseFloat(rows.reduce((s, t) => s + parseFloat(t.fuel_consumed_gal || 0), 0).toFixed(3)),
    drive_days: uniqueDays,
    avg_daily_miles: uniqueDays > 0 ? parseFloat((totalMiles / uniqueDays).toFixed(1)) : 0,
  };
}

/**
 * Technician name by Bouncie device: technicians.bouncie_imei is the link.
 * @returns {Promise<Map<string, string>>} IMEI -> technician name
 */
async function technicianNamesByImei() {
  const rows = await db('technicians').whereNotNull('bouncie_imei').select('name', 'bouncie_imei');
  const names = new Map();
  for (const r of rows) {
    const imei = String(r.bouncie_imei).trim();
    if (imei && !names.has(imei)) names.set(imei, r.name);
  }
  return names;
}

async function getDashboard() {
  try {
    const today = etDateString();
    const monthStart = today.slice(0, 7) + '-01';

    // Today's trips
    const todayTrips = await db('mileage_log').where('trip_date', today);

    // MTD
    const mtdTrips = await db('mileage_log')
      .where('trip_date', '>=', monthStart)
      .where('trip_date', '<=', today);

    // Live vehicle (try loading existing bouncie service)
    let liveVehicles = [];
    try {
      const bouncieService = require('./bouncie');
      const svc = bouncieService.default || bouncieService;
      const instance = typeof svc === 'function' ? new svc() : svc;
      if (instance && typeof instance.getVehicles === 'function') {
        liveVehicles = await instance.getVehicles();
      }
    } catch (_) {
      // bouncie service may not be available
    }

    const result = {
      today: { date: today, ...dayStats(todayTrips) },
      mtd: { month: monthStart, ...monthStats(mtdTrips) },
      live_vehicle: liveVehicles[0] || null,
    };

    // Split the SAME two reads by device; no query per vehicle.
    const byVehicle = new Map();
    const group = (id, name) => {
      if (!byVehicle.has(id)) byVehicle.set(id, { name: name || id, today: [], mtd: [] });
      return byVehicle.get(id);
    };
    for (const t of mtdTrips) group(String(t.vehicle_id ?? ''), t.vehicle_name).mtd.push(t);
    for (const t of todayTrips) group(String(t.vehicle_id ?? ''), t.vehicle_name).today.push(t);
    const technicians = await technicianNamesByImei();
    result.vehicles = [...byVehicle].map(([id, g]) => ({
      vehicle_id: id,
      vehicle_name: g.name,
      technician: technicians.get(id) || null,
      today: { date: today, ...dayStats(g.today) },
      mtd: { month: monthStart, ...monthStats(g.mtd) },
    })).sort((a, b) => b.mtd.total_miles - a.mtd.total_miles);
    result.live_vehicles = liveVehicles.map(v => ({ ...v, technician: technicians.get(String(v.imei)) || null }));

    return result;
  } catch (err) {
    logger.error(`[bouncie-mileage] getDashboard error: ${err.message}`);
    throw err;
  }
}

// ─── IRS Report ──────────────────────────────────────────────────

/**
 * Generate IRS mileage report data for a given tax year.
 * Monthly breakdown + YTD totals.
 *
 * @param {number} year
 * @returns {{ year, irs_rate, months: [], ytd: {} }}
 */
async function getIrsReport(year) {
  try {
    const yearStart = `${year}-01-01`;
    const yearEnd = `${year}-12-31`;

    const trips = await db('mileage_log')
      .where('trip_date', '>=', yearStart)
      .where('trip_date', '<=', yearEnd)
      .orderBy('trip_date');

    // Group by month
    const monthMap = {};
    for (let m = 1; m <= 12; m++) {
      const key = `${year}-${String(m).padStart(2, '0')}`;
      monthMap[key] = { month: key, total_miles: 0, business_miles: 0, personal_miles: 0, unclassified_miles: 0, trip_count: 0, irs_deduction: 0 };
    }

    let ytdTotal = 0;
    let ytdBusiness = 0;
    let ytdPersonal = 0;
    let ytdUnclassified = 0;
    let ytdTrips = 0;
    let ytdDeduction = 0;

    for (const trip of trips) {
      const tripDate = typeof trip.trip_date === 'string' ? trip.trip_date : trip.trip_date.toISOString().split('T')[0];
      const monthKey = tripDate.slice(0, 7);
      const miles = parseFloat(trip.distance_miles || 0);
      // Canonical business flag — ONLY an explicit is_business=true deducts.
      // The old `is_business !== false` counted UNCLASSIFIED trips (null) as
      // business, overstating the report and disagreeing with exportIrsCsv
      // (which filters is_business=true) and the manual-review policy where
      // unclassified trips carry $0 until an operator confirms them.
      const isBiz = trip.is_business === true;
      // Personal is ONLY an explicit personal classification — an unreviewed
      // (unclassified) trip is neither business nor personal, or the report
      // would falsely show most synced mileage as personal.
      const isPersonal = trip.purpose === 'personal';

      // Use the PERSISTED per-trip deduction (written at the trip-date rate by
      // every classification path and reconciled by the backfill) — the single
      // authoritative value the P&L/CSV also use. Recomputing here would zero
      // pre-2024 trips (getIrsRate fails closed below its table) even though
      // those rows carry valid persisted deductions.
      const tripDeduction = isBiz ? parseFloat(trip.deduction_amount || 0) : 0;

      if (monthMap[monthKey]) {
        monthMap[monthKey].total_miles += miles;
        monthMap[monthKey].trip_count += 1;
        monthMap[monthKey].irs_deduction += tripDeduction;
        if (isBiz) monthMap[monthKey].business_miles += miles;
        else if (isPersonal) monthMap[monthKey].personal_miles += miles;
        else monthMap[monthKey].unclassified_miles += miles;
      }

      ytdTotal += miles;
      ytdTrips += 1;
      ytdDeduction += tripDeduction;
      if (isBiz) ytdBusiness += miles;
      else if (isPersonal) ytdPersonal += miles;
      else ytdUnclassified += miles;
    }

    const months = Object.values(monthMap).map(m => ({
      ...m,
      total_miles: parseFloat(m.total_miles.toFixed(2)),
      business_miles: parseFloat(m.business_miles.toFixed(2)),
      personal_miles: parseFloat(m.personal_miles.toFixed(2)),
      unclassified_miles: parseFloat(m.unclassified_miles.toFixed(2)),
      irs_deduction: parseFloat(m.irs_deduction.toFixed(2)),
    }));

    return {
      year,
      // Informational: the rate in force at the START of the year (the
      // per-month/per-trip figures above use each trip's own rate).
      irs_rate: getIrsRate(year),
      months,
      ytd: {
        total_miles: parseFloat(ytdTotal.toFixed(2)),
        business_miles: parseFloat(ytdBusiness.toFixed(2)),
        personal_miles: parseFloat(ytdPersonal.toFixed(2)),
        unclassified_miles: parseFloat(ytdUnclassified.toFixed(2)),
        trip_count: ytdTrips,
        irs_deduction: parseFloat(ytdDeduction.toFixed(2)),
        business_pct: ytdTotal > 0 ? parseFloat(((ytdBusiness / ytdTotal) * 100).toFixed(1)) : 100,
      },
    };
  } catch (err) {
    logger.error(`[bouncie-mileage] getIrsReport error: ${err.message}`);
    throw err;
  }
}

// ─── CSV Export ───────────────────────────────────────────────────

/**
 * Generate a CSV string for IRS mileage documentation.
 * Columns: Date, Start Address, End Address, Business Miles, Purpose, Deduction
 *
 * @param {number} year
 * @returns {string} CSV content
 */
async function exportIrsCsv(year) {
  try {
    const yearStart = `${year}-01-01`;
    const yearEnd = `${year}-12-31`;

    const trips = await db('mileage_log')
      .where('trip_date', '>=', yearStart)
      .where('trip_date', '<=', yearEnd)
      .where('is_business', true)
      .orderBy('trip_date')
      .orderBy('trip_sequence');

    const header = 'Date,Start Address,End Address,Business Miles,Purpose,Deduction';
    const rows = trips.map(t => {
      const date = typeof t.trip_date === 'string' ? t.trip_date : t.trip_date.toISOString().split('T')[0];
      const startAddr = (t.start_address || '').replace(/"/g, '""');
      const endAddr = (t.end_address || '').replace(/"/g, '""');
      const miles = parseFloat(t.distance_miles || 0).toFixed(2);
      const purpose = t.classification_notes || t.purpose || 'business';
      // PERSISTED per-trip deduction (authoritative; written at the trip-date
      // rate and reconciled by the backfill) — same value the P&L sums, and
      // it preserves pre-2024 rows that getIrsRate would recompute to $0.
      const deduction = parseFloat(t.deduction_amount || 0).toFixed(2);
      return `${date},"${startAddr}","${endAddr}",${miles},"${purpose.replace(/"/g, '""')}",${deduction}`;
    });

    let csv = header + '\n' + rows.join('\n');

    // Totals sum the persisted per-row deductions (same authoritative values
    // as the rows above; rates vary within a year, so this beats miles×rate).
    const totalMiles = trips.reduce((s, t) => s + parseFloat(t.distance_miles || 0), 0);
    const totalDeduction = trips.reduce((s, t) => s + parseFloat(t.deduction_amount || 0), 0);
    csv += `\n\nTOTAL,,,"${totalMiles.toFixed(2)}","Date-effective IRS rates","$${totalDeduction.toFixed(2)}"`;

    return csv;
  } catch (err) {
    logger.error(`[bouncie-mileage] exportIrsCsv error: ${err.message}`);
    throw err;
  }
}

async function resolveWebhookJobClassification(classification, {
  startLat, startLng, endLat, endLng, distanceMiles, tripDate, technicianId, eventTime, conn = db, matcher = matchTripToJob,
}) {
  const fallback = (jobMatch = null) => {
    const irsRate = getIrsRate(tripDate);
    const deductionAmount = classification.is_business
      ? parseFloat((distanceMiles * irsRate).toFixed(2))
      : 0;
    return { irsRate, deductionAmount, jobMatch };
  };
  const hasCompleteCoords = Boolean(startLat && startLng && endLat && endLng);
  if (!hasCompleteCoords || classification.purpose === 'personal' || classification.fenceCheckFailed) {
    return fallback(null);
  }
  const jobMatch = await matcher(endLat, endLng, tripDate, { technicianId, eventTime, conn });
  const patch = buildJobMatchClassification({
    distanceMiles, tripDate, jobMatch, currentPurpose: classification.purpose,
  });
  if (!patch) return fallback(jobMatch);
  classification.is_business = patch.is_business;
  classification.purpose = patch.purpose;
  classification.method = patch.method;
  classification.notes = patch.notes;
  return { irsRate: patch.irs_rate, deductionAmount: patch.deduction_amount, jobMatch };
}

// ─── Auto Job-Match Tagging & 1-Step Revert ──────────────────────

function whereAutoTagEligible(query) {
  return query
    .where('source', 'bouncie')
    .whereRaw("classification_method IS DISTINCT FROM 'manual'")
    .whereRaw("classification_method IS DISTINCT FROM 'manual_review'")
    .whereRaw("classification_method IS DISTINCT FROM 'auto_reverted'")
    .whereRaw("purpose IS DISTINCT FROM 'personal'");
}

function tripCalendarDate(tripDate) {
  return dateOnlyString(tripDate) || etDateString();
}

async function recomputeSummariesForTrips(rows, { dailyFn = computeDailySummary, monthlyFn = computeMonthlySummary } = {}) {
  const dailyKeys = new Set();
  const monthKeys = new Set();
  for (const row of rows) {
    if (!row?.equipment_id || !row?.trip_date) continue;
    const day = tripCalendarDate(row.trip_date);
    dailyKeys.add(`${row.equipment_id}|${day}`);
    monthKeys.add(`${row.equipment_id}|${day.slice(0, 7)}`);
  }
  let failures = 0;
  for (const key of dailyKeys) {
    const [equipmentId, day] = key.split('|');
    try { await dailyFn(equipmentId, day); } catch (err) {
      failures += 1;
      logger.warn(`[bouncie-mileage] daily summary recompute failed for ${equipmentId} ${day}: ${err.message}`);
    }
  }
  for (const key of monthKeys) {
    const [equipmentId, month] = key.split('|');
    try { await monthlyFn(equipmentId, `${month}-01`); } catch (err) {
      failures += 1;
      logger.warn(`[bouncie-mileage] monthly summary recompute failed for ${equipmentId} ${month}: ${err.message}`);
    }
  }
  return { dailyRecomputed: dailyKeys.size, monthlyRecomputed: monthKeys.size, failures };
}

async function loadWorkedNonTestJob(conn, jobId) {
  if (!jobId) return null;
  const row = await conn('scheduled_services as ss')
    .join('customers as c', 'ss.customer_id', 'c.id')
    .where('ss.id', jobId)
    .first('ss.id as job_id', 'ss.customer_id', 'ss.status', 'c.first_name', 'c.last_name', 'c.email', 'c.phone');
  if (!row || !WORKED_JOB_STATUSES.includes(row.status) || isTestServiceContact(row)) return null;
  return { job_id: row.job_id, customer_id: row.customer_id, customer_name: `${row.first_name || ''} ${row.last_name || ''}`.trim(), distance_m: null };
}

async function loadActivePersonalFences(conn) {
  return conn('geo_fences').where({ is_active: true, fence_type: 'personal' }).select('lat', 'lng', 'radius_meters');
}

function pointHitsFence(lat, lng, fence) {
  if (lat == null || lng == null) return false;
  return haversineMeters(parseFloat(lat), parseFloat(lng), parseFloat(fence.lat), parseFloat(fence.lng)) <= (fence.radius_meters || 200);
}

function tripHitsPersonalFence(trip, personalFences) {
  if (!personalFences?.length) return false;
  return personalFences.some((f) => pointHitsFence(trip.start_lat, trip.start_lng, f) || pointHitsFence(trip.end_lat, trip.end_lng, f));
}

async function loadTripEndTimes(conn, trips) {
  const result = new Map();
  const withIds = trips.filter((t) => t.bouncie_trip_id && t.vehicle_id);
  if (!withIds.length) return result;
  const imeis = [...new Set(withIds.map((t) => String(t.vehicle_id)))];
  const days = withIds.map((t) => tripCalendarDate(t.trip_date)).sort();
  const fromMs = parseETDateTime(`${days[0]}T00:00`).getTime() - 24 * 3600000;
  const toMs = parseETDateTime(`${days[days.length - 1]}T00:00`).getTime() + 48 * 3600000;
  const rows = await conn('bouncie_webhook_log')
    .whereIn('vehicle_imei', imeis).where('event_type', 'trip-end')
    .where('received_at', '>=', new Date(fromMs)).where('received_at', '<=', new Date(toMs)).select('payload');
  const { boundaryFromPayload } = require('./mileage-trip-coords');
  for (const row of rows) {
    const b = boundaryFromPayload(row.payload);
    if (b?.tripId && b.endMs != null) result.set(b.tripId, new Date(b.endMs));
  }
  return result;
}

async function promoteRatePendingTrips(conn, touchedRows, personalFences) {
  const pending = await conn('mileage_log')
    .where({ source: 'bouncie', classification_method: RATE_PENDING_JOB_METHOD })
    .whereNotNull('job_id').whereNotNull('start_lat').whereNotNull('start_lng').whereNotNull('end_lat').whereNotNull('end_lng')
    .whereRaw("purpose IS DISTINCT FROM 'personal'")
    .select('id', 'trip_date', 'distance_miles', 'equipment_id', 'job_id', 'start_lat', 'start_lng', 'end_lat', 'end_lng', 'classification_notes');
  let promoted = 0;
  for (const trip of pending) {
    if (!trip.start_lat || !trip.start_lng || !trip.end_lat || !trip.end_lng || tripHitsPersonalFence(trip, personalFences)) continue;
    const tripDay = tripCalendarDate(trip.trip_date);
    const irsRate = getIrsRate(tripDay);
    if (!(irsRate > 0) || !(await loadWorkedNonTestJob(conn, trip.job_id))) continue;
    const miles = Math.max(0, Number(trip.distance_miles) || 0);
    const changed = await conn('mileage_log')
      .where({ id: trip.id, source: 'bouncie', classification_method: RATE_PENDING_JOB_METHOD })
      .whereRaw("purpose IS DISTINCT FROM 'personal'")
      .update({
        is_business: true, purpose: 'business', classification_method: AUTO_JOB_MATCH_METHOD, irs_rate: irsRate,
        deduction_amount: parseFloat((miles * irsRate).toFixed(2)),
        classification_notes: `${trip.classification_notes || 'Job matched'} Auto business once IRS rate verified. Reversible.`,
        updated_at: conn.fn.now(),
      });
    if (changed) { promoted += 1; touchedRows.push({ equipment_id: trip.equipment_id, trip_date: tripDay }); }
  }
  return promoted;
}

async function applyAutoMatchForTrip(conn, trip, { matcher, personalFences, endTimes }) {
  if (!trip.start_lat || !trip.start_lng || !trip.end_lat || !trip.end_lng || tripHitsPersonalFence(trip, personalFences)) return null;
  const tripDay = tripCalendarDate(trip.trip_date);
  const eventTime = trip.bouncie_trip_id ? (endTimes.get(String(trip.bouncie_trip_id)) || null) : null;
  const jobMatch = await matcher(parseFloat(trip.end_lat), parseFloat(trip.end_lng), tripDay, {
    technicianId: trip.technician_id, eventTime, conn,
  });
  const patch = buildJobMatchClassification({ distanceMiles: trip.distance_miles, tripDate: tripDay, jobMatch, currentPurpose: trip.purpose });
  if (!patch) return null;
  const changed = await whereAutoTagEligible(conn('mileage_log').where('id', trip.id).whereNull('customer_id'))
    .update({
      customer_id: jobMatch.customer_id, job_id: jobMatch.job_id, is_business: patch.is_business,
      purpose: patch.purpose, classification_method: patch.method, irs_rate: patch.irs_rate,
      deduction_amount: patch.deduction_amount, classification_notes: patch.notes, updated_at: conn.fn.now(),
    });
  return changed ? { method: patch.method, equipment_id: trip.equipment_id, trip_date: tripDay } : null;
}

async function autoMatchUnclassifiedTrips({ sinceDate = null, untilDate = null, conn = db, deps = {} } = {}) {
  const floorDate = sinceDate || etDateString(addETDays(new Date(), -3));
  let query = whereAutoTagEligible(conn('mileage_log'))
    .whereNull('customer_id').whereNotNull('start_lat').whereNotNull('start_lng').whereNotNull('end_lat').whereNotNull('end_lng')
    .where('trip_date', '>=', floorDate);
  if (untilDate) query = query.where('trip_date', '<=', untilDate);

  const trips = await query.select(
    'id', 'trip_date', 'distance_miles', 'start_lat', 'start_lng', 'end_lat', 'end_lng',
    'bouncie_trip_id', 'vehicle_id', 'technician_id', 'equipment_id', 'purpose'
  );
  const personalFences = await (deps.loadActivePersonalFences || loadActivePersonalFences)(conn);
  const endTimes = trips.length ? await (deps.loadTripEndTimes || loadTripEndTimes)(conn, trips) : new Map();
  const matcher = deps.matchTripToJob || matchTripToJob;
  const touchedRows = [];
  const counts = { matched: 0, [AUTO_JOB_MATCH_METHOD]: 0, [RATE_PENDING_JOB_METHOD]: 0 };

  for (const trip of trips) {
    const applied = await applyAutoMatchForTrip(conn, trip, { matcher, personalFences, endTimes });
    if (!applied) continue;
    counts.matched += 1;
    counts[applied.method] = (counts[applied.method] || 0) + 1;
    touchedRows.push({ equipment_id: applied.equipment_id, trip_date: applied.trip_date });
  }
  const promoted = await promoteRatePendingTrips(conn, touchedRows, personalFences);
  const summaries = await recomputeSummariesIfNeeded(touchedRows, deps);
  return {
    scanned: trips.length, matched: counts.matched, autoTagged: counts[AUTO_JOB_MATCH_METHOD],
    ratePending: counts[RATE_PENDING_JOB_METHOD], promoted, summaries,
  };
}

const untaggedTrips = (conn) => whereAutoTagEligible(conn('mileage_log')).where('is_business', false).whereNull('customer_id');

// The business or supplier fence a trip ends in, when it did not start in one and touches no personal fence.
function returnPlace(trip, fences) {
  const ours = fences.filter((fence) => ['business', 'supplier'].includes(fence.fence_type));
  if (ours.some((fence) => pointHitsFence(trip.start_lat, trip.start_lng, fence))) return null;
  if (tripHitsPersonalFence(trip, fences.filter((fence) => fence.fence_type === 'personal'))) return null;
  return ours.find((fence) => pointHitsFence(trip.end_lat, trip.end_lng, fence)) || null;
}

/**
 * The drive from a worked job straight back to one of our places (an active business or supplier fence) is business too:
 * the job match above only sees trips that END at a job. The trip gets no job of its own, so stops are not counted twice.
 * A day with no verified IRS rate yet is left alone; the nightly look back picks it up once the rate is added.
 */
async function tagJobReturnTrips({ sinceDate = null, apply = true, conn = db, deps = {} } = {}) {
  const trips = await untaggedTrips(conn)
    .whereNotNull('start_lat').whereNotNull('start_lng').whereNotNull('end_lat').whereNotNull('end_lng')
    .where('trip_date', '>=', sinceDate || etDateString(addETDays(new Date(), -JOB_RETURN_LOOKBACK_DAYS)))
    .select('id', 'trip_date', 'distance_miles', 'start_lat', 'start_lng', 'end_lat', 'end_lng', 'technician_id', 'equipment_id');
  const fences = await conn('geo_fences').where({ is_active: true }).select('name', 'fence_type', 'lat', 'lng', 'radius_meters');
  const matcher = deps.matchTripToJob || matchTripToJob;
  const touchedRows = [];
  const result = { scanned: trips.length, tagged: 0, miles: 0 };

  for (const trip of trips) {
    const place = returnPlace(trip, fences);
    const tripDay = tripCalendarDate(trip.trip_date);
    const irsRate = getIrsRate(tripDay);
    if (!place || !(irsRate > 0)) continue;
    const job = await matcher(parseFloat(trip.start_lat), parseFloat(trip.start_lng), tripDay, { technicianId: trip.technician_id, conn });
    if (!job) continue;
    const miles = Math.max(0, Number(trip.distance_miles) || 0);
    if (apply) {
      const changed = await untaggedTrips(conn).where('id', trip.id).update({
        is_business: true, purpose: 'business', classification_method: AUTO_JOB_RETURN_METHOD, irs_rate: irsRate,
        deduction_amount: parseFloat((miles * irsRate).toFixed(2)),
        classification_notes: `Auto business — from a job (${job.customer_name}) to ${place.name}. Reversible.`,
        updated_at: conn.fn.now(),
      });
      if (!changed) continue;
      touchedRows.push({ equipment_id: trip.equipment_id, trip_date: tripDay });
    }
    result.tagged += 1;
    result.miles += miles;
  }
  await recomputeSummariesIfNeeded(touchedRows, deps);
  return { ...result, miles: parseFloat(result.miles.toFixed(2)) };
}

// Trucks the tax register holds, by VIN, at a confirmed 100% business use.
const allBusinessTrucks = (conn) => conn('equipment as truck')
  .join('equipment_register as tax', conn.raw("length(truck.vin) > 10 AND strpos(concat_ws(' ', tax.make_model, tax.notes), truck.vin) > 0"))
  .where({ 'truck.category': 'vehicle', 'tax.active': true, 'tax.business_use_confirmed': true, 'tax.business_use_pct': 100 })
  .select('truck.id');

/**
 * Every drive of a truck used only for business is business (owner 2026-12-28, "all miles with the transit are business miles").
 * A trip marked by hand, reverted or personal is left alone, and so is a day with no verified IRS rate yet.
 */
async function tagAllBusinessTrips({ sinceDate = null, conn = db, deps = {} } = {}) {
  const open = () => whereAutoTagEligible(conn('mileage_log')).where('is_business', false);
  const trips = await open().whereIn('equipment_id', allBusinessTrucks(conn))
    .where('trip_date', '>=', sinceDate || etDateString(addETDays(new Date(), -JOB_RETURN_LOOKBACK_DAYS)))
    .select('id', 'trip_date', 'distance_miles', 'equipment_id');
  const touchedRows = [];
  for (const trip of trips) {
    const tripDay = tripCalendarDate(trip.trip_date);
    const irsRate = getIrsRate(tripDay);
    if (!(irsRate > 0)) continue;
    const miles = Math.max(0, Number(trip.distance_miles) || 0);
    const changed = await open().where('id', trip.id).update({
      is_business: true, purpose: 'business', classification_method: ALL_BUSINESS_METHOD, irs_rate: irsRate,
      deduction_amount: parseFloat((miles * irsRate).toFixed(2)),
      classification_notes: 'Auto business: the tax register has this truck at 100% business use.',
      updated_at: conn.fn.now(),
    });
    if (changed) touchedRows.push({ equipment_id: trip.equipment_id, trip_date: tripDay });
  }
  await recomputeSummariesIfNeeded(touchedRows, deps);
  return { scanned: trips.length, tagged: touchedRows.length };
}

async function recomputeSummariesIfNeeded(touchedRows, deps) {
  if (!touchedRows.length) return { dailyRecomputed: 0, monthlyRecomputed: 0, failures: 0 };
  return recomputeSummariesForTrips(touchedRows, {
    dailyFn: deps.computeDailySummary || computeDailySummary,
    monthlyFn: deps.computeMonthlySummary || computeMonthlySummary,
  });
}

async function revertAutoJobMatchedTrips({ startDate = null, endDate = null, conn = db, deps = {} } = {}) {
  const revertedRows = await conn.transaction(async (trx) => {
    let query = trx('mileage_log').whereIn('classification_method', [AUTO_JOB_MATCH_METHOD, AUTO_JOB_RETURN_METHOD]);
    if (startDate) query = query.where('trip_date', '>=', startDate);
    if (endDate) query = query.where('trip_date', '<=', endDate);
    return query.update({
      is_business: false, purpose: 'unclassified', classification_method: AUTO_REVERTED_METHOD, irs_rate: 0, deduction_amount: 0,
      classification_notes: 'Reverted auto job-match classification — confirm in Tax Center.', updated_at: trx.fn.now(),
    }).returning(['id', 'equipment_id', 'trip_date', 'distance_miles']);
  });
  const miles = parseFloat(revertedRows.reduce((sum, r) => sum + parseFloat(r.distance_miles || 0), 0).toFixed(2));
  const summaries = await recomputeSummariesIfNeeded(revertedRows, deps);
  return { reverted: revertedRows.length, miles, summaries };
}

// ─── Exports ─────────────────────────────────────────────────────

module.exports = {
  AUTO_JOB_MATCH_METHOD,
  AUTO_JOB_RETURN_METHOD,
  RATE_PENDING_JOB_METHOD,
  AUTO_REVERTED_METHOD,
  PROTECTED_CLASSIFICATION_METHODS,
  WORKED_JOB_STATUSES,
  haversineMeters,
  getIrsRate,
  tripDateForBouncieStart,
  matchTripToJob,
  buildJobMatchClassification,
  resolveWebhookJobClassification,
  classifyTrip,
  processTripWebhook,
  truckForOdometer,
  vehicleForTracker,
  saveTruckMiles,
  autoMatchUnclassifiedTrips,
  tagJobReturnTrips,
  tagAllBusinessTrips,
  loadWorkedNonTestJob,
  loadActivePersonalFences,
  tripHitsPersonalFence,
  loadTripEndTimes,
  revertAutoJobMatchedTrips,
  recomputeSummariesForTrips,
  computeDailySummary,
  computeMonthlySummary,
  getDashboard,
  technicianNamesByImei,
  getIrsReport,
  exportIrsCsv,
  _test: {
    speedMph,
  },
};
