/**
 * Billing by a technician (GATE_TECH_BILLING, owner 2026-12-22: "we need to give him access
 * to a lot of things ... and then have admin notifications for money-related issues").
 *
 * A technician whose Team tab switch "Can handle billing" is on (technicians.can_manage_billing)
 * may use the billing routes that mount billingAccess, only for a customer on their own route
 * (technicianServicesCustomer). Each one tells the admins with a Billing bell. Everyone else
 * gets exactly what requireAdmin gives them; company-wide settings never mount this.
 */
const db = require('../models/db');
const logger = require('./logger');
const { isTechnicianRequest, technicianServicesCustomer, technicianCurrentVisitFilter } = require('./technician-visit-scope');

function techHandlesBilling(req) {
  return isTechnicianRequest(req)
    && req.technician?.can_manage_billing === true
    && require('../config/feature-gates').techBillingLive();
}

const customerIdFrom = (table, idOf) => async (req) => {
  const id = idOf(req);
  return id ? (await db(table).where({ id }).first('customer_id'))?.customer_id : null;
};
const customerOfInvoice = customerIdFrom('invoices', (req) => req.params.id);
const customerOfVisit = customerIdFrom('scheduled_services', (req) => req.params.id);
const customerOfVisitQuery = customerIdFrom('scheduled_services', (req) => req.query.scheduledServiceId);

// Route guard in place of requireAdmin. `customerOf` names the customer the request is about;
// a technician off that customer's route gets a 404, so an id seen elsewhere confirms nothing.
function billingAccess(customerOf) {
  return async function billingAccessGuard(req, res, next) {
    if (!techHandlesBilling(req)) return require('../middleware/admin-auth').requireAdmin(req, res, next);
    try {
      const customerId = await customerOf(req);
      if (!customerId || !(await technicianServicesCustomer(req, customerId))) {
        return res.status(404).json({ error: 'Not found' });
      }
      return next();
    } catch (err) {
      return next(err);
    }
  };
}

// True = this technician holds a visit matching `visitWhere`, which stays locked until `trx` ends, so it cannot be
// given to someone else before the money is written. noWait: answer visit_busy instead of waiting for an open edit.
async function lockTechVisit(trx, req, visitWhere, { noWait = false } = {}) {
  let query = technicianCurrentVisitFilter(req, trx('scheduled_services').where(visitWhere)).forUpdate();
  if (noWait && typeof query.noWait === 'function') query = query.noWait();
  try {
    return !!(await query.first('scheduled_services.id'));
  } catch (err) {
    if (err?.code !== '55P03') throw err;
    throw Object.assign(new Error("This invoice's visit is being edited right now — retry in a moment."), { statusCode: 409, isOperational: true, code: 'visit_busy' });
  }
}

// Who the money writers prove the route for: undefined for an admin or an automated caller.
const billingTech = (req) => (isTechnicianRequest(req) ? { techRole: req.techRole, technicianId: req.technicianId } : undefined);

// Proof for the route's bell that this request's own transaction committed, kept even if a later step throws.
const noteCommitted = (tech, invoice) => { if (tech) tech.committed = invoice; };

// billingAccess checked the route before the write began. The writers call this last inside their transaction, so a
// customer moved to another technician in between rolls the whole write back. noWait: it never adds to a deadlock.
async function fenceTechRoute(trx, tech, customerId) {
  if (!tech || await lockTechVisit(trx, tech, { customer_id: customerId }, { noWait: true })) return;
  throw Object.assign(new Error('This customer is no longer on your route.'), { statusCode: 404, isOperational: true });
}

// Tap to Pay on an annual prepay invoice: the on-site switch mints it with no visit link, so the
// terminal's own-visit rule cannot match it. True = this technician may take such an invoice for a
// customer on their route; the terminal proves (and locks) the visit itself (stripe-terminal.js).
async function techPrepayInvoice(req, invoice, conn = db) {
  return techHandlesBilling(req) && isPrepayInvoice(invoice, conn);
}
const isPrepayInvoice = async (invoice, conn = db) => !!(await conn('annual_prepay_terms').where({ prepay_invoice_id: invoice.id }).first('id'));

