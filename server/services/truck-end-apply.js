/**
 * Automatic truck GPS clock-out (GATE_TRUCK_CLOCK_OUT=shadow|live, owner 2026-12-19).
 *
 * Runs every 2 minutes in time-tracking-crons.js (never in the Bouncie webhook path).
 * Closes an active same-day shift when every scheduled visit for that technician today is
 * terminal (at least one completed during the active shift), no child work/break timer is
 * active, the truck mapping has not changed on/after this work day, and fresh verified
 * Bouncie GPS (loaded under the shift/payroll locks) confirms departure from the final
 * physical visit location with a chronological authoritative trip-end parked away from HQ
 * and no newer trip-start or unresolved trip-end after departure.
 *
 * Strictly zero SMS (Twilio is never imported here): notifications go only to in-app Today
 * cards (inserted atomically with the shift close) + best-effort push + admin bells.
 */
const db = require('../models/db');
const logger = require('./logger');
const RouteOptimizer = require('./route-optimizer');
const timeTracking = require('./time-tracking');
const { recordAuditEvent } = require('./audit-log');
const { tripPointsFromPayload, addToTrips, tripList, parsePayload } = require('./bouncie-truck-stops');
const { haversineMeters, pointFromPayload, tripEndTime, tripIdentity, validLat, validLng } = require('./bouncie-payload');
const { verificationMode } = require('./bouncie-webhook-security');
const { effectiveCustomer } = require('./customer-geocode-review');
const { stampedAddressDiverges } = require('./stamped-address');
const { hasCompletedIssuedRecord, VEHICLE_AGREEMENT_KEY } = require('./staff-onboarding');
const { shiftCloseReviewLive, truckClockOutMode } = require('../config/feature-gates');
const { isStaffMaintenanceEnabled } = require('../middleware/staff-maintenance');
const { CLOSE_BARRIER_SQL } = require('./truck-start-apply');
const { staffWorkDate } = require('../utils/staff-time-work-date');
const { parseETDateTime, formatETTime } = require('../utils/datetime-et');

const MIN = 60 * 1000;
const STOP_DEPART_START_RADIUS_M = 250;
const STOP_DEPART_LEAVE_RADIUS_M = 200;
const HQ_RADIUS_M = 200;
const LATE_COMPLETE_GRACE_MS = 15 * MIN;
const ENGINE_OFF_LAST_LOCATION_MAX_MS = 10 * MIN;
const PAGE_SIZE = 500;
const BATCH = 50;
const ALERT_CATEGORY = 'payroll';
const ALERT_LINK = '/admin/timetracking?tab=entries';
const AUTO_CLOSE_CARD_TYPE = 'tech_auto_clock_out';
const SHADOW_AUDIT_ACTION = 'payroll.truck_clock_out_shadow';
const SKIP_AUDIT_ACTION = 'payroll.truck_clock_out_skip';
const LIVE_AUDIT_ACTION = 'payroll.truck_clock_out';
const OPEN_VISIT_STATUSES = Object.freeze(['pending', 'confirmed', 'rescheduled', 'en_route', 'on_site']);
const NON_SHIFT_ENTRY_TYPES = Object.freeze(['job', 'drive', 'break', 'admin_time']);

const errTag = (err) => (err && (err.code || err.name)) || 'error';
const cutoffAt = (workDate) => parseETDateTime(`${workDate}T22:45`);
const isBeforeCutoff = (workDate, now) => now.getTime() < cutoffAt(workDate).getTime();

function dayBeforeMapping(workDate, mappingChangedAt) {
  const changedMs = mappingChangedAt ? new Date(mappingChangedAt).getTime() : null;
  return changedMs != null && Number.isFinite(changedMs) && parseETDateTime(`${workDate}T00:00`).getTime() < changedMs;
}

function isVerificationEnforced(env = process.env) {
  return verificationMode(env) === 'enforce' && Boolean(String(env.BOUNCIE_WEBHOOK_SECRET || '').trim());
}

function parseSameDayMs(raw, workDate, minMs, nowMs) {
  if (!raw) return null;
  const ms = new Date(raw).getTime();
  if (!Number.isFinite(ms) || ms < minMs || (nowMs != null && ms > nowMs)) return null;
  if (staffWorkDate(new Date(ms)) !== workDate) return null;
  return ms;
}

function latestRealActivityAt({ completedVisits = [], entries = [], workDate, shiftClockInMs, nowMs }) {
  let bestMs = null;
  const consider = (raw) => {
    const ms = parseSameDayMs(raw, workDate, shiftClockInMs + 1, nowMs);
    if (ms != null && (bestMs === null || ms > bestMs)) bestMs = ms;
  };
  for (const visit of completedVisits) consider(visit.completed_at);
  for (const entry of entries) {
    if (!NON_SHIFT_ENTRY_TYPES.includes(entry.entry_type)) continue;
    if (!['completed', 'edited'].includes(entry.status)) continue;
    if (new Date(entry.clock_in).getTime() < shiftClockInMs) continue;
    consider(entry.clock_out);
  }
  return bestMs === null ? null : new Date(bestMs);
}

function usablePin(lat, lng) {
  const a = validLat(lat);
  const b = validLng(lng);
  return a != null && b != null && a !== 0 && b !== 0 ? { lat: a, lng: b } : null;
}

