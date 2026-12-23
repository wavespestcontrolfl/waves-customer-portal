'use strict';
/**
 * When the evening "visits still open" reminder may reach a technician (owner 2026-12-23): parked, not driving, not in
 * the middle of a service, and with no stop left to run. Asked every 2 minutes from 6 PM (tech-open-visit-nudge.js).
 *
 * The engine state comes from the tracker's own trip events. tech_status keeps "en route" and "on site" after the truck
 * parks, and a trip-end with no position never reaches vehicle_locations, so neither says the truck is parked.
 * Read-only.
 */
const db = require('../models/db');
const detector = require('./gps-arrival-detector');
const RouteOptimizer = require('./route-optimizer');
const { pointFromPayload, tripEndTime, tripIdentity, tripStartTime } = require('./bouncie-payload');
const { parsePayload, tripPointsFromPayload } = require('./bouncie-truck-stops');
const { dayBeforeMapping, etDayBounds, loadHomeBase } = require('./visit-gps-context');
const { isVisitWindowEnded } = require('./closeout-sweeper');
const { LEFT_M, TYPE: LEFT_STOP_TYPE, loadVisit } = require('./truck-left-stop');
const { endOfETDay, etDateString, etParts } = require('../utils/datetime-et');

const MIN = 60 * 1000;
const START_MINUTE = 18 * 60;
// A technician whose truck says nothing is reminded at the old time.
const NO_TRUCK_MINUTE = 19 * 60;
// Still driving or working by now: the card alone, with nothing on the phone.
const QUIET_MINUTE = 21 * 60 + 30;
const END_MINUTE = 22 * 60;
const HOME_RADIUS_M = 250;
const PARKED_AT_HOME_MS = 2 * MIN;
const PARKED_ELSEWHERE_MS = 10 * MIN;
// A trip with no news for this long lost its trip-end: nobody knows where the truck is.
const TRIP_SILENT_MS = 30 * MIN;
// The truck's last position still says where it parked (webhooks-bouncie.js reads the same 10 minutes).
const LAST_POINT_MS = 10 * MIN;
const LEFT_STOP_QUIET_MS = 30 * MIN;
const EVENTS_READ = 200;

const etMinute = (now) => { const { hour, minute } = etParts(now); return hour * 60 + minute; };
const inEveningHours = (now) => etMinute(now) >= START_MINUTE && etMinute(now) < END_MINUTE;

// One tracker event: the trip, when it happened, and where. A trip-end with no readable time counts from its receipt.
function readEvent(row) {
  const payload = parsePayload(row.payload) || {};
  const trip = tripIdentity(payload);
  if (row.event_type === 'trip-data') {
    const last = (tripPointsFromPayload(payload)?.points || []).reduce((a, b) => (a && a.ms >= b.ms ? a : b), null);
    return { trip, ms: last ? last.ms : NaN, point: last };
  }
  const ended = row.event_type === 'trip-end';
  const at = Date.parse(String(ended ? tripEndTime(payload) : tripStartTime(payload)));
  return { trip, ended, ms: Number.isFinite(at) ? at : new Date(row.received_at).getTime(), point: ended ? pointFromPayload(payload, 'trip-end') : null };
}

// Today's last word from the truck: { moving: true }, { parkedMs, point } (point null when unknown), or null when the
// tracker cannot say.
function truckStateFrom(rows, nowMs) {
  const latest = (events) => events.reduce((a, b) => (a && a.ms >= b.ms ? a : b), null);
  const events = rows.map(readEvent).filter((e) => Number.isFinite(e.ms) && e.ms <= nowMs + MIN);
  const end = latest(events.filter((e) => e.ended));
  const endedTrips = new Set(events.filter((e) => e.ended && e.trip).map((e) => e.trip));
  // A batch of an ended trip that came late is not a new drive.
  const drive = latest(events.filter((e) => !e.ended && !endedTrips.has(e.trip) && !(end && e.ms <= end.ms)));
  if (drive) return nowMs - drive.ms > TRIP_SILENT_MS ? null : { moving: true };
  if (!end) return null;
  const last = latest(events.filter((e) => e.point && !e.ended));
  const point = end.point || (last && end.ms - last.ms <= LAST_POINT_MS ? last.point : null);
  return { parkedMs: end.ms, point };
}

