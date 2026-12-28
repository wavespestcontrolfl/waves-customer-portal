'use strict';
/**
 * "Finish Dana P.?" (owner 2026-12-23): the truck drove off while the visit is still marked On site. The technician
 * gets one card (Close out / I'm coming back) and one push whose tap opens that visit's closeout.
 *
 * The truck positions the Bouncie receiver already handles start a wait (after the arrival detector); 5 minutes after the
 * truck was last at the stop, the every-minute push sweep asks, if the visit is still open and the truck has not come back.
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
// The technician may be closing out from the truck (owner 2026-12-23: "5 minutes after the visit").
const ASK_AFTER_MS = 5 * 60 * 1000;
const WAITING_SQL = "payload->>'waiting' = 'true'";
const BANNER_LIFE_MS = 2 * 60 * 60 * 1000;

const msOf = (value) => (value ? new Date(value).getTime() : NaN);

async function loadVisit(id) {
  return db('scheduled_services as s')
    .leftJoin('customers as c', 'c.id', 's.customer_id')
    .where('s.id', id)
    .first(
      's.id', 's.visit_id', 's.customer_id', 's.technician_id', 's.status', 's.arrived_at', 's.scheduled_date',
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

// The visit this position says the truck has left; null = nothing to ask.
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
  if (await lastSeenAt(tech.bouncie_imei, stop, arrivedMs, pointMs) == null) return null;
  return { visit, dedupeKey };
}

async function sendPush(technicianId, { cardId, visit, dedupeKey, minutes, date, headline }) {
  const { forDevice, namedDeviceRows, deviceMap } = require('./tech-visit-notifications');
  const push = {
    title: headline, body: `On site ${minutes} min. Tap to close out.`, tag: dedupeKey, techAlert: 'tech_last_stop', alertRef: require('./shown-alerts').alertRef('card', cardId),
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

/** Starts the wait. Never throws: the receiver's own work must not feel a failure here. */
async function noteTruckPosition({ tech, techStatus, point, now = Date.now() }) {
  try {
    if (!techStatus?.current_job_id || techStatus.status !== 'on_site' || isStaffMaintenanceEnabled()) return;
    const left = await leftVisit({ tech, techStatus, point, now });
    if (!left) return;
    if (!isAssignable(await db('technicians').where({ id: tech.id }).first('id', 'employment_status', 'field_dispatchable'))) return;
    const { visit, dedupeKey } = left;
    // Hidden from every feed while it waits (tech-notice-scope.js).
    await db('tech_notifications').insert({
      technician_id: tech.id, type: TYPE, dedupe_key: dedupeKey, message: `Finish ${shortName(visit)}?`,
      payload: JSON.stringify({ visit_id: visit.id, scheduled_date: dateOnlyString(visit.scheduled_date), arrival: visit.arrival, waiting: true }),
    }).onConflict('dedupe_key').ignore();
  } catch (err) {
    logger.warn(`[truck-left-stop] failed for technician ${tech?.id}: ${err.code || err.name || 'error'}`);
  }
}

// One waiting question, looked at again: 'drop' (nothing left to ask; leaving again starts a new wait), 'wait', or the
// minutes the truck was on site.
async function answerFor(card, visit, now) {
  if (visit?.sending) return 'wait';
  if (!openHere(visit, card.technician_id) || visit.arrival !== card.payload.arrival) return 'drop';
  if (dateOnlyString(visit.scheduled_date) !== etDateString(new Date(now))) return 'drop';
  const tech = await db('technicians as t').leftJoin('tech_status as ts', 'ts.tech_id', 't.id').where('t.id', card.technician_id)
    .first('t.id', 't.employment_status', 't.field_dispatchable', 't.bouncie_imei', 'ts.lat', 'ts.lng');
  const stop = detector.extractDestination(visit);
  if (!isAssignable(tech) || !stop) return 'drop';
  // Back at the stop: a parked truck sends nothing new, so its last position says so.
  const away = detector.distanceMeters(tech.lat, tech.lng, stop.lat, stop.lng);
  if (away != null && away <= LEFT_M) return 'drop';
  const arrivedMs = msOf(visit.arrived_at);
  const leftMs = await lastSeenAt(tech.bouncie_imei, stop, arrivedMs, now);
  if (leftMs == null) return 'drop';
  return now - leftMs < ASK_AFTER_MS ? 'wait' : Math.max(1, Math.round((leftMs - arrivedMs) / 60000));
}

