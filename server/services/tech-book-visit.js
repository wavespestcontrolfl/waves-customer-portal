/**
 * A technician books a visit for the customer of a stop on their own route (owner 2026-12-26). It goes through the office's
 * own create handler with a short list of fields: the service, the day, the hour and a note. The visit is one-time, theirs,
 * at that stop's home and at the price the server gives, never a typed one. No confirmation goes out; the usual reminders
 * and the prep for a first roach, bed bug or flea visit do. Dark until GATE_TECH_BOOK_VISIT, because of those messages.
 */
const db = require('../models/db');
const logger = require('./logger');
const { isTechnicianRequest, technicianCurrentVisitFilter } = require('./technician-visit-scope');
const { recordAuditEvent } = require('./audit-log');
const { dateOnlyString } = require('../utils/date-only');
const { etDateString } = require('../utils/datetime-et');
const { resolveVisitPropertyScope, sameResolvedProperty } = require('./service-report/visit-property-scope');
const { normalizedStampedStreet } = require('./estimate-property-linkage');

const NOTE_LIMIT = 2000;
const CLOSED = ['cancelled', 'canceled', 'rescheduled', 'skipped', 'no_show'];
const refuse = (status, message) => { throw Object.assign(new Error(message), { status, statusCode: status, isOperational: true }); };
const cents = (value) => (value == null ? null : Math.round(Number(value) * 100));

async function ownStop(req, lock = (query) => query, conn = db) {
  if (!isTechnicianRequest(req) || !require('../config/feature-gates').techBookVisitLive()) refuse(404, 'Not found');
  const own = conn('scheduled_services').where({ 'scheduled_services.id': req.params.id });
  const stop = await lock(technicianCurrentVisitFilter(req, require('./visit-hold').excludeHeld(own, 'scheduled_services')))
    .first('id', 'customer_id', 'property_id', 'source_estimate_id', 'service_address_line1', 'service_address_line2', 'service_address_city', 'service_address_zip');
  if (!stop?.customer_id) refuse(404, 'Service not found');
  return stop;
}

// The saved home the stop is at: the one home its stamped address, link or estimate names. A linked home must still be at
// the stamped address (the office may have changed the home's address since). A stop with none of those is at the
// customer's only home (null: the create handler places it). Anything unclear goes to the office.
async function homeOf(stop) {
  await require('./customer-properties').soleActivePropertyId(stop.customer_id); // saves a first home that was never recorded
  const homes = await db('customer_properties').where({ customer_id: stop.customer_id, active: true })
    .select('id', 'address_line1', 'address_line2', 'city', 'zip', 'latitude', 'longitude');
  const { key, hasEvidence } = await resolveVisitPropertyScope(stop, db);
  if (!hasEvidence && homes.length < 2) return null;
  const at = homes.filter((home) => (!stop.property_id || home.id === stop.property_id)
    && sameResolvedProperty(key, normalizedStampedStreet(home.address_line1, home.address_line2, home.city, home.zip)));
  if (at.length !== 1) refuse(409, "This stop's address does not match one saved home. Ask the office to book it.");
  return at[0];
}

async function chosenVisit(req, serviceId, priceOf) {
  const stop = await ownStop(req);
  const home = await homeOf(stop);
  const service = /^[0-9a-f-]{36}$/i.test(String(serviceId || '')) && await db('services').where({ id: serviceId, is_active: true }).first();
  if (!service) refuse(400, 'Choose a service.');
  if (require('./pricing-engine/retired-sale-catalog').retiredSaleServiceKeys().has(service.service_key)) refuse(400, 'That service is no longer sold.');
  const customer = await db('customers').where({ id: stop.customer_id }).first();
  return { stop, service, home, ...await priceOf({ customer, service, propertyId: home?.id }) };
}

/** GET /admin/schedule/:id/next-visit?serviceId= */
async function quoteNextVisit(req, { priceOf }) {
  const { price, home } = await chosenVisit(req, req.query.serviceId, priceOf);
  // Where the open times are worked out from: the home the visit will be booked at. {} = the customer's own address.
  return { price, place: home ? { propertyId: home.id, lat: home.latitude, lng: home.longitude } : {} };
}

function whenOf({ date, start }) {
  const day = String(date || '');
  if (dateOnlyString(new Date(`${day}T00:00:00Z`)) !== day || day < etDateString()) refuse(400, 'Choose today or a later day.');
  if (!/^\d{2}:00$/.test(String(start || ''))) refuse(400, 'Choose a start time.');
  return { day, start };
}

// A second tap, or a retry after the signal dropped, must not book the visit twice. The create handler runs this under its
// customer lock.
async function assertNotBooked(trx, req, { stop, service, home, day }) {
  const same = trx('scheduled_services')
    .where({ customer_id: stop.customer_id, service_id: service.id, scheduled_date: day, technician_id: req.technicianId })
    .whereNotIn('status', CLOSED).whereNot({ id: stop.id });
  if (home) same.whereRaw('COALESCE(property_id, ?) = ?', [home.id, home.id]); // the same service at their other home is another visit
  if (await same.first('id')) refuse(409, 'This visit is already booked for that day.');
}

// The office may have moved, cancelled or held the stop meanwhile. Held for share to the commit, the customer's row first
// (docs/lock-order.md); a stop the office is changing right now is a refusal, never a wait.
async function assertStillTheirs(trx, req, stop) {
  await trx('customers').where({ id: stop.customer_id }).forKeyShare().first('id');
  const now = await ownStop(req, (query) => query.forShare('scheduled_services').noWait(), trx).catch((err) => {
    if (err.code === '55P03') refuse(409, 'The office is changing this stop. Try again.');
    throw err;
  });
  if (JSON.stringify(now) !== JSON.stringify(stop)) refuse(409, 'This stop changed. Close this and try again.');
}

/** POST /admin/schedule/:id/next-visit { serviceId, date, start, note, price } */
async function bookNextVisit(req, res, next, { priceOf, create }) {
  const { serviceId, date, start, note, price: shown } = req.body || {};
  const { day } = whenOf({ date, start });
  const { stop, service, home, price, listed } = await chosenVisit(req, serviceId, priceOf);
  if (cents(shown) !== cents(price)) refuse(409, 'The price changed. Check it and book again.');
  // Both checks run inside the create transaction (assertNoDuplicateAttempt).
  req.assertNotBooked = async (trx) => {
    await assertStillTheirs(trx, req, stop);
    await assertNotBooked(trx, req, { stop, service, home, day });
  };
  req.taggerOptions = { prepOnly: true };
  req.body = {
    customerId: stop.customer_id, technicianId: req.technicianId, propertyId: home?.id,
    serviceId: service.id, serviceType: service.name, scheduledDate: day, windowStart: start,
    internalNotes: String(note || '').trim().slice(0, NOTE_LIMIT) || undefined,
    expected_price: listed ?? undefined, sendConfirmation: false, sendConfirmationSms: false, sendTechNotification: false,
  };
  res.on('finish', () => {
    if (res.statusCode >= 300) return;
    recordAuditEvent({
      actor_type: 'technician', actor_id: req.technicianId, action: 'visit.booked_by_technician',
      resource_type: 'scheduled_service', resource_id: stop.id, metadata: { serviceId: service.id, date: day, start },
    }).catch((err) => logger.error(`[tech-book-visit] audit failed for stop ${stop.id}: ${err.message}`));
  });
  await create(req, res, next);
}

module.exports = { quoteNextVisit, bookNextVisit };
