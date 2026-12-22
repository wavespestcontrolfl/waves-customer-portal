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
const { isTechnicianRequest, technicianServicesCustomer } = require('./technician-visit-scope');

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

// Tap to Pay on an annual prepay invoice: the on-site switch mints it with no visit link, so the
// terminal's own-visit rule cannot match it. True = this technician may take such an invoice for a
// customer on their route; the terminal proves (and locks) the visit itself (stripe-terminal.js).
async function techPrepayInvoice(req, invoice, conn = db) {
  if (!techHandlesBilling(req)) return false;
  return !!(await conn('annual_prepay_terms').where({ prepay_invoice_id: invoice.id }).first('id'));
}

// The invoice as this caller may see it: a technician's copy carries no pay link and no notes.
function invoiceForCaller(req, invoice) {
  return isTechnicianRequest(req) ? require('./tech-response-filter').sanitizeTechInvoicePayload(invoice) : invoice;
}

const money = (amount) => `$${(Number(amount) || 0).toFixed(2)}`;

// The bell for one finished billing action. An admin's own action raises nothing. The money is
// already committed, so a failed bell is logged and never fails the request.
//   what: the thing to check, e.g. "$120.00 cash payment"
//   did:  what the technician did, e.g. "recorded it"
// About an invoice, or (a refund: the payment may have none) about `customerId`.
async function alertTechBilling(req, { invoice, customerId = invoice?.customer_id, what, did }) {
  if (!isTechnicianRequest(req)) return;
  const about = invoice
    ? { on: ` on invoice ${invoice.invoice_number || 'with no number'}`, link: `/admin/invoices?invoice=${invoice.id}`, subject: { type: 'invoice', id: String(invoice.id) } }
    : { on: '', link: `/admin/customers?customerId=${customerId}&tab=billing`, subject: { type: 'customer', id: String(customerId) } };
  try {
    const { fitAction, lookupCustomerName } = require('./admin-alert-names');
    const customerName = await lookupCustomerName(db, customerId);
    await require('./admin-alert-compose').raiseAdminAlert('billing', {
      area: 'Billing',
      action: fitAction('Billing', customerName, [(who) => `check ${who}'s ${what}`]),
      why: `${req.technician?.name || 'A technician'} ${did}${about.on}.`,
      severity: 'needs-you',
      link: about.link,
      subject: about.subject,
      doneWhen: 'admin_reviewed',
      who: 'person',
    }, { bell: true, metadata: { technicianId: req.technicianId, customerId } });
  } catch (err) {
    logger.error(`[tech-billing] admin bell failed for ${about.subject.type} ${about.subject.id} (technician ${req.technicianId}): ${err.message}`);
  }
}

// What a technician sees of a payment: enough to pick one and refund it. No Stripe ids, no metadata.
const TECH_PAYMENT_FIELDS = [
  'id', 'amount', 'status', 'processor', 'payment_date', 'description', 'payment_method_type',
  'refund_amount', 'refund_status', 'surcharge_amount_cents', 'refunded_surcharge_cents',
];

// The customer's own payments for the Billing tab, newest first. A payer's payments stay with the office.
function techPaymentHistory(customerId) {
  return db('payments')
    .where({ 'payments.customer_id': customerId })
    .whereNull('payments.payer_id')
    .leftJoin('payment_methods', 'payments.payment_method_id', 'payment_methods.id')
    .select(
      ...TECH_PAYMENT_FIELDS.map((field) => `payments.${field}`),
      db.raw('COALESCE(payments.card_brand, payment_methods.card_brand) as card_brand'),
      db.raw('COALESCE(payments.card_last_four, payment_methods.last_four) as last_four'),
    )
    .orderBy('payments.payment_date', 'desc')
    .limit(20);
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
async function alertUnsettledTechRefund(req, payment) {
  if (!payment || !isTechnicianRequest(req)) return;
  const row = await db('payments').where({ id: payment.id }).first(db.raw("metadata::jsonb ->> 'pending_refund_key' as pending")).catch(() => ({ pending: 'unreadable' }));
  if (!row?.pending) return;
  await alertTechBilling(req, { customerId: payment.customer_id, what: 'unfinished refund', did: 'started a refund and Stripe has not confirmed it' });
}

module.exports = {
  techHandlesBilling, billingAccess, techPrepayInvoice, alertTechBilling, alertUnsettledTechRefund, techPaymentHistory, refundablePayment, refundForCaller, invoiceForCaller, money, customerOfProfile, customerOfInvoice, customerOfVisit, customerOfVisitQuery,
};