async function askOne(card, now) {
  const visit = await loadVisit(card.payload.visit_id);
  const answer = await answerFor(card, visit, now);
  if (answer === 'wait') return;
  // Only the run that ends the wait acts on it.
  const waiting = db('tech_notifications').where({ id: card.id }).whereRaw(WAITING_SQL);
  if (answer === 'drop') { await waiting.del(); return; }
  const { waiting: _over, ...payload } = card.payload;
  const shown = { payload: JSON.stringify({ ...payload, minutes: answer }), created_at: new Date(now), updated_at: new Date(now) };
  if (!require('./tech-alerts').techAlertsOn()) return tellOfficeOfLeftStop({ card, visit, waiting, shown, minutes: answer });
  if (await waiting.update(shown)) {
    await sendPush(card.technician_id, { cardId: card.id, visit, dedupeKey: card.dedupe_key, minutes: answer, date: payload.scheduled_date, headline: card.message });
  }
}

// Technician alerts are off (tech-alerts.js): the wait ends and the office is told in one write, or the question waits again.
function tellOfficeOfLeftStop({ card, visit, waiting, shown, minutes }) {
  return db.transaction(async (trx) => {
    if (!(await waiting.transacting(trx).update(shown))) return;
    const told = await require('./tech-alerts').tellOffice({
      trx, technicianId: card.technician_id, customerId: visit.customer_id, expiresAt: new Date(Date.now() + BANNER_LIFE_MS).toISOString(),
      customer: require('./admin-alert-names').fullName(visit) || 'a stop', key: card.dedupe_key, subject: { type: 'visit', id: String(visit.id) },
      say: (who, tech) => `${tech} left ${who} still open`, why: () => `On site ${minutes} min, and the visit is not closed out`,
      link: closeoutUrl(visit.id, card.payload.scheduled_date, minutes),
    });
    if (!told) throw new Error('the admin notification was not saved');
  });
}

// The office's notice (tech-alerts.js) goes the way the card does: the stop is closed, moved, arrived at again or someone else's.
async function closeAnsweredOfficeNotices() {
  const { LEFT_STOP_CLOSED_SQL } = require('./tech-notice-scope');
  const over = await db('tech_notifications').where({ type: TYPE }).whereRaw(LEFT_STOP_CLOSED_SQL).whereRaw("created_at > now() - interval '7 days'")
    .whereRaw(`EXISTS (SELECT 1 FROM notifications o WHERE o.recipient_type = 'admin' AND o.done_at IS NULL AND o.metadata->>'dedupeKey' = tech_notifications.dedupe_key)`)
    .pluck('dedupe_key');
  await require('./admin-alert-episodes').closeAdminAlertKeys(db, over, 'left_stop_over', { resolution: 'The stop was closed out, moved or arrived at again' });
}

/** Every minute (scheduler.js): shows and sends each question whose truck has been gone ASK_AFTER_MS. Never throws. */
async function askAboutLeftStops({ now = Date.now() } = {}) {
  if (isStaffMaintenanceEnabled()) return;
  try {
    await closeAnsweredOfficeNotices();
    const cards = await db('tech_notifications').where({ type: TYPE }).whereNull('dismissed_at').whereRaw(WAITING_SQL);
    for (const card of cards) {
      await askOne(card, now).catch((err) => logger.warn(`[truck-left-stop] ask failed for card ${card.id}: ${err.code || err.name || 'error'}`));
    }
  } catch (err) {
    logger.warn(`[truck-left-stop] ask sweep failed: ${err.code || err.name || 'error'}`);
  }
}

module.exports = { TYPE, LEFT_M, loadVisit, noteTruckPosition, askAboutLeftStops };
