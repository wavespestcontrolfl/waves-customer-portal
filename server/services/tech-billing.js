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
const customerOfProfile = async (req) => req.params.id;
const customerOfInvoice = customerIdFrom('invoices', (req) => req.params.id);
const customerOfVisit = customerIdFrom('scheduled_services', (req) => req.params.id);
const customerOfVisitQuery = customerIdFrom('scheduled_services', (req) => req.query.scheduledServiceId);

// A customer the office archived is off every technician's route, however recent the visit.
const isLive = async (conn, customerId) => Boolean(await conn('customers').where({ id: customerId }).whereNull('deleted_at').first('id'));
const onTheirRoute = async (req, customerId) => await technicianServicesCustomer(req, customerId) && isLive(db, customerId);

// Route guard in place of requireAdmin. `customerOf` names the customer the request is about;
// a technician off that customer's route gets a 404, so an id seen elsewhere confirms nothing.
function billingAccess(customerOf) {
  return async function billingAccessGuard(req, res, next) {
    if (!techHandlesBilling(req)) return require('../middleware/admin-auth').requireAdmin(req, res, next);
    try {
      const customerId = await customerOf(req);
      if (!customerId || !(await onTheirRoute(req, customerId))) {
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
// share: a send keeps the visit from being given away while its own steps can still read-lock it.
async function lockTechVisit(trx, req, visitWhere, { noWait = false, share = false } = {}) {
  let query = technicianCurrentVisitFilter(req, trx('scheduled_services').where(visitWhere));
  query = share ? query.forShare() : query.forUpdate();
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
async function fenceTechRoute(trx, tech, customerId, { share = false } = {}) {
  if (!tech || (await isLive(trx, customerId) && await lockTechVisit(trx, tech, { customer_id: customerId }, { noWait: true, share }))) return;
  throw Object.assign(new Error('This customer is no longer on your route.'), { statusCode: 404, isOperational: true });
}

// A bill that belongs to a third-party payer stays with the office: billed to one, on a payer's statement, withdrawn to one, or
// owned by the payer now set on the customer, the visit or any visit it bills together. Not known = refused.
async function payerOwnsNow(invoice, conn = db) {
  const owner = await require('./invoice-payer-ownership').invoicePayerOwnership(invoice, conn);
  return owner || (await require('./visit-completion-packets').invoicePayerOwnedNow(invoice.id, conn) ? 'payer_owned' : null);
}
// So does one held for a review: a chemical add-on's price, or a send nobody could confirm.
const refusal = (message) => Object.assign(new Error(message), { statusCode: 409, isOperational: true });
async function refusePayerInvoice(conn, tech, invoice, act = 'void') {
  if (!tech) return;
  const { invoiceHeldForChemicalReview, isStaleClaimReviewHold } = require('./invoice-helpers');
  if (invoiceHeldForChemicalReview(invoice) || isStaleClaimReviewHold(invoice)) throw refusal(`Cannot ${act} an invoice held for the office to review.`);
  const owner = await payerOwnsNow(invoice, conn);
  if (owner === 'payer_unverifiable') throw refusal(`Cannot ${act}: who pays this invoice could not be checked. Try again, or ask the office.`);
  if (owner) throw refusal(`Cannot ${act} an invoice billed to a third party. Ask the office.`);
}
// A payment is refused the same way, except that money in hand is still taken when only the invoice's delivery is in doubt.
async function fenceTechPayment(trx, tech, invoice) {
  const deliveryOnly = require('./invoice-helpers').isStaleClaimReviewHold(invoice);
  await refusePayerInvoice(trx, tech, deliveryOnly ? { ...invoice, scheduled_send_error: null } : invoice, 'record a payment on');
  await fenceTechRoute(trx, tech, invoice.customer_id);
}
const refuseTechPayment = (tech, invoice) => db.transaction((trx) => fenceTechPayment(trx, tech, invoice));

// The same proof for money that leaves through Stripe: `send` runs while the technician's visit is locked, so the customer
// cannot be moved until Stripe answers. Refused or busy = `send` never ran (neverSent). Anyone else's `send` just runs.
async function whileOnRoute(tech, customerId, send) {
  if (!tech) return send();
  return db.transaction(async (trx) => {
    await fenceTechRoute(trx, tech, customerId).catch((err) => { throw Object.assign(err, { neverSent: true }); });
    return send();
  });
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

const staffName = async (req) => req.technician?.name
  || (req.technicianId && (await db('technicians').where({ id: req.technicianId }).first('name'))?.name)
  || (isTechnicianRequest(req) ? 'A technician' : 'The office');

// The bell for one finished billing action. An admin's own action raises nothing, except a refund and an undone payment
// (`office`; owner 2026-12-28: "there is no dollar amount, but we get an admin notification for it").
// The money is already committed, so a failed bell is logged and never fails the request.
//   what: the thing to check, e.g. "$120.00 cash payment"
//   did:  what the person did, e.g. "recorded it"
//   paymentId: the payment or refund it is about, when there is one: a retry stays quiet, a second one always rings.
//              Without one, the same action on the same invoice rings again only once its bell is closed.
// About an invoice, or (a refund: the payment may have none) about `customerId`.
// `eventId`: a payment, an estimate or one act (a send), so each one rings. Without it, one open alert stands for the customer or invoice.
async function alertTechBilling(req, { invoice, customerId = invoice?.customer_id, what, did, paymentId, estimateId, eventId = paymentId || estimateId, office = false }) {
  if (!office && !isTechnicianRequest(req)) return;
  const about = invoice
    ? { on: ` on invoice ${invoice.invoice_number || 'with no number'}`, link: `/admin/invoices?invoice=${invoice.id}`, subject: { type: 'invoice', id: String(invoice.id) } }
    : { on: '', link: estimateId ? `/admin/estimates?estimateId=${estimateId}` : `/admin/customers?customerId=${customerId}&tab=billing`, subject: { type: 'customer', id: String(customerId) } };
  try {
    const { fitAction, lookupCustomerName } = require('./admin-alert-names');
    const customerName = await lookupCustomerName(db, customerId);
    await require('./admin-alert-compose').raiseAdminAlert('billing', {
      area: 'Billing',
      action: fitAction('Billing', customerName, [(who) => `check ${who}'s ${what}`]),
      why: `${await staffName(req)} ${did}${about.on}.`,
      severity: 'needs-you',
      link: about.link,
      subject: about.subject,
      doneWhen: 'admin_reviewed',
      who: 'person',
    }, { bell: true, dedupeKey: `tech-billing:${about.subject.id}:${eventId || what}`, dedupeOpenOnly: !eventId, metadata: { technicianId: req.technicianId, customerId } });
  } catch (err) {
    logger.error(`[tech-billing] admin bell failed for ${about.subject.type} ${about.subject.id} (staff ${req.technicianId}): ${err.message}`);
  }
}

// What a technician sees of a payment: enough to pick one and refund it. No Stripe ids, no metadata.
const TECH_PAYMENT_FIELDS = [
  'id', 'amount', 'status', 'processor', 'payment_date', 'description', 'payment_method_type',
  'refund_amount', 'refund_status', 'surcharge_amount_cents', 'refunded_surcharge_cents',
];

// The customer's own payments for the Billing tab, newest first. A payer's payments stay with the office.
async function techPaymentHistory(customerId, isPayerLinked) {
  const rows = await db('payments')
    .where({ 'payments.customer_id': customerId })
    .whereNull('payments.payer_id')
    .leftJoin('payment_methods', 'payments.payment_method_id', 'payment_methods.id')
    .select(
      ...TECH_PAYMENT_FIELDS.map((field) => `payments.${field}`),
      'payments.metadata', 'payments.stripe_payment_intent_id', 'payments.stripe_charge_id',
      db.raw('COALESCE(payments.card_brand, payment_methods.card_brand) as card_brand'),
      db.raw('COALESCE(payments.card_last_four, payment_methods.last_four) as last_four'),
    )
    .orderBy('payments.payment_date', 'desc')
    .limit(200);
  return rows.filter((row) => !isPayerLinked(row)).slice(0, 20)
    .map(({ metadata: _meta, stripe_payment_intent_id: _intent, stripe_charge_id: _charge, ...payment }) => payment);
}

// The payment a refund is for: this customer's own. A payer's payment is not a technician's to refund.
function refundablePayment(req, paymentId) {
  const query = db('payments').where({ id: paymentId, customer_id: req.params.id });
  if (isTechnicianRequest(req)) query.whereNull('payer_id');
  return query.first();
}

// The refunded payment as this caller may see it: a technician's copy has no Stripe ids or metadata.
function refundForCaller(req, { id, status, refund_status, refund_amount, refund_issued_amount, ...rest }) {
  const shown = { id, status, refund_status, refund_amount, refund_issued_amount };
  return isTechnicianRequest(req) ? shown : { ...rest, ...shown };
}

// A refund that threw may still have reached Stripe: its attempt marker (stripe.js) stays on the payment until
// the outcome is known. The admins hear about that one too.
async function alertUnsettledRefund(req, payment) {
  if (!payment) return;
  let pending;
  try {
    pending = (await db('payments').where({ id: payment.id }).first(db.raw("metadata::jsonb ->> 'pending_refund_key' as pending")))?.pending;
  } catch {
    pending = `unreadable:${payment.id}`;
  }
  if (!pending) return;
  await alertTechBilling(req, { customerId: payment.customer_id, what: 'unfinished refund', did: 'started a refund and Stripe has not confirmed it', paymentId: pending, office: true });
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
  techHandlesBilling, onTheirRoute, billingAccess, lockTechVisit, billingTech, noteCommitted, payerOwnsNow, refusePayerInvoice, refuseTechPayment, fenceTechPayment, fenceTechRoute, whileOnRoute, techPrepayInvoice, alertTechBilling, bellForCommitted, alertTechPrepay, alertTappedPrepay, alertUnsettledRefund, techPaymentHistory, refundablePayment, refundForCaller, invoiceForCaller, money, customerOfProfile, customerOfInvoice, customerOfVisit, customerOfVisitQuery,
};
