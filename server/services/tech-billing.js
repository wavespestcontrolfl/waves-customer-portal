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

// Tap to Pay on an annual prepay invoice: the on-site switch mints it with no visit link, so the
// terminal's own-visit rule cannot match it. `conn` is the caller's transaction when it holds one.
async function techMayCollectPrepay(req, invoice, conn = db) {
  if (!techHandlesBilling(req) || !invoice?.id || !invoice.customer_id) return false;
  const term = await conn('annual_prepay_terms').where({ prepay_invoice_id: invoice.id }).first('id');
  if (!term) return false;
  const visit = await technicianCurrentVisitFilter(req, conn('scheduled_services').where({ customer_id: invoice.customer_id })).first('id');
  return !!visit;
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
async function alertTechBilling(req, { invoice, what, did }) {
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
    }, { bell: true, metadata: { technicianId: req.technicianId, customerId: invoice.customer_id } });
  } catch (err) {
    logger.error(`[tech-billing] admin bell failed for invoice ${invoice?.id} (technician ${req.technicianId}): ${err.message}`);
  }
}

module.exports = {
  techHandlesBilling, billingAccess, techMayCollectPrepay, alertTechBilling, invoiceForCaller, money, customerOfInvoice, customerOfVisit, customerOfVisitQuery,
};
