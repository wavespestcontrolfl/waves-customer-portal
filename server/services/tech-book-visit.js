/**
 * A technician books a visit for the customer of a stop on their own route (owner 2026-12-26). It goes through the office's
 * own create handler with a short list of fields: the service, the day, the hour and a note. The visit is one-time, theirs,
 * at that stop's home and at the price the server gives, never a typed one. No confirmation goes out; the usual reminders
 * come later. Dark until GATE_TECH_BOOK_VISIT, because of those reminders.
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

async function ownStop(req) {
  if (!isTechnicianRequest(req) || !require('../config/feature-gates').techBookVisitLive()) refuse(404, 'Not found');
  const own = db('scheduled_services').where({ 'scheduled_services.id': req.params.id });
  const stop = await technicianCurrentVisitFilter(req, require('./visit-hold').excludeHeld(own, 'scheduled_services'))
    .first('id', 'customer_id', 'property_id', 'source_estimate_id', 'service_address_line1', 'service_address_line2', 'service_address_city', 'service_address_zip');
  if (!stop?.customer_id) refuse(404, 'Service not found');
  return stop;
}

// The saved home the stop is at: its own link, else the one home its stamped address or its estimate names. A stop with
// neither is at the customer's only home (undefined: the create handler places it). Anything unclear goes to the office.
async function homeOf(stop) {
  if (stop.property_id) return stop.property_id;
  await require('./customer-properties').soleActivePropertyId(stop.customer_id); // saves a first home that was never recorded
  const homes = await db('customer_properties').where({ customer_id: stop.customer_id, active: true }).select('id', 'address_line1', 'address_line2', 'city', 'zip');
  const { key, hasEvidence } = await resolveVisitPropertyScope(stop, db);
  if (!hasEvidence && homes.length < 2) return undefined;
  const at = homes.filter((home) => sameResolvedProperty(key, normalizedStampedStreet(home.address_line1, home.address_line2, home.city, home.zip)));
  if (at.length !== 1) refuse(409, "This stop's address does not match one saved home. Ask the office to book it.");
  return at[0].id;
}

async function chosenVisit(req, serviceId, priceOf) {
  const stop = await ownStop(req);
  const propertyId = await homeOf(stop);
  const service = /^[0-9a-f-]{36}$/i.test(String(serviceId || '')) && await db('services').where({ id: serviceId, is_active: true }).first();
  if (!service) refuse(400, 'Choose a service.');
  if (require('./pricing-engine/retired-sale-catalog').retiredSaleServiceKeys().has(service.service_key)) refuse(400, 'That service is no longer sold.');
  const customer = await db('customers').where({ id: stop.customer_id }).first();
  return { stop, service, propertyId, ...await priceOf({ customer, service, propertyId }) };
}

/** GET /admin/schedule/:id/next-visit?serviceId= */
async function quoteNextVisit(req, { priceOf }) {
  const { price } = await chosenVisit(req, req.query.serviceId, priceOf);
  return { price };
}

function whenOf({ date, start }) {
  const day = String(date || '');
  if (dateOnlyString(new Date(`${day}T00:00:00Z`)) !== day || day < etDateString()) refuse(400, 'Choose today or a later day.');
  if (!/^\d{2}:00$/.test(String(start || ''))) refuse(400, 'Choose a start time.');
  return { day, start };
}

// A second tap, or a retry after the signal dropped, must not book the visit twice. The create handler runs this under its
// customer lock.
async function assertNotBooked(trx, req, { stop, service, day }) {
  const same = await trx('scheduled_services')
    .where({ customer_id: stop.customer_id, service_id: service.id, scheduled_date: day, technician_id: req.technicianId })
    .whereNotIn('status', CLOSED).whereNot({ id: stop.id }).first('id');
  if (same) refuse(409, 'This visit is already booked for that day.');
}

/** POST /admin/schedule/:id/next-visit { serviceId, date, start, note, price } */
async function bookNextVisit(req, res, next, { priceOf, create }) {
  const { serviceId, date, start, note, price: shown } = req.body || {};
  const { day } = whenOf({ date, start });
  const { stop, service, propertyId, price, listed } = await chosenVisit(req, serviceId, priceOf);
  if (cents(shown) !== cents(price)) refuse(409, 'The price changed. Check it and book again.');
  req.assertNotBooked = (trx) => assertNotBooked(trx, req, { stop, service, day });
  req.body = {
    customerId: stop.customer_id, technicianId: req.technicianId, propertyId,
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