function distanceMeters(lat1, lng1, lat2, lng2) {
  const aLat = validLat(lat1);
  const aLng = validLng(lng1);
  const bLat = validLat(lat2);
  const bLng = validLng(lng2);
  if (aLat == null || aLng == null || bLat == null || bLng == null) return null;
  return haversineMeters(aLat, aLng, bLat, bLng);
}

function hasValidCoords(stop) {
  return Boolean(stop) && usablePin(stop.lat, stop.lng) != null;
}

function pointNearHQ(pt) {
  const dist = pt ? distanceMeters(pt.lat, pt.lng, RouteOptimizer.HQ.lat, RouteOptimizer.HQ.lng) : null;
  return dist != null && dist <= HQ_RADIUS_M;
}

function effectiveTripStartMs(trip, startedTrips) {
  const startedMs = startedTrips?.get(trip.tripId);
  return Number.isFinite(startedMs) ? Math.min(trip.startMs, startedMs) : trip.startMs;
}

function resolveVisitDestination(row) {
  if (row.property_id != null && row.primary_property_id != null
    && String(row.property_id) !== String(row.primary_property_id)) {
    return null;
  }
  const pick = (prefix) => ({
    address_line1: row[`${prefix}_address_line1`], address_line2: row[`${prefix}_address_line2`],
    city: row[`${prefix}_city`], state: row[`${prefix}_state`], zip: row[`${prefix}_zip`],
  });
  const customer = { ...pick('customer'), latitude: row.customer_latitude, longitude: row.customer_longitude };
  const primary = row.primary_property_id == null ? null
    : { ...pick('primary'), latitude: row.primary_latitude, longitude: row.primary_longitude };
  const effective = effectiveCustomer(customer, primary);
  const shaped = { ...row, customer_latitude: effective.latitude, customer_longitude: effective.longitude };
  if (stampedAddressDiverges(shaped)) return null;
  return usablePin(row.service_lat, row.service_lng) || usablePin(effective.latitude, effective.longitude);
}

function resolveAuthoritativeEnd(trip, endedTripsMeta, startedTrips, shiftClockInMs, nowMs) {
  const meta = endedTripsMeta?.get(trip.tripId);
  if (!meta || !Number.isFinite(meta.endMs)) return null;
  const effStartMs = effectiveTripStartMs(trip, startedTrips);
  if (meta.endMs < effStartMs || meta.endMs < shiftClockInMs || meta.endMs > nowMs) return null;
  if (trip.endMs < effStartMs || trip.endMs > nowMs) return null;
  if (meta.point && usablePin(meta.point.lat, meta.point.lng)) return meta.point;
  const gapMs = meta.endMs - trip.endMs;
  if (gapMs < 0 || gapMs > ENGINE_OFF_LAST_LOCATION_MAX_MS) return null;
  return usablePin(trip.endLat, trip.endLng);
}

function isArrivalPointNearStop(point, stop) {
  const dist = point ? distanceMeters(point.lat, point.lng, stop.lat, stop.lng) : null;
  return dist != null && dist <= STOP_DEPART_START_RADIUS_M;
}

function latestTripArrivalMs(stop, endedTrips, endedTripsMeta, startedTrips, shiftClockInMs, nowMs) {
  if (!hasValidCoords(stop)) return 0;
  let maxMs = 0;
  for (const trip of endedTrips) {
    const end = resolveAuthoritativeEnd(trip, endedTripsMeta, startedTrips, shiftClockInMs, nowMs);
    if (isArrivalPointNearStop(end, stop) && trip.endMs > maxMs) maxMs = trip.endMs;
  }
  for (const meta of (endedTripsMeta || new Map()).values()) {
    const inRange = meta.point && Number.isFinite(meta.endMs) && meta.endMs >= shiftClockInMs && meta.endMs <= nowMs;
    if (inRange && isArrivalPointNearStop(meta.point, stop) && meta.endMs > maxMs) maxMs = meta.endMs;
  }
  return maxMs;
}

function scoreCompletedStop(stop, endedTrips, endedTripsMeta, startedTrips, workDate, shiftClockInMs, nowMs) {
  const completedMs = parseSameDayMs(stop.completed_at, workDate, shiftClockInMs + 1, nowMs) || 0;
  if (!completedMs) return { stop, arrivalMs: 0, completedMs: 0 };
  const arrivedMs = parseSameDayMs(stop.arrived_at, workDate, shiftClockInMs, nowMs) || 0;
  const tripArriveMs = latestTripArrivalMs(stop, endedTrips, endedTripsMeta, startedTrips, shiftClockInMs, nowMs);
  return { stop, arrivalMs: Math.max(arrivedMs, tripArriveMs), completedMs };
}

function pickFinalStop(scored) {
  const inShift = scored.filter((s) => s.completedMs > 0);
  if (!inShift.length) return { error: 'no_completed_stop_in_shift' };
  const withArrival = inShift.filter((s) => s.arrivalMs > 0);
  if (withArrival.length) {
    withArrival.sort((a, b) => (b.arrivalMs - a.arrivalMs) || (b.completedMs - a.completedMs));
    const top = withArrival[0];
    const laterUnarrived = inShift.some((s) => (
      s.arrivalMs === 0 && s.completedMs > top.arrivalMs
      && (!hasValidCoords(s.stop) || !hasValidCoords(top.stop)
        || distanceMeters(s.stop.lat, s.stop.lng, top.stop.lat, top.stop.lng) > STOP_DEPART_START_RADIUS_M)
    ));
    return laterUnarrived ? { error: 'unlocated_later_completion' } : { target: top };
  }
  inShift.sort((a, b) => b.completedMs - a.completedMs);
  return { target: inShift[0] };
}

