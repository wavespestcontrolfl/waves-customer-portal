/**
 * A technician changes the plan of a customer on their own route (GATE_TECH_CHANGE_PLAN, owner 2026-12-26: "He should be able to
 * add a customer, changing a name, address, or plan", at "his prices", with an admin notification each time). It starts from one
 * of the plan's visits on their route and changes the coming ones, never a visit that is done or under way:
 *   - the price per visit: the office's own "this and following" edit, from the plan's next visit;
 *   - how often, for a general pest plan: the one-touch change (pest-frequency-change.js), with its refusals and its preview.
 * The customer is sent nothing.
 */
const db = require('../models/db');
const logger = require('./logger');
const { techChangePlanLive, isEnabled } = require('../config/feature-gates');
const { isTechnicianRequest, technicianCurrentVisitFilter } = require('./technician-visit-scope');
const { recordAuditEvent } = require('./audit-log');
const { duesCoverNewSeries } = require('./billing-lane');
const { priceFrom, money } = require('./tech-price-changes');
const { dateOnlyString } = require('../utils/date-only');
const { etDateString } = require('../utils/datetime-et');

const refuse = (statusCode, message) => { throw Object.assign(new Error(message), { status: statusCode, statusCode, isOperational: true }); };
const OFFICE = 'Ask the office to change how often for this plan.';

// The plan of the technician's own visit: its first visit, its customer and its next coming visit.
async function ownPlan(req) {
  if (!techChangePlanLive() || !isTechnicianRequest(req)) refuse(404, 'Not found');
  const stop = await technicianCurrentVisitFilter(req, db('scheduled_services').where({ 'scheduled_services.id': req.params.id }))
    .first('id', 'customer_id', 'service_type', 'is_recurring', 'recurring_parent_id');
  if (!stop) refuse(404, 'Service not found');
  if (!stop.is_recurring) refuse(409, 'This visit is not part of a plan.');
  const rootId = stop.recurring_parent_id || stop.id;
  const [root, customer, next] = await Promise.all([
    db('scheduled_services').where({ id: rootId }).first('id', 'recurring_pattern'),
    db('customers').where({ id: stop.customer_id }).whereNull('deleted_at').first(),
    db('scheduled_services').where((plan) => plan.where({ id: rootId }).orWhere({ recurring_parent_id: rootId }))
      .where({ is_recurring: true }).whereIn('status', ['pending', 'confirmed']).where('scheduled_date', '>=', etDateString())
      .orderBy('scheduled_date').orderBy('created_at')
      .first('id', 'scheduled_date', 'estimated_price', db.raw("(xmin::text || ':' || ctid::text) as row_version")),
  ]);
  if (!root || !customer) refuse(404, 'Service not found');
  if (!next) refuse(409, 'This plan has no coming visits. Ask the office.');
  if (duesCoverNewSeries(customer)) refuse(409, 'The monthly membership covers this plan. Ask the office to change it.');
  return { stop, root, customer, next, price: next.estimated_price == null ? null : Number(next.estimated_price) };
}

/** GET /admin/schedule/:id/plan */
async function readPlan(req) {
  const { stop, root, next, price } = await ownPlan(req);
  const repeats = await require('./pest-frequency-change').staffChoices(stop.customer_id, root.id);
  return { repeat: root.recurring_pattern, repeats, price, from: dateOnlyString(next.scheduled_date) };
}

async function ringPriceChange(req, { stop, next, was, price }) {
  const { fitAction, lookupCustomerName, shortDateET } = require('./admin-alert-names');
  const from = shortDateET(`${dateOnlyString(next.scheduled_date)}T12:00:00Z`);
  await require('./admin-alert-compose').raiseAdminAlert('billing', {
    area: 'Billing',
    action: fitAction('Billing', await lookupCustomerName(db, stop.customer_id), [(who) => `check ${who}'s new plan price`]),
    why: `${req.technician?.name || 'A technician'} changed the plan from ${money(was)} to ${money(price)} a visit.`,
    severity: 'needs-you',
    link: `/admin/customers?customerId=${stop.customer_id}`,
    subject: { type: 'visit', id: String(next.id) },
    doneWhen: 'admin_reviewed',
    who: 'person',
  }, {
    bell: true,
    detail: `${stop.service_type || 'Plan'}, from the ${from} visit on.`,
    dedupeKey: `tech-plan-price:${next.id}:${next.row_version}`,
    metadata: { technicianId: req.technicianId, customerId: stop.customer_id },
  });
}

async function changePrice(req, plan, price, updateVisitDetails) {
  const { stop, next, price: was } = plan;
  if (was === price) refuse(409, `The price is already ${money(price)}.`);
  if (!isEnabled('editApptPriceServiceScope')) refuse(409, 'Ask the office to change the price of a plan.');
  const saved = await updateVisitDetails({
    id: next.id,
    body: { estimatedPrice: price, expectedTotal: price, priceServiceScope: 'following' },
    actor: { technicianId: req.technicianId },
    approvedVisitVersion: next.row_version,
  });
  if (saved.status !== 200) return saved;
  // The price is saved: neither of these may fail the request.
  const steps = await Promise.allSettled([
    ringPriceChange(req, { stop, next, was, price }),
    recordAuditEvent({ actor_type: 'technician', actor_id: req.technicianId, action: 'plan.price_changed', resource_type: 'scheduled_service', resource_id: next.id, metadata: { from: was, to: price } }),
  ]);
  for (const step of steps) if (step.status === 'rejected') logger.error(`[tech-change-plan] visit ${next.id} by ${req.technicianId}: ${step.reason?.message}`);
  return { status: 200, json: { success: true } };
}

// Its refusals are worded for the customer's app. Without a `version` it answers what would change, and changes nothing.
async function changeFrequency(req, { stop, root }, { repeat, price, version }) {
  const Frequency = require('./pest-frequency-change');
  if (!(await Frequency.staffChoices(stop.customer_id, root.id)).includes(repeat)) refuse(409, `${OFFICE} A plan with a visit under way changes after that visit is done.`);
  const staff = { price, name: req.technician?.name || 'A technician', technicianId: req.technicianId };
  try {
    if (!version) return { status: 200, json: { preview: await Frequency.preview(stop.customer_id, repeat, { staff }) } };
    await Frequency.confirm(stop.customer_id, repeat, { version: String(version), staff });
    return { status: 200, json: { success: true } };
  } catch (err) {
    if (err.code === 'FREQUENCY_CHANGE_UNAVAILABLE') refuse(409, OFFICE);
    if (err.code === 'PREVIEW_CHANGED') refuse(409, 'The plan changed since you looked. Check the new dates and save again.');
    throw err;
  }
}

/** PUT /admin/schedule/:id/plan { repeat, price, was, version }. `was` is the price the screen showed. */
async function changePlan(req, updateVisitDetails) {
  const plan = await ownPlan(req);
  const { repeat, was = null, version } = req.body || {};
  const price = priceFrom(req.body?.price);
  if (plan.price !== was) refuse(409, `The price is now ${money(plan.price)}. Close this and open the plan again.`);
  if (repeat && repeat !== plan.root.recurring_pattern) return changeFrequency(req, plan, { repeat, price, version });
  return changePrice(req, plan, price, updateVisitDetails);
}

module.exports = { readPlan, changePlan };
