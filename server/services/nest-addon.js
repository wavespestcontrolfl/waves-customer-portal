/**
 * Mud Dauber Nest Removal added to a booked pest visit (GATE_MUD_DAUBER_ADDON, owner 2026-12-28: "Yes, 10 for each nest is
 * fine", on recurring and one-time pest visits). The customer picks how many nests; the technician sets how many were removed.
 *
 * The nests are ONE add-on line of that visit (scheduled_service_addons, catalog key mud_dauber_removal, pattern one_time so no
 * later visit of a plan copies it), priced at the count times $10, and the visit's price moves by exactly the same amount. The
 * visit's own completion bills it: nothing here charges, invoices or texts anyone.
 *
 * The line is named with its count ("Mud Dauber Nest Removal (3 nests)"), so the invoice, the job card and the office all show
 * it. The count is read back only when the name and the price agree; any other mud dauber line is the office's own and is
 * never offered or changed here. A change of NEST_PRICE must keep reading lines booked at the old one.
 *
 * Offered only where completing the visit bills the visit's own price to the customer, so the $10 is never lost or taken
 * twice: not a monthly membership, an annual prepay, a payer's account, a re-service, or a visit already paid or invoiced.
 */
const db = require('../models/db');
const { etDateString } = require('../utils/datetime-et');
const { dateOnlyString } = require('../utils/date-only');
const logger = require('./logger');
const { recordAuditEvent } = require('./audit-log');

const NEST_KEY = 'mud_dauber_removal';
const NEST_NAME = 'Mud Dauber Nest Removal';
const NEST_PRICE = 10;
const MAX_NESTS = 20;
const PEST_KEY_RE = /^(?:pest_general_\w+|one_time_pest_control)$/;
// A visit booked without a catalog service, by its name.
const PEST_NAME_RE = /^(?:(?:monthly|bi-?monthly|every other month|quarterly|one-?time|general) )?pest control(?: service)?$/i;
const UPCOMING = ['pending', 'confirmed'];
const PER_VISIT_LANES = new Set(['per_visit', 'per_application', 'one_time']);

const refusal = (status, message, code) => Object.assign(new Error(message), { status, statusCode: status, code, isOperational: true });
const cents = (value) => Math.round(Number(value) * 100);

const lineName = (count) => `${NEST_NAME} (${count} ${count === 1 ? 'nest' : 'nests'})`;

// The nests on a line: 0 for no line, null for a line that is not this feature's.
function countOf(line) {
  if (!line) return 0;
  const count = Number(/\((\d+) nests?\)$/.exec(line.service_name || '')?.[1] ?? NaN);
  return line.service_name === lineName(count) && cents(line.estimated_price) === cents(count * NEST_PRICE) ? count : null;
}

async function nestLines(conn, visitId) {
  return conn('scheduled_service_addons').where({ scheduled_service_id: visitId, service_key_snapshot: NEST_KEY });
}

async function isPestVisit(conn, visit) {
  const key = visit.service_key_snapshot
    || (visit.service_id && (await conn('services').where({ id: visit.service_id }).first('service_key'))?.service_key);
  return key ? PEST_KEY_RE.test(key) : PEST_NAME_RE.test(String(visit.service_type || '').trim());
}

// A plan's first visit can carry a frozen price that every later visit is priced from, less all of this visit's add-on lines:
// nests here would lower the whole plan. Those customers can add nests from their second visit on.
function pricesThePlan(visit) {
  const frozen = visit.recurring_template_overrides || {};
  return frozen.anchored_split_per_visit != null || frozen.estimated_price != null;
}