async function truckState(tech, now) {
  const today = etDateString(now);
  // A tracker moved to this technician today may still speak for someone else's truck.
  if (!tech?.bouncie_imei || dayBeforeMapping(today, tech.bouncie_imei_changed_at)) return null;
  const rows = await db('bouncie_webhook_log')
    .where({ vehicle_imei: String(tech.bouncie_imei) })
    .whereIn('event_type', ['trip-start', 'trip-data', 'trip-end'])
    .where('received_at', '>=', new Date(etDayBounds(today).startMs))
    .orderBy('id', 'desc').limit(EVENTS_READ)
    .select('event_type', 'payload', 'received_at');
  return truckStateFrom(rows, now.getTime());
}

// The place most of the truck's days begin (the technician's own home), or the shop.
async function isHome(tech, point, now) {
  if (!point) return false;
  const near = (place) => {
    const away = place ? detector.distanceMeters(point.lat, point.lng, place.lat, place.lng) : null;
    return away != null && away <= HOME_RADIUS_M;
  };
  return near(RouteOptimizer.HQ) || near(await loadHomeBase(db, tech.bouncie_imei, now, tech.bouncie_imei_changed_at));
}

// Parked at a stop still marked On site is working there. With no pin or no position nobody can tell, so it counts too.
const mayBeAt = (visit, point) => {
  const stop = detector.extractDestination(visit);
  const away = stop && point ? detector.distanceMeters(point.lat, point.lng, stop.lat, stop.lng) : null;
  return away == null || away <= LEFT_M;
};

// A stop not begun, or on the way, whose 2-hour arrival window is still running.
const isAhead = (visit, today, now) => visit.status !== 'on_site' && !isVisitWindowEnded({ ...visit, scheduled_date: today }, now);

/** 'send' (now), 'wait' (ask again), or 'quiet' (the card without a push). */
async function eveningTiming(technicianId, now) {
  const minute = etMinute(now);
  if (minute >= QUIET_MINUTE) return 'quiet';
  const open = await require('./tech-open-visit-nudge').findOpenVisitsToday(endOfETDay(now), technicianId);
  if (open.some((visit) => isAhead(visit, etDateString(now), now))) return 'wait';
  // "Finish Dana P.?" was just asked, or is about to be.
  const justAsked = await db('tech_notifications').where({ technician_id: technicianId, type: LEFT_STOP_TYPE })
    .where('created_at', '>', new Date(now.getTime() - LEFT_STOP_QUIET_MS)).first('id');
  if (justAsked) return 'wait';
  const onSite = await Promise.all(open.filter((visit) => visit.status === 'on_site').map((visit) => loadVisit(visit.visit_id)));
  // Closed out a moment ago, and waiting out its 60-second undo.
  if (onSite.some((visit) => visit?.sending)) return 'wait';

  const tech = await db('technicians').where({ id: technicianId }).first('bouncie_imei', 'bouncie_imei_changed_at');
  const truck = await truckState(tech, now);
  if (!truck) return minute >= NO_TRUCK_MINUTE ? 'send' : 'wait';
  if (truck.moving) return 'wait';
  const parkedFor = now.getTime() - truck.parkedMs;
  if (await isHome(tech, truck.point, now)) return parkedFor >= PARKED_AT_HOME_MS ? 'send' : 'wait';
  if (parkedFor < PARKED_ELSEWHERE_MS || onSite.some((visit) => mayBeAt(visit, truck.point))) return 'wait';
  return 'send';
}

module.exports = { eveningTiming, inEveningHours };
