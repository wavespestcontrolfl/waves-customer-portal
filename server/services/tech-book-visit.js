/**
 * A technician books a visit for the customer of a stop on their own route (owner 2026-12-26). It goes through the office's
 * own create handler with a short list of fields: the service, the day, the hour and a note. The visit is one-time, theirs,
 * at that stop's home and at the price the server gives. No confirmation goes out; the usual reminders
 * and the prep for a first roach, bed bug or flea visit do. Dark until GATE_TECH_BOOK_VISIT, because of those messages.
 *
 * GATE_TECH_BOOK_SERIES (owner 2026-12-26: "He should be able to move a whole recurring series or booking one", "he should
 * be able to do at his prices"): the visit may also repeat, and the technician may type the price. The admins get a bell
 * for either. A repeating plan is the office's own: same dates, billing and first-plan welcome text.
 */
const db = require('../models/db');
const logger = require('./logger');
const { isTechnicianRequest, technicianCurrentVisitFilter, addedByTechnicianFilter } = require('./technician-visit-scope');
const { recordAuditEvent } = require('./audit-log');
const { dateOnlyString } = require('../utils/date-only');
const { etDateString } = require('../utils/datetime-et');
const { resolveVisitPropertyScope, sameResolvedProperty } = require('./service-report/visit-property-scope');
const { normalizedStampedStreet } = require('./estimate-property-linkage');
const { priceFrom, money } = require('./tech-price-changes');

const NOTE_LIMIT = 2000;
// What a technician can choose, as the create handler takes it. Every 6 weeks is the office's own 42 days.
const REPEATS = {
  weekly: 'every week', biweekly: 'every 2 weeks', monthly: 'every month', every_6_weeks: 'every 6 weeks', bimonthly: 'every 2 months',
  quarterly: 'every 3 months', triannual: 'every 4 months', semiannual: 'every 6 months', annual: 'every year', seasonal_feb_oct: 'every month, February to October',
};
const CLOSED = ['cancelled', 'canceled', 'rescheduled', 'skipped', 'no_show'];
const refuse = (status, message) => { throw Object.assign(new Error(message), { status, statusCode: status, isOperational: true }); };
const cents = (value) => (value == null ? null : Math.round(Number(value) * 100));

const bookingLive = (req) => isTechnicianRequest(req) && require('../config/feature-gates').techBookVisitLive();
// A customer this technician added has no stop yet: the booking starts from the customer (`:customerId`), at their address.
const newCustomer = (req, customerId, conn) => addedByTechnicianFilter(req, conn('customers').where({ 'customers.id': customerId }));
// The technician the customer's Book button books for, or null when there is no such button.
const newCustomerBooker = async (req, customerId) => (bookingLive(req) && await newCustomer(req, customerId, db).first('customers.id') ? req.technicianId : null);

