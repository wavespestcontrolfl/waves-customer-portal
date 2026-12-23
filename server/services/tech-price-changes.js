/**
 * A technician changes the price of a visit on their own route (GATE_TECH_PRICE_CHANGES, owner 2026-12-23: "You might
 * need to edit prices", approved with a reason each time, a notification to the admins each time and no limit on the
 * amount). One visit, never the rest of its series.
 *
 * The save is the office's own price edit (updateVisitDetails, routes/admin-schedule.js), which owns the discount math,
 * the refusals for a visit already billed or being completed, and the row lock.
 */
const db = require('../models/db');
const logger = require('./logger');
const { techPriceChangesLive, isEnabled } = require('../config/feature-gates');
const { isTechnicianRequest, technicianCurrentVisitFilter } = require('./technician-visit-scope');
const { recordAuditEvent } = require('./audit-log');
const { dateOnlyString } = require('../utils/date-only');

const MAX_REASON = 200;
const MAX_PRICE = 99999999.99; // scheduled_services.estimated_price is numeric(10,2)
const money = (amount) => (amount == null ? 'no price' : `$${Number(amount).toFixed(2)}`);
const refuse = (statusCode, message) => { throw Object.assign(new Error(message), { statusCode, isOperational: true }); };

function priceFrom(value) {
  const price = typeof value === 'number' ? value : Number.NaN;
  const cents = Math.round(price * 100);
  if (!(price >= 0 && price <= MAX_PRICE) || Math.abs(price * 100 - cents) > 1e-6) refuse(422, 'Type a price, like 120 or 120.50.');
  return cents / 100;
}

function reasonFrom(value) {
  const reason = typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
  if (reason.length < 3) refuse(422, 'Say why the price changed.');
  if (reason.length > MAX_REASON) refuse(422, `Keep the reason under ${MAX_REASON} characters.`);
  return reason;
}

// The technician's own open visit, with the version the save must still find: a visit moved to someone else, or edited,
// after this read refuses under the save's lock.
async function ownVisit(req) {
  const visit = await technicianCurrentVisitFilter(req, db('scheduled_services').where({ 'scheduled_services.id': req.params.id }))
    .first('id', 'customer_id', 'service_type', 'scheduled_date', 'status', 'estimated_price', 'is_recurring', 'recurring_parent_id', db.raw("(xmin::text || ':' || ctid::text) as row_version"));
  if (!visit) refuse(404, 'Service not found');
  if (visit.status === 'completed') refuse(409, 'This visit is done. Ask the office to change its price.');
  return visit;
}

// The office save's own "this appointment only" for a repeating visit. Later visits are copied from the plan's first
// one, so without it a new price there would carry into the plan. Edit appointment sends it behind the same switch;
// with that off, the first visit's price stays with the office.
function thisVisitOnly(visit) {
  if (!visit.is_recurring) return {};
  if (isEnabled('editApptPriceServiceScope')) return { priceServiceScope: 'this_only' };
  if (!visit.recurring_parent_id) refuse(409, 'This is the first visit of a repeating plan. Ask the office to change its price.');
  return {};
}

async function tellAdmins(req, visit, price, reason) {
  const { fitAction, lookupCustomerName, shortDateET } = require('./admin-alert-names');
  const { raiseAdminAlert, breaksAlertRules, MAX_WHY_CHARS } = require('./admin-alert-compose');
  const change = `${money(visit.estimated_price)} to ${money(price)}`;
  const day = shortDateET(`${dateOnlyString(visit.scheduled_date)}T12:00:00Z`);
  const short = `${req.technician?.name || 'A technician'} changed the ${day} visit from ${change}`;
  const full = `${short}: ${reason}`;
  await raiseAdminAlert('billing', {
    area: 'Billing',
    action: fitAction('Billing', await lookupCustomerName(db, visit.customer_id), [(who) => `check ${who}'s new visit price`]),
    why: full.length <= MAX_WHY_CHARS && !breaksAlertRules(full) ? full : short,
    severity: 'needs-you',
    link: `/admin/customers?customerId=${visit.customer_id}`,
    subject: { type: 'visit', id: String(visit.id) },
    doneWhen: 'admin_reviewed',
    who: 'person',
  }, {
    bell: true,
    detail: `${visit.service_type || 'Visit'}, ${day}: ${change}.\nReason: ${reason}`,
    dedupeKey: `tech-price:${visit.id}:${visit.row_version}`,
    metadata: { technicianId: req.technicianId, customerId: visit.customer_id },
  });
}

const recordChange = (req, visit, price, reason) => recordAuditEvent({
  actor_type: 'technician',
  actor_id: req.technicianId,
  action: 'visit.price_changed',
  resource_type: 'scheduled_service',
  resource_id: visit.id,
  metadata: { from: visit.estimated_price == null ? null : Number(visit.estimated_price), to: price, reason },
});

/** PUT /admin/schedule/:id/price { price, was, reason }. `was` is the price the screen showed. */
async function changeVisitPrice(req, updateVisitDetails) {
  if (!techPriceChangesLive()) return { status: 404, json: { enabled: false } };
  if (!isTechnicianRequest(req)) refuse(403, 'Use Edit appointment to change a price.');
  const price = priceFrom(req.body?.price);
  const reason = reasonFrom(req.body?.reason);
  const visit = await ownVisit(req);
  const current = visit.estimated_price == null ? null : Number(visit.estimated_price);
  if (current === price) refuse(409, `The price is already ${money(price)}.`);
  if (current !== (req.body.was ?? null)) refuse(409, `The price is now ${money(current)}. Close this and open the visit again.`);
  const saved = await updateVisitDetails({
    id: visit.id,
    body: { estimatedPrice: price, expectedTotal: price, ...thisVisitOnly(visit) },
    actor: { technicianId: req.technicianId },
    approvedVisitVersion: visit.row_version,
  });
  if (saved.status !== 200) return saved;
  // The price is saved, so neither of these may fail the request.
  const after = await Promise.allSettled([tellAdmins(req, visit, price, reason), recordChange(req, visit, price, reason)]);
  for (const step of after) if (step.status === 'rejected') logger.error(`[tech-price] visit ${visit.id} by ${req.technicianId}: ${step.reason?.message}`);
  return { status: 200, json: { success: true, price } };
}

module.exports = { changeVisitPrice };
