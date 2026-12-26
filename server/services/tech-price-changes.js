/**
 * A technician changes the price of a visit on their own route, or adds an item or discount at its checkout
 * (GATE_TECH_PRICE_CHANGES, owner 2026-12-23: "You might need to edit prices", approved with a reason each time, a
 * notification to the admins each time and no limit on the amount). One visit, never the rest of its series.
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
const refuse = (statusCode, message) => { throw Object.assign(new Error(message), { status: statusCode, statusCode, isOperational: true }); };

function priceFrom(value) {
  const price = typeof value === 'number' ? value : Number.NaN;
  const cents = Math.round(price * 100);
  if (!(price >= 0 && price <= MAX_PRICE) || Math.abs(price * 100 - cents) > 1e-6) refuse(422, 'Type a price, like 120 or 120.50.');
  return cents / 100;
}

function reasonFrom(value, ask) {
  const reason = typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
  if (reason.length < 3) refuse(422, ask);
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

// `did` finishes "<Technician> ..." from the visit's day; `check` is what the admin opens it to see.
async function tellAdmins(req, visit, { did, check, detail, reason, dedupeKey }) {
  const { fitAction, lookupCustomerName, shortDateET } = require('./admin-alert-names');
  const { raiseAdminAlert, breaksAlertRules, MAX_WHY_CHARS } = require('./admin-alert-compose');
  const day = shortDateET(`${dateOnlyString(visit.scheduled_date)}T12:00:00Z`);
  const short = `${req.technician?.name || 'A technician'} ${did(day)}`;
  const full = `${short}: ${reason}`;
  await raiseAdminAlert('billing', {
    area: 'Billing',
    action: fitAction('Billing', await lookupCustomerName(db, visit.customer_id), [(who) => `check ${who}'s ${check}`]),
    why: full.length <= MAX_WHY_CHARS && !breaksAlertRules(full) ? full : short,
    severity: 'needs-you',
    link: `/admin/customers?customerId=${visit.customer_id}`,
    subject: { type: 'visit', id: String(visit.id) },
    doneWhen: 'admin_reviewed',
    who: 'person',
  }, {
    bell: true,
    detail: `${visit.service_type || 'Visit'}, ${day}: ${detail}.\nReason: ${reason}`,
    dedupeKey,
    metadata: { technicianId: req.technicianId, customerId: visit.customer_id },
  });
}

// The price or the invoice is already saved, so neither of these may fail the request.
async function report(req, visit, bell, action, metadata) {
  const steps = await Promise.allSettled([
    tellAdmins(req, visit, bell),
    recordAuditEvent({ actor_type: 'technician', actor_id: req.technicianId, action, resource_type: 'scheduled_service', resource_id: visit.id, metadata }),
  ]);
  for (const step of steps) if (step.status === 'rejected') logger.error(`[tech-price] visit ${visit.id} by ${req.technicianId}: ${step.reason?.message}`);
}

/** PUT /admin/schedule/:id/price { price, was, reason }. `was` is the price the screen showed. */
async function changeVisitPrice(req, updateVisitDetails) {
  if (!techPriceChangesLive()) return { status: 404, json: { enabled: false } };
  if (!isTechnicianRequest(req)) refuse(403, 'Use Edit appointment to change a price.');
  const price = priceFrom(req.body?.price);
  const reason = reasonFrom(req.body?.reason, 'Say why the price changed.');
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
  const change = `${money(current)} to ${money(price)}`;
  await report(req, visit, {
    did: (day) => `changed the ${day} visit from ${change}`, check: 'new visit price', detail: change, reason,
    dedupeKey: `tech-price:${visit.id}:${visit.row_version}`,
  }, 'visit.price_changed', { from: current, to: price, reason });
  return { status: 200, json: { success: true, price } };
}

/** GET /admin/schedule/:id/checkout-services: what Add Service offers at this visit's checkout, office and technician alike. */
async function checkoutServices(req) {
  if (isTechnicianRequest(req) && !techPriceChangesLive()) refuse(403, 'Only admins can add extra items or discounts during checkout.');
  const visit = await technicianCurrentVisitFilter(req, db('scheduled_services').where({ 'scheduled_services.id': req.params.id })).first('customer_id');
  if (!visit) refuse(404, 'Service not found');
  // A service no longer sold is offered only to a customer already on that plan.
  const { services } = await require('./service-library').getServices({ isActive: true, sellable: true, sellableCustomerId: visit.customer_id, limit: 500 });
  // Named fields only: the catalog rows carry costs and office notes.
  return { services: services.map((s) => ({
    id: s.id, service_key: s.service_key, name: s.name, short_name: s.short_name, category: s.category, sort_order: s.sort_order,
    color: s.color, default_duration_minutes: s.default_duration_minutes, pricing_type: s.pricing_type, base_price: s.base_price,
  })) };
}

/** Why a technician added these items or discounts at checkout; null for the office, whose extras need no reason. */
function checkoutExtrasReason(req) {
  if (!isTechnicianRequest(req)) return null;
  if (!techPriceChangesLive()) refuse(403, 'Only admins can add extra items or discounts during checkout.');
  return reasonFrom(req.body?.reason, 'Say why you added this.');
}

/** The invoice now holds a technician's extra lines (the validated ones): tell the admins and keep it on record. */
async function recordCheckoutExtras(req, visit, { lines, reason, invoiceId }) {
  if (!reason || !lines.length) return;
  const sum = (keep) => lines.map((line) => Number(line.amount)).filter(keep).reduce((total, amount) => total + Math.abs(amount), 0);
  const [added, off] = [sum((amount) => amount > 0), sum((amount) => amount < 0)];
  const did = [added > 0 && `added ${money(added)} to`, off > 0 && `took ${money(off)} off`].filter(Boolean).join(' and ');
  await report(req, visit, {
    did: (day) => `${did} the ${day} visit`,
    check: 'checkout',
    detail: lines.map((line) => `${line.description} ${line.amount < 0 ? '-' : ''}${money(Math.abs(line.amount))}`).join(', '),
    reason,
    dedupeKey: `tech-extras:${invoiceId}`,
  }, 'visit.checkout_extras_added', { invoice_id: invoiceId, lines: lines.map(({ description, amount }) => ({ description, amount })), reason });
}

module.exports = { priceFrom, money, changeVisitPrice, checkoutServices, checkoutExtrasReason, recordCheckoutExtras };