// Whether completing this visit bills its own price to this customer. Every unknown reads as no.
async function billsItsOwnPrice(conn, visit) {
  if (visit.is_callback === true || pricesThePlan(visit) || !(Number(visit.estimated_price) > 0) || !(await isPestVisit(conn, visit))) return false;
  const customer = await conn('customers').where({ id: visit.customer_id, active: true }).whereNull('deleted_at')
    .first('id', 'billing_mode', 'waveguard_tier', 'monthly_rate');
  if (!customer || !PER_VISIT_LANES.has(require('./billing-lane').resolveBillingLane(customer).mode)) return false;
  const { payerId } = await require('./payer').resolveForInvoice({
    database: conn, customerId: visit.customer_id, scheduledServiceId: visit.id, throwOnError: true,
  });
  if (payerId) return false;
  if ((await require('./annual-prepay-renewals').refreshableTermsForCustomer(visit.customer_id, conn)).length) return false;
  // A card held for a late-cancel fee (most one-time visits) is not money for the visit itself.
  const { findBillingCoveredVisits } = require('../routes/admin-schedule');
  return (await findBillingCoveredVisits(conn, [visit], { liveInvoice: true, feeRails: false })).size === 0;
}

// What the visit's nests are now: { count, unitPrice, max }, or null when they are not offered here.
async function readNests(conn, visit) {
  const lines = await nestLines(conn, visit.id);
  const count = lines.length > 1 ? null : countOf(lines[0]);
  if (count === null || !(await billsItsOwnPrice(conn, visit))) return null;
  return { line: lines[0] || null, offer: { count, unitPrice: NEST_PRICE, max: MAX_NESTS } };
}

const live = () => require('../config/feature-gates').mudDauberAddonLive();

// The visits a customer may change: upcoming, with a time, and not one the office still owns.
function customerCanChange(visit) {
  return UPCOMING.includes(visit.status) && dateOnlyString(visit.scheduled_date) >= etDateString()
    && !visit.held_at && !require('./scheduling/self-serve-notice').awaitingCustomerPick(visit)
    && !require('./call-booking-source-actions').isUnreviewedDispatchOwned(visit);
}

/** `{ nests }` for the customer's visit payload, or {} when they are not offered. A failed read never costs the page. */
async function nestField(visitId) {
  if (!live()) return {};
  try {
    const visit = await db('scheduled_services').where({ id: visitId }).first();
    const nests = visit && customerCanChange(visit) ? await readNests(db, visit) : null;
    return nests ? { nests: nests.offer } : {};
  } catch (err) {
    logger.warn(`[nest-addon] offer skipped for ${visitId}: ${err.message}`);
    return {};
  }
}

// `keepAtZero`: nests the technician did not remove stay on the visit at $0, so the closeout still names them.
async function writeLine(trx, visit, line, count, keepAtZero) {
  const price = count * NEST_PRICE;
  const table = () => trx('scheduled_service_addons');
  if (line && !count && !keepAtZero) await table().where({ id: line.id }).del();
  else if (line) await table().where({ id: line.id }).update({ service_name: lineName(count), estimated_price: price, base_price: price });
  else if (count) {
    const service = await trx('services').where({ service_key: NEST_KEY }).first('id', 'category');
    await table().insert({
      scheduled_service_id: visit.id, service_id: service?.id || null, service_name: lineName(count), estimated_price: price, base_price: price,
      service_key_snapshot: NEST_KEY, service_category_snapshot: service?.category || null, recurring_pattern: 'one_time',
    });
  }
  const total = (cents(visit.estimated_price) - cents(line?.estimated_price || 0) + cents(price)) / 100;
  await trx('scheduled_services').where({ id: visit.id }).update({ estimated_price: total, updated_at: trx.fn.now() });
}

function wholeCount(value) {
  if (!Number.isInteger(value) || value < 0 || value > MAX_NESTS) throw refusal(400, `Pick a number from 0 to ${MAX_NESTS}.`, 'NEST_COUNT');
  return value;
}

/**
 * Sets the visit's nests. `was` is the count the screen showed: a different one now is refused, so two screens cannot
 * overwrite each other. `canChange(visit)` is judged on the locked row.
 */
