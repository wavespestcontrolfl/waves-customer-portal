'use strict';
/**
 * "Finish Dana P.?" (owner 2026-12-23): the truck drove off while the visit is still marked On site. The technician
 * gets one card (Close out / I'm coming back) and one push whose tap opens that visit's closeout.
 *
 * Runs on the truck positions the Bouncie receiver already handles, after the arrival detector; no job of its own.
 * Staff only: nothing here reaches a customer, and it never changes the visit or the time clock.
 */
const db = require('../models/db');
const logger = require('./logger');
const detector = require('./gps-arrival-detector');
const { tripPointsFromPayload } = require('./bouncie-truck-stops');
const { isStaffMaintenanceEnabled } = require('../middleware/staff-maintenance');
const { arrivalSql } = require('./tech-notice-scope');
const { isAssignable } = require('./technician-eligibility');
const { dateOnlyString } = require('../utils/date-only');
const { etDateString } = require('../utils/datetime-et');

const TYPE = 'truck_left_stop';
// Parked at the stop, against its pin (truck-end-apply.js reads a departure from the same 250 m).
const AT_STOP_M = 250;
// Moving the truck along a long property is not leaving it.
const LEFT_M = 400;
const SAMPLE_MAX_AGE_MS = 10 * 60 * 1000;
const BANNER_LIFE_MS = 2 * 60 * 60 * 1000;

const msOf = (value) => (value ? new Date(value).getTime() : NaN);

async function loadVisit(id) {
  return db('scheduled_services as s')
    .leftJoin('customers as c', 'c.id', 's.customer_id')
    .where('s.id', id)
    .first(
      's.id', 's.visit_id', 's.technician_id', 's.status', 's.arrived_at', 's.scheduled_date',
      's.lat as service_lat', 's.lng as service_lng', 's.service_address_line1', 's.service_address_city', 's.service_address_zip',
      'c.address_line1 as customer_address_line1', 'c.city as customer_city', 'c.zip as customer_zip',
      'c.latitude as customer_latitude', 'c.longitude as customer_longitude', 'c.first_name', 'c.last_name',
      db.raw(`${arrivalSql('s')} as arrival`),
      // Closed, and waiting out its 60-second undo: the visit still reads On site.
      db.raw("EXISTS (SELECT 1 FROM staged_service_completions h WHERE h.scheduled_service_id = s.id AND h.status IN ('pending', 'committing')) as sending"),
    );
}

const openHere = (visit, technicianId) => visit?.status === 'on_site' && !visit.sending && String(visit.technician_id) === String(technicianId);

// The last moment between the arrival and this position that the truck was at the stop; null when it was never seen there (a wrong pin, or
// On site tapped down the road), so nobody is asked about a stop the truck did not leave.
async function lastSeenAt(imei, stop, arrivedMs, untilMs) {
  const rows = await db('bouncie_webhook_log')
    .where({ vehicle_imei: String(imei), event_type: 'trip-data' })
    .where('received_at', '>=', new Date(arrivedMs))
    .orderBy('id', 'desc').limit(500)
    .select('payload');
  const times = rows.flatMap((row) => tripPointsFromPayload(row.payload)?.points || [])
    .filter((p) => p.ms >= arrivedMs && p.ms <= untilMs && detector.distanceMeters(p.lat, p.lng, stop.lat, stop.lng) <= AT_STOP_M)
    .map((p) => p.ms);
  return times.length ? Math.max(...times) : null;
}

const shortName = (visit) => [visit.first_name, visit.last_name && `${visit.last_name.trim()[0]}.`].filter(Boolean).join(' ') || 'this visit';
const closeoutUrl = (id, date, minutes) => `/admin/dispatch?tab=schedule&date=${date}&completeService=${id}&completeSheet=1&onSiteMinutes=${minutes}`;

// The visit this position says the truck has left, with its minutes on site; null = nothing to ask.
async function leftVisit({ tech, techStatus, point, now }) {
  const pointMs = msOf(point.reported_at);
  // A parked truck's borrowed position, or an old one, says nothing about where the truck is now.
  if (point.position_source === 'last_location' || !(Math.abs(now - pointMs) <= SAMPLE_MAX_AGE_MS)) return null;
  // Delivered late: a newer position is already stored, and the truck may be back at the stop.
  if (msOf(techStatus.location_updated_at) > pointMs) return null;
  const visit = await loadVisit(techStatus.current_job_id);
  if (!openHere(visit, tech.id) || dateOnlyString(visit.scheduled_date) !== etDateString(new Date(now))) return null;
  const arrivedMs = msOf(visit.arrived_at);
  const stop = detector.extractDestination(visit);
  if (!stop || !(arrivedMs < pointMs)) return null;
  if (!(detector.distanceMeters(point.lat, point.lng, stop.lat, stop.lng) > LEFT_M)) return null;
  // Once per arrival; services at the same door share it.
  const dedupeKey = `${TYPE}:${visit.visit_id || visit.id}:${visit.arrival}`;
  if (await db('tech_notifications').where({ dedupe_key: dedupeKey }).first('id')) return null;
  const leftMs = await lastSeenAt(tech.bouncie_imei, stop, arrivedMs, pointMs);
  if (leftMs == null) return null;
  return { visit, dedupeKey, minutes: Math.max(1, Math.round((leftMs - arrivedMs) / 60000)) };
}

async function sendPush(technicianId, { visit, dedupeKey, minutes, date, headline }) {
  const { forDevice, namedDeviceRows, deviceMap } = require('./tech-visit-notifications');
  const push = {
    title: headline, body: `On site ${minutes} min. Tap to close out.`, tag: dedupeKey,
    url: closeoutUrl(visit.id, date, minutes), expiresAt: new Date(Date.now() + BANNER_LIFE_MS).toISOString(),
  };
  let named = new Map();
  // Asked again at each device: a visit closed meanwhile sends nothing. Only the technician's own Waves Admin app shows
  // the customer's name (tech-visit-notifications.js).
  const beforeHandoff = async () => {
    if (!openHere(await loadVisit(visit.id), technicianId)) return false;
    named = deviceMap(await namedDeviceRows(technicianId, db));
    return true;
  };
  await require('./push-notifications').sendToAdminUser(
    technicianId, forDevice(push, () => named, { ...push, title: 'Finish your last stop?' }), { beforeHandoff },
  );
}

/** Never throws: the receiver's own work must not feel a failure here. */
async function noteTruckPosition({ tech, techStatus, point, now = Date.now() }) {
  try {
    if (!techStatus?.current_job_id || techStatus.status !== 'on_site' || isStaffMaintenanceEnabled()) return;
    const left = await leftVisit({ tech, techStatus, point, now });
    if (!left) return;
    if (!isAssignable(await db('technicians').where({ id: tech.id }).first('id', 'employment_status', 'field_dispatchable'))) return;
    const { visit, dedupeKey, minutes } = left;
    const date = dateOnlyString(visit.scheduled_date);
    const headline = `Finish ${shortName(visit)}?`;
    const inserted = await db('tech_notifications').insert({
      technician_id: tech.id, type: TYPE, dedupe_key: dedupeKey, message: headline,
      payload: JSON.stringify({ visit_id: visit.id, scheduled_date: date, minutes, arrival: visit.arrival }),
    }).onConflict('dedupe_key').ignore().returning('id');
    if (inserted.length) await sendPush(tech.id, { visit, dedupeKey, minutes, date, headline });
  } catch (err) {
    logger.warn(`[truck-left-stop] failed for technician ${tech?.id}: ${err.code || err.name || 'error'}`);
  }
}

module.exports = { noteTruckPosition };