// The invoice as this caller may see it: a technician's copy carries no pay link and no notes.
function invoiceForCaller(req, invoice) {
  return isTechnicianRequest(req) ? require('./tech-response-filter').sanitizeTechInvoicePayload(invoice) : invoice;
}

const money = (amount) => `$${(Number(amount) || 0).toFixed(2)}`;

// The bell for one finished billing action. An admin's own action raises nothing. The money is
// already committed, so a failed bell is logged and never fails the request.
//   what: the thing to check, e.g. "$120.00 cash payment"
//   did:  what the technician did, e.g. "recorded it"
//   paymentId: the payment it is about, when there is one: a retry stays quiet, a second payment always rings.
//              Without one, the same action on the same invoice rings again only once its bell is closed.
async function alertTechBilling(req, { invoice, what, did, paymentId }) {
  if (!isTechnicianRequest(req)) return;
  try {
    const { fitAction, lookupCustomerName } = require('./admin-alert-names');
    const customerName = await lookupCustomerName(db, invoice.customer_id);
    await require('./admin-alert-compose').raiseAdminAlert('billing', {
      area: 'Billing',
      action: fitAction('Billing', customerName, [(who) => `check ${who}'s ${what}`]),
      why: `${req.technician?.name || 'A technician'} ${did} on invoice ${invoice.invoice_number || 'with no number'}.`,
      severity: 'needs-you',
      link: `/admin/invoices?invoice=${invoice.id}`,
      subject: { type: 'invoice', id: String(invoice.id) },
      doneWhen: 'admin_reviewed',
      who: 'person',
    }, { bell: true, dedupeKey: `tech-billing:${invoice.id}:${paymentId || what}`, dedupeOpenOnly: !paymentId, metadata: { technicianId: req.technicianId, customerId: invoice.customer_id } });
  } catch (err) {
    logger.error(`[tech-billing] admin bell failed for invoice ${invoice?.id} (technician ${req.technicianId}): ${err.message}`);
  }
}

// Runs a technician's write and rings once for what it committed (the writer calls noteCommitted): not for a repeat or
// somebody else's write, and still when a step after the commit failed. Anyone else's write just runs.
async function bellForCommitted(req, write, bellOf) {
  const tech = billingTech(req);
  try {
    return await write(tech);
  } finally {
    if (tech?.committed) await alertTechBilling(req, { invoice: tech.committed, ...bellOf(tech.committed) });
  }
}

// An annual prepay a technician collected at the visit without a billing route: Tap to Pay, or account credit that
// covered it when the tap was started. Any other visit invoice keeps the ordinary payment notice.
async function alertTechPrepay(req, invoice, { what, did, paymentId }) {
  if (!isTechnicianRequest(req) || !(await isPrepayInvoice(invoice).catch(() => true))) return;
  await alertTechBilling(req, { invoice, what, did, paymentId });
}

// Once per tapped payment, from the Stripe webhook: the payment names who started the tap.
async function alertTappedPrepay({ id: paymentId, metadata, amount_received: received, amount }, invoice) {
  if (metadata?.source !== 'tap_to_pay' || !metadata.tech_user_id) return;
  const technician = await db('technicians').where({ id: metadata.tech_user_id }).first('id', 'name', 'role').catch(() => null);
  await alertTechPrepay({ techRole: technician?.role, technicianId: technician?.id, technician }, invoice, {
    what: `${money((received || amount) / 100)} prepay tap`, did: 'took it by Tap to Pay', paymentId,
  });
}

module.exports = {
  techHandlesBilling, billingAccess, lockTechVisit, billingTech, noteCommitted, fenceTechRoute, techPrepayInvoice, alertTechBilling, bellForCommitted, alertTechPrepay, alertTappedPrepay, invoiceForCaller, money, customerOfInvoice, customerOfVisit, customerOfVisitQuery,
};