function matchesFinalDeparture(trip, finalStop, endedTripsMeta, startedTrips, minStartMs, shiftClockInMs, nowMs) {
  const effStartMs = effectiveTripStartMs(trip, startedTrips);
  if (effStartMs <= shiftClockInMs || effStartMs < minStartMs) return false;
  const startDist = distanceMeters(trip.startLat, trip.startLng, finalStop.lat, finalStop.lng);
  if (startDist == null || startDist > STOP_DEPART_START_RADIUS_M) return false;
  const end = resolveAuthoritativeEnd(trip, endedTripsMeta, startedTrips, shiftClockInMs, nowMs);
  const endDist = end ? distanceMeters(end.lat, end.lng, finalStop.lat, finalStop.lng) : null;
  return endDist != null && endDist > STOP_DEPART_LEAVE_RADIUS_M;
}

function hasUnendedTripFrom(afterStart, startedTrips, unnamedStartMs, endedTripsMeta, depStartMs, depEndMs) {
  if (afterStart.some((t) => effectiveTripStartMs(t, startedTrips) >= depStartMs && !endedTripsMeta.has(t.tripId))) return true;
  for (const [tid, startMs] of (startedTrips || new Map()).entries()) {
    if (startMs >= depStartMs && !endedTripsMeta.has(tid)) return true;
  }
  const latestEndMs = [...endedTripsMeta.values()].reduce((m, v) => (v.endMs > m ? v.endMs : m), 0);
  return (unnamedStartMs || []).some((startMs) => startMs > depEndMs && startMs >= latestEndMs);
}

function inspectUnmatchedTripEnds(unmatchedTripEnds, depStartMs) {
  for (const item of unmatchedTripEnds || []) {
    if (item.dated && item.endMs < depStartMs) continue;
    if (pointNearHQ(item.point)) return 'headed_to_office';
    return 'unresolved_later_trip_end';
  }
  return 'ok';
}

function inspectLaterEndedTrips({ depStartMs, endedTripsMeta, unmatchedTripEnds, tripsById, startedTrips, shiftClockInMs, nowMs }) {
  const unmatchedStatus = inspectUnmatchedTripEnds(unmatchedTripEnds, depStartMs);
  if (unmatchedStatus !== 'ok') return unmatchedStatus;
  for (const [tid, meta] of endedTripsMeta.entries()) {
    if (meta.endMs < depStartMs) continue;
    if (meta.endMs > nowMs) return 'invalid_later_trip_end';
    const trip = tripsById.get(tid);
    const resolved = trip
      ? resolveAuthoritativeEnd(trip, endedTripsMeta, startedTrips, shiftClockInMs, nowMs)
      : (meta.point && usablePin(meta.point.lat, meta.point.lng) ? meta.point : null);
    if (!resolved) return 'unresolved_later_trip_end';
    if (pointNearHQ(resolved) || (trip && pointNearHQ(usablePin(trip.endLat, trip.endLng)))) {
      return 'headed_to_office';
    }
  }
  return 'ok';
}

function findLatestFinalDeparture(endedTrips, target, endedTripsMeta, startedTrips, shiftClockInMs, nowMs) {
  let depTrip = null;
  let depStartMs = 0;
  for (const trip of endedTrips) {
    if (!matchesFinalDeparture(trip, target.stop, endedTripsMeta, startedTrips, target.arrivalMs, shiftClockInMs, nowMs)) continue;
    const effStart = effectiveTripStartMs(trip, startedTrips);
    if (!depTrip || effStart >= depStartMs) {
      depTrip = trip;
      depStartMs = effStart;
    }
  }
  return depTrip ? { depTrip: { ...depTrip, startMs: depStartMs }, depStartMs } : null;
}

function resolveTargetFinalStop({ completedStops, endedTrips, endedTripsMeta, startedTrips, workDate, shiftClockInMs, nowMs }) {
  if (!completedStops || !completedStops.length) return { error: 'no_completed_stops' };
  const scored = completedStops.map((s) => scoreCompletedStop(s, endedTrips, endedTripsMeta, startedTrips, workDate, shiftClockInMs, nowMs));
  const picked = pickFinalStop(scored);
  if (picked.error) return picked;
  return hasValidCoords(picked.target.stop) ? picked : { error: 'final_stop_missing_coordinates' };
}