async function setNests({ visitId, customerId, count, was, actor, canChange, keepAtZero = false }) {
  const next = wholeCount(count);
  return db.transaction(async (trx) => {
    await trx('customers').where({ id: customerId }).forShare().first('id');
    const visit = await trx('scheduled_services').where({ id: visitId, customer_id: customerId }).forUpdate().first();
    const nests = visit && canChange(visit) ? await readNests(trx, visit) : null;
    if (!nests) throw refusal(409, 'This can no longer be changed online. Please call or text our office.', 'NESTS_UNAVAILABLE');
    if (nests.offer.count === next) return nests.offer;
    if (nests.offer.count !== was) throw refusal(409, 'This visit just changed. Please check it and try again.', 'CHANGED');
    await writeLine(trx, visit, nests.line, next, keepAtZero);
    await recordAuditEvent({
      ...actor, action: 'visit.nests_changed', resource_type: 'scheduled_service', resource_id: visit.id,
      metadata: { from: was, to: next, unit_price: NEST_PRICE }, critical: true, trx,
    });
    return { ...nests.offer, count: next };
  });
}

/** The customer adds, changes or removes nests on their upcoming visit. */
async function setCustomerNests({ visitId, customerId, count, was }) {
  if (!live()) throw refusal(404, 'Not found', 'NOT_FOUND');
  return setNests({ visitId, customerId, count, was, actor: { actor_type: 'customer', actor_id: customerId }, canChange: customerCanChange });
}

// The technician sets how many nests were removed before finishing: the visit must be open and already have nests.
const staffCanChange = (visit) => !['completed', 'cancelled', 'skipped', 'no_show', 'rescheduled'].includes(visit.status);

async function setRemovedNests(req) {
  const { technicianCurrentVisitFilter } = require('./technician-visit-scope');
  const visit = await technicianCurrentVisitFilter(req, db('scheduled_services').where('scheduled_services.id', req.params.id))
    .first('scheduled_services.id', 'scheduled_services.customer_id');
  if (!visit) throw refusal(404, 'Visit not found', 'NOT_FOUND');
  if (!(Number(req.body?.was) >= 0) || !(await nestLines(db, visit.id)).length) throw refusal(409, 'This visit has no nests to change.', 'NESTS_UNAVAILABLE');
  return setNests({
    visitId: visit.id, customerId: visit.customer_id, count: req.body.count, was: req.body.was, keepAtZero: true, canChange: staffCanChange,
    actor: { actor_type: req.techRole === 'admin' ? 'admin' : 'technician', actor_id: req.technicianId || null },
  });
}

/** What the closeout needs to count the nests on this add-on row, or {} for any other row. */
function closeoutNests(row, visitId) {
  const count = row.service_key_snapshot === NEST_KEY ? countOf(row) : null;
  return count === null ? {} : { nests: { visitId, count, unitPrice: NEST_PRICE, max: MAX_NESTS } };
}

const offTheBill = (row) => (closeoutNests(row).nests?.count === 0 ? { offTheBill: true } : {});

/** The customer routes' limiter: a few changes a minute for one customer or link. */
const nestLimiter = (keyGenerator) => require('express-rate-limit')({
  windowMs: 60 * 1000, max: 10, standardHeaders: true, legacyHeaders: false, keyGenerator,
  message: { error: 'Too many attempts. Please try again in a minute.' },
});

// Off, the routes are a plain 404 before any limiter or read.
const customerGuards = (keyGenerator) => [
  (req, res, next) => (live() ? next() : res.status(404).json({ error: 'Not found' })),
  nestLimiter(keyGenerator),
];

function sendNestError(err, res, next) {
  return err.isOperational ? res.status(err.status).json({ error: err.message, code: err.code }) : next(err);
}

module.exports = {
  NEST_KEY, NEST_PRICE, pricesThePlan, nestField, setCustomerNests, setRemovedNests, closeoutNests, offTheBill, customerGuards, sendNestError,
};