async function ownStop(req, lock = (query) => query, conn = db) {
  if (!bookingLive(req)) refuse(404, 'Not found');
  if (req.params.customerId) {
    const added = await lock(newCustomer(req, req.params.customerId, conn), 'customers').first('customers.id as customer_id', 'address_line1', 'address_line2', 'city', 'zip');
    return added || refuse(404, 'Customer not found');
  }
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

const plansLive = () => require('../config/feature-gates').techBookSeriesLive();
// The request's own repeat and price, both only while the switch is on: { repeat, own } with undefined for "not chosen".
function planOf({ repeat, ownPrice }) {
  const typed = ownPrice !== undefined && ownPrice !== null;
  if (!repeat && !typed) return {};
  if (!plansLive()) refuse(403, 'Ask the office to book a plan or change a price.');
  if (repeat && !Object.hasOwn(REPEATS, repeat)) refuse(400, 'Choose how often.');
  return { repeat: repeat || undefined, own: typed ? priceFrom(ownPrice) : undefined };
}

async function chosenVisit(req, { serviceId, repeat, day }, priceOf) {
  const stop = await ownStop(req);
  const home = await homeOf(stop);
  const service = /^[0-9a-f-]{36}$/i.test(String(serviceId || '')) && await db('services').where({ id: serviceId, is_active: true }).first();
  if (!service) refuse(400, 'Choose a service.');
  if (require('./pricing-engine/retired-sale-catalog').retiredSaleServiceKeys().has(service.service_key)) refuse(400, 'That service is no longer sold.');
  const customer = await db('customers').where({ id: stop.customer_id }).first();
  // A monthly member's dues pay for a repeating plan: it has no price of its own.
  const covered = Boolean(repeat) && require('./billing-lane').duesCoverNewSeries(customer);
  const priced = await priceOf({ customer, service, propertyId: home?.id, isRecurring: Boolean(repeat), scheduledDate: day });
  return { stop, customer, service, home, covered, ...priced, ...(covered ? { price: null } : {}) };
}

/** GET /admin/schedule/:id/next-visit?serviceId=&repeat= */
async function quoteNextVisit(req, { priceOf }) {
  const { repeat } = planOf(req.query);
  const { price, home, covered } = await chosenVisit(req, { serviceId: req.query.serviceId, repeat, day: etDateString() }, priceOf);
  // Where the open times are worked out from: the home the visit will be booked at. {} = the customer's own address.
  return { price, ...(plansLive() ? { plans: true, covered } : {}), place: home ? { propertyId: home.id, lat: home.latitude, lng: home.longitude } : {} };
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
    .whereNotIn('status', CLOSED);
  if (stop.id) same.whereNot({ id: stop.id });
  if (home) same.whereRaw('COALESCE(property_id, ?) = ?', [home.id, home.id]); // the same service at their other home is another visit
  if (await same.first('id')) refuse(409, 'This visit is already booked for that day.');
}

// The office may have moved, cancelled or held the stop meanwhile. Held for share to the commit, the customer's row first
// (docs/lock-order.md); a stop the office is changing right now is a refusal, never a wait.
async function assertStillTheirs(trx, req, stop) {
  await trx('customers').where({ id: stop.customer_id }).forKeyShare().first('id');
  const now = await ownStop(req, (query, table = 'scheduled_services') => query.forShare(table).noWait(), trx).catch((err) => {
    if (err.code === '55P03') refuse(409, 'The office is changing this stop. Try again.');
    throw err;
  });
  if (JSON.stringify(now) !== JSON.stringify(stop)) refuse(409, 'This stop changed. Close this and try again.');
}

// The create handler's fields for the choices above. `listed` is the figure it checks against expected_price.
function planFields({ repeat, own, listed }) {
  const price = own === undefined ? { expected_price: listed ?? undefined } : { expected_price: own, primaryLinePrice: own, estimatedPrice: own };
  if (!repeat) return price;
  const pattern = repeat === 'every_6_weeks' ? { recurringPattern: 'custom', recurringIntervalDays: 42 } : { recurringPattern: repeat };
  return { ...price, ...pattern, isRecurring: true, recurringOngoing: true };
}

async function ringAdmins(req, { stop, service, day, price, covered, bookedId }, { repeat, own }) {
  const { fitAction, lookupCustomerName, shortDateET } = require('./admin-alert-names');
  const first = shortDateET(`${day}T12:00:00Z`);
  const priceLine = own === undefined ? `Price: ${money(price)}.` : `Price: ${money(own)}, set by the technician. The usual price: ${money(price)}.`;
  await require('./admin-alert-compose').raiseAdminAlert('schedule', {
    area: 'Schedule',
    action: fitAction('Schedule', await lookupCustomerName(db, stop.customer_id), [(who) => `check ${who}'s new ${repeat ? 'plan' : 'visit'}`]),
    why: `${req.technician?.name || 'A technician'} booked ${repeat ? `a plan from ${first}, ${REPEATS[repeat]}` : `a visit on ${first} at a price they set`}.`,
    severity: 'needs-you',
    link: `/admin/customers?customerId=${stop.customer_id}`,
    subject: stop.id ? { type: 'visit', id: String(stop.id) } : { type: 'customer', id: String(stop.customer_id) },
    doneWhen: 'admin_reviewed',
    who: 'person',
  }, {
    bell: true,
    detail: `${service.name}, ${first}.\n${covered ? 'The monthly membership covers it.' : priceLine}`,
    dedupeKey: `tech-book:${bookedId}`, // a visit booked again after a cancel is a new one
    metadata: { technicianId: req.technicianId, customerId: stop.customer_id },
  });
}

// Runs after the visit is saved, so a failure here is logged and never undoes it.
function reportBooking(req, chosen, plan) {
  const { stop, service, day } = chosen;
  const steps = [recordAuditEvent({
    actor_type: 'technician', actor_id: req.technicianId, action: 'visit.booked_by_technician',
    resource_type: stop.id ? 'scheduled_service' : 'customer', resource_id: stop.id || stop.customer_id, metadata: { serviceId: service.id, date: day, start: chosen.start, ...plan },
  })];
  if (plan.repeat || plan.own !== undefined) steps.push(ringAdmins(req, chosen, plan));
  for (const step of steps) step.catch((err) => logger.error(`[tech-book-visit] report failed for ${stop.id || stop.customer_id}: ${err.message}`));
}

// `propertyId`, when sent, is the home the technician was shown (null: the customer's own address, no saved home).
function assertSameHome({ propertyId }, home) {
  if (propertyId !== undefined && propertyId !== (home?.id ?? null)) refuse(409, 'The home for this visit changed. Check it and book again.');
}

/** POST /admin/schedule/:id/next-visit { serviceId, date, start, note, price, repeat, ownPrice, propertyId }. `price` is the one shown. */
async function bookNextVisit(req, res, next, { priceOf, create }) {
  const { serviceId, date, start, note, price: shown } = req.body || {};
  const { day } = whenOf({ date, start });
  const plan = planOf(req.body);
  const chosen = await chosenVisit(req, { serviceId, repeat: plan.repeat, day }, priceOf);
  const { stop, service, home, price, listed, covered } = chosen;
  if (covered) delete plan.own;
  if (cents(shown) !== cents(price)) refuse(409, 'The price changed. Check it and book again.');
  assertSameHome(req.body, home);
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
    ...planFields({ ...plan, listed }), sendConfirmation: false, sendConfirmationSms: false, sendTechNotification: false,
    createInvoice: plansLive() || undefined, // as the office's form sends it: the finished visit is billed
  };
  let bookedId;
  const answer = res.json.bind(res);
  res.json = (body) => { bookedId = body?.id; return answer(body); };
  res.on('finish', () => {
    if (res.statusCode < 300) reportBooking(req, { ...chosen, day, start, bookedId }, plan);
  });
  await create(req, res, next);
}

module.exports = { quoteNextVisit, bookNextVisit, newCustomerBooker };