function findDepartureFromCompletedStops({
  trips, endedTripsMeta = new Map(), startedTrips = new Map(), unnamedStartMs = [], unmatchedTripEnds = [],
  completedStops, workDate, shiftClockInMs, nowMs,
}) {
  const afterStart = (trips || []).filter((t) => effectiveTripStartMs(t, startedTrips) > shiftClockInMs);
  const tripsById = new Map(afterStart.map((t) => [t.tripId, t]));
  const endedTrips = afterStart.filter((t) => endedTripsMeta.has(t.tripId));
  const { target, error } = resolveTargetFinalStop({ completedStops, endedTrips, endedTripsMeta, startedTrips, workDate, shiftClockInMs, nowMs });
  if (error) return { status: 'no_departure', reason: error };

  const found = findLatestFinalDeparture(endedTrips, target, endedTripsMeta, startedTrips, shiftClockInMs, nowMs);
  if (!found) return { status: 'no_departure', reason: 'no_final_stop_departure' };
  const { depTrip, depStartMs } = found;
  const depEndMs = endedTripsMeta.get(depTrip.tripId)?.endMs ?? depTrip.endMs;
  if (hasUnendedTripFrom(afterStart, startedTrips, unnamedStartMs, endedTripsMeta, depStartMs, depEndMs)) {
    return { status: 'no_departure', reason: 'trip_in_progress' };
  }
  const tailStatus = inspectLaterEndedTrips({ depStartMs, endedTripsMeta, unmatchedTripEnds, tripsById, startedTrips, shiftClockInMs, nowMs });
  if (tailStatus === 'headed_to_office') return { status: 'headed_to_office', depTrip, matchedStop: target.stop };
  if (tailStatus !== 'ok') return { status: 'no_departure', reason: tailStatus };
  return { status: 'departed', depTrip, matchedStop: target.stop };
}

function decideTruckClockOut({ shift, depResult, realActivityAt, now, reviewGateLive = shiftCloseReviewLive() }) {
  if (!depResult || depResult.status === 'no_departure') {
    return { action: 'waiting', detail: { reason: depResult?.reason || 'no_departure' } };
  }
  if (depResult.status === 'headed_to_office') {
    return { action: 'skipped:headed_to_office', detail: { trip_id: depResult.depTrip.tripId, stop_id: depResult.matchedStop.id } };
  }
  const depAt = new Date(depResult.depTrip.startMs);
  const startMs = new Date(shift.clock_in).getTime();
  if (depAt.getTime() <= startMs || depAt.getTime() > now.getTime()) {
    return { action: 'waiting', detail: { reason: 'departure_outside_shift' } };
  }
  const baseDetail = {
    trip_id: depResult.depTrip.tripId,
    stop_id: depResult.matchedStop.id,
    departure_at: depAt.toISOString(),
    activity_at: realActivityAt ? realActivityAt.toISOString() : null,
  };
  if (!realActivityAt || realActivityAt.getTime() <= depAt.getTime()) {
    return { action: 'clocked_out', clockOutAt: depAt, markReview: false, detail: { ...baseDetail, case: 'completed_before_departure' } };
  }
  const afterDepMs = realActivityAt.getTime() - depAt.getTime();
  if (afterDepMs <= LATE_COMPLETE_GRACE_MS) {
    return {
      action: 'clocked_out',
      clockOutAt: realActivityAt,
      markReview: false,
      detail: { ...baseDetail, case: 'completed_shortly_after_departure', minutes_after_departure: Math.round(afterDepMs / MIN) },
    };
  }
  if (!reviewGateLive) {
    return { action: 'waiting', detail: { ...baseDetail, reason: 'review_gate_off', minutes_after_departure: Math.round(afterDepMs / MIN) } };
  }
  return {
    action: 'clocked_out_review',
    clockOutAt: depAt,
    markReview: true,
    autoCloseReason: timeTracking.TRUCK_END_LATE_COMPLETE_REASON,
    detail: { ...baseDetail, case: 'late_complete_after_departure', minutes_after_departure: Math.round(afterDepMs / MIN) },
  };
}

function recordTripEndRow(parsed, receivedAt, endedTripsMeta, unmatchedTripEnds) {
  const tid = tripIdentity(parsed);
  const endRaw = tripEndTime(parsed);
  const endMs = endRaw != null ? Date.parse(String(endRaw)) : NaN;
  const pt = pointFromPayload(parsed, 'trip-end');
  const validPt = pt ? usablePin(pt.lat, pt.lng) : null;
  if (tid && Number.isFinite(endMs)) {
    endedTripsMeta.set(tid, { endMs, point: validPt });
    return;
  }
  const recvMs = Date.parse(String(receivedAt || ''));
  unmatchedTripEnds.push({
    endMs: Number.isFinite(endMs) ? endMs : recvMs,
    dated: Number.isFinite(endMs) || Number.isFinite(recvMs),
    point: validPt,
  });
}

function recordTripStartRow(parsed, receivedAt, startedTrips, unnamedStartMs) {
  const rawTime = parsed?.start?.timestamp || parsed?.timestamp || parsed?.ts || receivedAt;
  const startMs = Date.parse(String(rawTime || ''));
  if (!Number.isFinite(startMs)) return;
  const tid = tripIdentity(parsed);
  if (tid) startedTrips.set(tid, startMs);
  else unnamedStartMs.push(startMs);
}

function collectTripLogRow(row, trips, endedTripsMeta, startedTrips, unnamedStartMs, unmatchedTripEnds) {
  if (row.event_type === 'trip-end') {
    recordTripEndRow(parsePayload(row.payload), row.received_at, endedTripsMeta, unmatchedTripEnds);
    return;
  }
  if (row.event_type === 'trip-start') {
    recordTripStartRow(parsePayload(row.payload), row.received_at, startedTrips, unnamedStartMs);
    return;
  }
  const ev = tripPointsFromPayload(row.payload);
  if (ev) addToTrips(trips, ev);
}

async function loadDayTripsAndEnds(conn, imei, fromDate, untilDate) {
  const trips = new Map();
  const endedTripsMeta = new Map();
  const startedTrips = new Map();
  const unnamedStartMs = [];
  const unmatchedTripEnds = [];
  for (let afterId = 0; ;) {
    const rows = await conn('bouncie_webhook_log')
      .where('vehicle_imei', String(imei))
      .where('webhook_verified', true)
      .whereIn('event_type', ['trip-data', 'trip-end', 'trip-start'])
      .where('received_at', '>=', fromDate)
      .where('received_at', '<=', untilDate)
      .where('id', '>', afterId)
      .orderBy('id')
      .limit(PAGE_SIZE)
      .select('id', 'event_type', 'payload', 'received_at');
    for (const row of rows) collectTripLogRow(row, trips, endedTripsMeta, startedTrips, unnamedStartMs, unmatchedTripEnds);
    if (rows.length < PAGE_SIZE) break;
    afterId = rows[rows.length - 1].id;
  }
  return { trips: tripList(trips), endedTripsMeta, startedTrips, unnamedStartMs, unmatchedTripEnds };
}

async function loadDayVisitState(conn, technicianId, workDate) {
  const [openRow, completedRows] = await Promise.all([
    conn('scheduled_services')
      .where({ technician_id: technicianId, scheduled_date: workDate })
      .whereIn('status', OPEN_VISIT_STATUSES)
      .first('id'),
    conn('scheduled_services as s')
      .leftJoin('customers as c', 'c.id', 's.customer_id')
      .leftJoin('customer_properties as p', function joinPrimary() {
        this.on('p.customer_id', '=', 'c.id').andOnVal('p.active', '=', true).andOnVal('p.is_primary', '=', true);
      })
      .where({ 's.technician_id': technicianId, 's.scheduled_date': workDate, 's.status': 'completed' })
      .select(
        's.id', 's.property_id', 's.arrived_at', 's.completed_at',
        's.lat as service_lat', 's.lng as service_lng',
        's.service_address_line1', 's.service_address_city', 's.service_address_zip',
        'c.address_line1 as customer_address_line1', 'c.address_line2 as customer_address_line2',
        'c.city as customer_city', 'c.state as customer_state', 'c.zip as customer_zip',
        'c.latitude as customer_latitude', 'c.longitude as customer_longitude',
        'p.id as primary_property_id', 'p.address_line1 as primary_address_line1', 'p.address_line2 as primary_address_line2',
        'p.city as primary_city', 'p.state as primary_state', 'p.zip as primary_zip',
        'p.latitude as primary_latitude', 'p.longitude as primary_longitude',
      ),
  ]);
  const completedVisits = (completedRows || []).map((row) => {
    const dest = resolveVisitDestination(row);
    return { id: row.id, arrived_at: row.arrived_at, completed_at: row.completed_at, lat: dest ? dest.lat : null, lng: dest ? dest.lng : null };
  });
  return { hasOpen: Boolean(openRow), completedVisits };
}

async function hasAuditForShift(trx, action, shiftId) {
  const existing = await trx('audit_log')
    .where({ action, resource_type: 'time_entries', resource_id: shiftId })
    .first('id');
  return Boolean(existing);
}

async function insertTechCard(conn, technicianId, { dedupeKey, headline, message, payload = {} }) {
  const inserted = await conn('tech_notifications')
    .insert({
      technician_id: technicianId,
      type: AUTO_CLOSE_CARD_TYPE,
      dedupe_key: dedupeKey,
      message,
      payload: JSON.stringify({ headline, ...payload }),
    })
    .onConflict('dedupe_key')
    .ignore()
    .returning('id');
  return inserted.length > 0;
}

async function sendBestEffortPush(technicianId, { dedupeKey, headline, techAlert = 'tech_truck_clock' }) {
  try {
    const PushService = require('./push-notifications');
    await PushService.sendToAdminUser(technicianId, {
      title: headline,
      body: 'Open Waves for details.',
      url: require('./field-links').NOTICES_URL,
      tag: dedupeKey,
      techAlert,
      alertRef: await require('./shown-alerts').cardRefByKey(dedupeKey),
    });
  } catch (pushErr) {
    logger.warn(`[truck-end] push failed for ${technicianId}: ${errTag(pushErr)}`);
  }
}

async function sendTechCardOnlyNotice(technicianId, opts) {
  try {
    const inserted = await insertTechCard(db, technicianId, opts);
    if (!inserted) return false;
    await sendBestEffortPush(technicianId, opts);
    return true;
  } catch (err) {
    logger.error(`[truck-end] notice failed for ${technicianId}: ${errTag(err)}`);
    return false;
  }
}

function buildClockOutAlertSpec({ techName, dedupeKey, action, why }) {
  const first = String(techName || 'technician').trim().split(/\s+/)[0].slice(0, 20) || 'technician';
  return {
    area: 'Billing',
    action: action.replace('{first}', first),
    why,
    severity: 'needs-you',
    link: ALERT_LINK,
    subject: { type: 'check', id: dedupeKey },
    doneWhen: 'clock_out_checked',
    who: 'person',
  };
}

async function raiseClockOutBell({ technicianId, techName, workDate, dedupeKey, action, why, metadata }, raise) {
  try {
    const { raiseAdminAlert } = raise ? { raiseAdminAlert: raise } : require('./admin-alert-compose');
    const spec = buildClockOutAlertSpec({ techName, dedupeKey, action, why });
    const receipt = await raiseAdminAlert(ALERT_CATEGORY, spec, { dedupeKey, bellDefault: true, metadata: { technicianId, workDate, ...metadata } });
    return Boolean(receipt && receipt.id);
  } catch (err) {
    logger.error(`[truck-end] bell failed (${errTag(err)})`);
    return false;
  }
}

async function commitClockOutDecision(trx, { mode, shift, technician, workDate, now, decision }) {
  if (mode === 'shadow') {
    if (await hasAuditForShift(trx, SHADOW_AUDIT_ACTION, shift.id)) return null;
    await recordAuditEvent({
      trx, critical: false, actor_type: 'system', action: SHADOW_AUDIT_ACTION, resource_type: 'time_entries', resource_id: shift.id,
      metadata: {
        technician_id: shift.technician_id, work_date: workDate, would_action: decision.action,
        would_clock_out: decision.clockOutAt ? decision.clockOutAt.toISOString() : null, ...decision.detail,
      },
    });
    return { outcome: 'shadow', decision };
  }
  if (decision.action === 'skipped:headed_to_office') {
    if (await hasAuditForShift(trx, SKIP_AUDIT_ACTION, shift.id)) return null;
    await recordAuditEvent({
      trx, critical: false, actor_type: 'system', action: SKIP_AUDIT_ACTION, resource_type: 'time_entries', resource_id: shift.id,
      metadata: { technician_id: shift.technician_id, work_date: workDate, reason: 'headed_to_office', ...decision.detail },
    });
    return { outcome: 'skipped', decision };
  }

  const closed = await timeTracking.closeShiftFromTruck(trx, shift, {
    clockOutAt: decision.clockOutAt, now, markReview: decision.markReview, autoCloseReason: decision.autoCloseReason || null, detail: decision.detail,
  });
  if (!closed) return null;

  const clockOutLabel = formatETTime(decision.clockOutAt);
  const dedupeKey = `${AUTO_CLOSE_CARD_TYPE}:${shift.id}`;
  const headline = 'Clocked out after your last stop';
  const cardInserted = await insertTechCard(trx, shift.technician_id, {
    dedupeKey,
    headline,
    message: `Your shift ended automatically at ${clockOutLabel} after your last stop. Worked later (fuel, supplies, or notes)? Tap Report missed time below.`,
    payload: { shift_id: shift.id, work_date: workDate, clock_out: decision.clockOutAt.toISOString() },
  });
  return { outcome: 'applied', decision, closed, techName: technician.name, cardInserted, dedupeKey, headline, clockOutLabel };
}

function hasActiveChildTimer(entries) {
  return entries.filter((e) => NON_SHIFT_ENTRY_TYPES.includes(e.entry_type) && e.status === 'active');
}

async function loadLockedShiftForClose(trx, { candidate, workDate, clock }) {
  await trx.raw(`SELECT pg_advisory_xact_lock_shared(${CLOSE_BARRIER_SQL})`);
  const { technician, entries } = await timeTracking.lockTruckStartDay(trx, candidate.technician_id, workDate);
  const lockNow = clock();
  if (!isBeforeCutoff(workDate, lockNow) || !technician || technician.active !== true) return null;
  if (String(technician.bouncie_imei || '').trim() !== String(candidate.bouncie_imei || '').trim()) return null;
  if (dayBeforeMapping(workDate, technician.bouncie_imei_changed_at)) return null;
  const shift = entries.find((e) => e.id === candidate.id && e.entry_type === 'shift' && e.status === 'active' && !e.clock_out);
  if (!shift || (shift.approval_status && shift.approval_status !== 'pending')) return null;
  const agreementOk = await hasCompletedIssuedRecord(
    trx, candidate.technician_id, VEHICLE_AGREEMENT_KEY, shift.clock_in, { completedBy: shift.clock_in },
  );
  if (!agreementOk) return null;
  const visitState = await loadDayVisitState(trx, candidate.technician_id, workDate);
  if (visitState.hasOpen || !visitState.completedVisits.length) return null;
  return { technician, entries, shift, visitState, lockNow };
}

async function applyShiftTransaction({ candidate, mode, workDate, clock }) {
  let committed = null;
  await db.transaction(async (trx) => {
    const locked = await loadLockedShiftForClose(trx, { candidate, workDate, clock });
    if (!locked) return;
    const { technician, entries, shift, visitState, lockNow } = locked;
    const tripData = await loadDayTripsAndEnds(trx, technician.bouncie_imei, new Date(shift.clock_in), lockNow);
    const shiftStartMs = new Date(shift.clock_in).getTime();
    const depResult = findDepartureFromCompletedStops({
      trips: tripData.trips,
      endedTripsMeta: tripData.endedTripsMeta,
      startedTrips: tripData.startedTrips,
      unnamedStartMs: tripData.unnamedStartMs,
      unmatchedTripEnds: tripData.unmatchedTripEnds,
      completedStops: visitState.completedVisits,
      workDate,
      shiftClockInMs: shiftStartMs,
      nowMs: lockNow.getTime(),
    });
    const activeChildren = hasActiveChildTimer(entries);
    if (activeChildren.length) {
      if (depResult.status === 'departed' && activeChildren.some((c) => new Date(c.clock_in).getTime() >= depResult.depTrip.startMs)) {
        committed = { outcome: 'active_timer_conflict', shiftId: shift.id, techName: technician.name, depAt: new Date(depResult.depTrip.startMs) };
      }
      return;
    }

    const realActivityAt = latestRealActivityAt({
      completedVisits: visitState.completedVisits, entries, workDate, shiftClockInMs: shiftStartMs, nowMs: lockNow.getTime(),
    });
    const decision = decideTruckClockOut({ shift, depResult, realActivityAt, now: lockNow });
    if (decision.action === 'waiting') return;
    committed = await commitClockOutDecision(trx, { mode, shift, technician, workDate, now: lockNow, decision });
  });
  return committed;
}

// Technician alerts are off (tech-alerts.js): the office hears of an ordinary automatic clock-out.
const tellOfficeOfClockOut = (technicianId, key, clockOutLabel) => require('./tech-alerts').tellOffice({
  technicianId, key, link: ALERT_LINK,
  say: (_who, tech) => `the truck clocked ${tech} out`, why: () => `Clocked out at ${clockOutLabel}, after the last stop`,
});

async function evaluateAndApplyShift(candidate, { mode, workDate, clock, raise, notifyTech }) {
  const preState = await loadDayVisitState(db, candidate.technician_id, workDate);
  if (preState.hasOpen || !preState.completedVisits.length) return { outcome: 'waiting' };

  const committed = await applyShiftTransaction({ candidate, mode, workDate, clock });
  if (!committed) return { outcome: 'waiting' };

  if (committed.outcome === 'active_timer_conflict') {
    if (mode !== 'live') return { outcome: 'waiting', bellSent: false };
    const bellSent = await raiseClockOutBell({
      technicianId: candidate.technician_id,
      techName: committed.techName,
      workDate,
      dedupeKey: `truck-end-active-timer:${committed.shiftId}`,
      action: 'check {first}\'s open work timer',
      why: `Truck left at ${formatETTime(committed.depAt)}, but a work timer is still running so auto clock-out waited.`,
      metadata: { shiftId: committed.shiftId },
    }, raise);
    return { outcome: 'waiting', bellSent };
  }
  if (committed.outcome !== 'applied') return committed;

  if (committed.cardInserted && !require('./tech-alerts').techAlertsOn()) {
    // A clock-out to review rings the office below.
    if (committed.decision.action !== 'clocked_out_review') {
      await tellOfficeOfClockOut(candidate.technician_id, committed.dedupeKey, committed.clockOutLabel);
    }
  } else if (committed.cardInserted) {
    if (notifyTech) await notifyTech(candidate.technician_id, { dedupeKey: committed.dedupeKey, headline: committed.headline });
    else await sendBestEffortPush(candidate.technician_id, { dedupeKey: committed.dedupeKey, headline: committed.headline });
  }
  if (committed.decision.action === 'clocked_out_review') {
    const mins = committed.decision.detail.minutes_after_departure;
    const bellSent = await raiseClockOutBell({
      technicianId: candidate.technician_id,
      techName: committed.techName,
      workDate,
      dedupeKey: `truck-end-review:${candidate.id}`,
      action: 'check {first}\'s auto clock-out',
      why: `Closed at ${committed.clockOutLabel} (truck left); last stop finished ${mins} min later — review extra time.`,
      metadata: { shiftId: candidate.id, minutesAfterDeparture: mins },
    }, raise);
    return { ...committed, bellSent };
  }
  return committed;
}

// The office's notice of a clock-out that could not be saved with it.
async function retryReviewBellIfMissing({ techId, shiftId, workDate, meta, raise }) {
  const review = meta?.mark_review === true;
  if (!review && require('./tech-alerts').techAlertsOn()) return 0;
  const dedupeKey = review ? `truck-end-review:${shiftId}` : `${AUTO_CLOSE_CARD_TYPE}:${shiftId}`;
  const existing = await db('notifications')
    .where({ recipient_type: 'admin' })
    .whereRaw("metadata->>'dedupeKey' = ?", [dedupeKey])
    .first('id');
  if (existing) return 0;
  const tech = await db('technicians').where({ id: techId }).first('id', 'name');
  if (!tech) return 0;
  const clockOutLabel = meta.clock_out ? formatETTime(new Date(meta.clock_out)) : 'truck departure';
  if (!review) return (await tellOfficeOfClockOut(techId, dedupeKey, clockOutLabel)) ? 1 : 0;
  const mins = meta.minutes_after_departure ?? '?';
  const sent = await raiseClockOutBell({
    technicianId: techId,
    techName: tech.name,
    workDate,
    dedupeKey,
    action: 'check {first}\'s auto clock-out',
    why: `Closed at ${clockOutLabel} (truck left); last stop finished ${mins} min later — review extra time.`,
    metadata: { shiftId, minutesAfterDeparture: mins },
  }, raise);
  return sent ? 1 : 0;
}

async function alertIfReopenedAfterClockOut({ techId, shiftId, workDate, raise, notifyTech }) {
  const [activeShift, openVisit, tech] = await Promise.all([
    db('time_entries').where({ technician_id: techId, entry_type: 'shift', status: 'active' }).first('id'),
    db('scheduled_services').where({ technician_id: techId, scheduled_date: workDate }).whereIn('status', OPEN_VISIT_STATUSES).first('id'),
    db('technicians').where({ id: techId, active: true }).first('id', 'name'),
  ]);
  if (activeShift || !openVisit || !tech) return 0;

  const sendNotice = notifyTech || sendTechCardOnlyNotice;
  await sendNotice(techId, {
    dedupeKey: `tech_auto_clock_out_reopen:${shiftId}`,
    headline: 'New stop added after clock-out',
    techAlert: 'tech_stop_added',
    message: 'A new stop is on your schedule after your automatic clock-out. Tap Clock in on Today or Report missed time below so your time is paid.',
    payload: { shift_id: shiftId, work_date: workDate },
  });
  const sent = await raiseClockOutBell({
    technicianId: techId,
    techName: tech.name,
    workDate,
    dedupeKey: `truck-end-new-visit:${techId}:${workDate}`,
    action: 'check {first}\'s added stop after clock-out',
    why: 'An open stop appeared after auto clock-out — confirm the extra time is paid.',
    metadata: { shiftId },
  }, raise);
  return sent ? 1 : 0;
}

async function checkPostCloseFollowUps({ workDate, technicianIds, raise, notifyTech }) {
  let bells = 0;
  const closedLogs = await db('audit_log')
    .where({ action: LIVE_AUDIT_ACTION, resource_type: 'time_entries' })
    .whereRaw("metadata->>'work_date' = ?", [workDate])
    .orderBy('created_at', 'desc')
    .limit(50)
    .select('resource_id', 'metadata');

  const seenTechs = new Set();
  for (const log of closedLogs) {
    const meta = typeof log.metadata === 'string' ? parsePayload(log.metadata) : (log.metadata || {});
    const techId = meta?.technician_id;
    if (!techId || meta?.work_date !== workDate) continue;
    if (technicianIds && !technicianIds.includes(techId)) continue;
    bells += await retryReviewBellIfMissing({ techId, shiftId: log.resource_id, workDate, meta, raise });
    if (seenTechs.has(techId)) continue;
    seenTechs.add(techId);
    bells += await alertIfReopenedAfterClockOut({ techId, shiftId: log.resource_id, workDate, raise, notifyTech });
  }
  return bells;
}

function loadActiveShiftCandidates(workDate, technicianIds) {
  let query = db('time_entries as te')
    .join('technicians as t', 't.id', 'te.technician_id')
    .where({ 'te.entry_type': 'shift', 'te.status': 'active', 't.active': true })
    .whereNull('te.clock_out')
    .whereNotNull('t.bouncie_imei')
    .whereRaw("TRIM(t.bouncie_imei) <> ''")
    .whereRaw("DATE(te.clock_in AT TIME ZONE 'America/New_York') = ?::date", [workDate])
    .orderBy('te.clock_in')
    .limit(BATCH)
    .select('te.id', 'te.technician_id', 'te.clock_in', 't.bouncie_imei');
  if (technicianIds && technicianIds.length) query = query.whereIn('te.technician_id', technicianIds);
  return query;
}

function recordCandidateOutcome(summary, result) {
  if (result.outcome === 'applied') summary.applied += 1;
  else if (result.outcome === 'shadow') summary.shadow += 1;
  else if (result.outcome === 'skipped') summary.skipped += 1;
  else summary.waiting += 1;
  if (result.bellSent) summary.bells += 1;
}

async function applyTruckClockOuts({ now, technicianIds, raise, notifyTech, env = process.env } = {}) {
  const mode = truckClockOutMode(env);
  const summary = { applied: 0, shadow: 0, skipped: 0, waiting: 0, bells: 0, errors: 0 };
  if (mode === 'off') return summary;
  if (await isStaffMaintenanceEnabled()) return summary;
  if (!isVerificationEnforced(env)) return { ...summary, unverifiedMode: true };

  const clock = now ? () => now : () => new Date();
  const startNow = clock();
  const workDate = staffWorkDate(startNow);
  if (!isBeforeCutoff(workDate, startNow)) return summary;

  const candidates = await loadActiveShiftCandidates(workDate, technicianIds);
  for (const candidate of candidates) {
    try {
      const result = await evaluateAndApplyShift(candidate, { mode, workDate, clock, raise, notifyTech });
      recordCandidateOutcome(summary, result);
    } catch (err) {
      summary.errors += 1;
      logger.error(`[truck-end] shift ${candidate.id} failed (${errTag(err)})`);
    }
  }

  if (mode === 'live') {
    try {
      summary.bells += await checkPostCloseFollowUps({ workDate, technicianIds, raise, notifyTech });
    } catch (err) {
      logger.error(`[truck-end] post-close follow-up check failed (${errTag(err)})`);
    }
  }
  return summary;
}

module.exports = {
  applyTruckClockOuts,
  decideTruckClockOut,
  findDepartureFromCompletedStops,
  latestRealActivityAt,
  resolveVisitDestination,
  dayBeforeMapping,
  buildClockOutAlertSpec,
  cutoffAt,
  isBeforeCutoff,
  isVerificationEnforced,
  sendTechCardOnlyNotice,
  OPEN_VISIT_STATUSES,
  LATE_COMPLETE_GRACE_MS,
  ENGINE_OFF_LAST_LOCATION_MAX_MS,
  STOP_DEPART_START_RADIUS_M,
  STOP_DEPART_LEAVE_RADIUS_M,
  HQ_RADIUS_M,
  SHADOW_AUDIT_ACTION,
  SKIP_AUDIT_ACTION,
  LIVE_AUDIT_ACTION,
  AUTO_CLOSE_CARD_TYPE,
};
