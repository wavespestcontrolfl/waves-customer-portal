/**
 * Account credit, payment plans and a billing pause for a technician who handles billing (owner 2026-12-30: "Yes, they can."),
 * for a customer on their own route. The office's handlers do the work: in front of them, only the form's own fields are kept, and
 * `req.techHold` is what each handler asks first inside its own transaction, on locks it keeps, so a customer, a payer or a hold
 * that changed meanwhile refuses the whole change.
 */
const db = require('../models/db');
const { billingTech, fenceTechRoute, alertTechBilling, money } = require('./tech-billing');
const { lockedInvoiceCheck, ring } = require('./tech-invoices');
const { invoiceAmountDue } = require('./invoice-helpers');
const { AUTO_CLEARABLE_REASON } = require('./billing-pause');

const pick = (source, keys) => Object.fromEntries(keys.filter((key) => source?.[key] !== undefined).map((key) => [key, source[key]]));
const refused = (message) => Object.assign(new Error(message), { statusCode: 409, isOperational: true });

// act: what a refusal says they cannot do. body: the form's fields. seen: the one holding the amount due it showed. answer: what
// they are told of the result. bell: what the admins are told of one that was done, or nothing.
const ACTIONS = {
  credit: {
    act: 'apply credit to', body: ['note', 'amountDue'], seen: 'amountDue', answer: ['ok', 'applied', 'fully_covered', 'balance'],
    bell: ({ applied }) => ({ what: `${money(applied)} account credit`, did: 'paid with the customer\'s credit' }),
  },
  plan: {
    act: 'set up a payment plan for', body: ['totalBalance', 'paymentAmount', 'paymentFrequency', 'planStartDate', 'nextPaymentDate', 'notes'], seen: 'totalBalance', answer: ['ok'],
    bell: () => ({ what: 'payment plan', did: 'set up a payment plan' }),
  },
  cancelPlan: {
    act: 'cancel the payment plan of', body: ['paymentPlanId'], answer: ['ok', 'alreadyCancelled', 'completedInsteadOfCancelled', 'message'],
    bell: ({ completedInsteadOfCancelled: paid }) => (paid ? null : { what: 'payment plan', did: 'cancelled the payment plan' }),
  },
};

const techInvoiceAction = (name) => async (req, res, next) => {
  if (!billingTech(req)) return next();
  const { act, body, seen, answer, bell } = ACTIONS[name];
  req.body = pick(req.body, body);
  const theirs = lockedInvoiceCheck(req, act);
  req.techHold = async (trx, id) => {
    await theirs(trx, id);
    if (seen && Number(req.body[seen]) !== invoiceAmountDue(await trx('invoices').where({ id }).first())) throw refused('The amount due changed. Open the invoice again.');
  };
  // Paying with credit first ends the customer's open card payment, so that one is asked before the handler too.
  try { if (name === 'credit') await db.transaction((trx) => req.techHold(trx, req.params.id)); } catch (err) { return next(err); }
  const send = res.json.bind(res);
  res.json = (result) => {
    const done = res.statusCode < 300 && bell(result);
    if (done) void ring(req, { invoiceId: req.params.id, ...done });
    if (/\bpi_/.test(result.error)) result.error = 'A card payment is open on this invoice. Ask the office.';
    return send({ ...pick(result, [...answer, 'error', 'code']), ...(result.email ? { email: pick(result.email, ['ok', 'skipped', 'error']) } : {}) });
  };
  return next();
};

// Only the pause Auto Pay put on by itself. One a person set is the office's to lift.
function techPauseClear(req, res, next) {
  const tech = billingTech(req);
  if (!tech) return next();
  const { id } = req.params;
  req.techHold = async (trx) => {
    const customer = await trx('customers').where({ id }).forUpdate().first('service_paused_at', 'service_pause_reason');
    if (customer?.service_paused_at && customer.service_pause_reason !== AUTO_CLEARABLE_REASON) throw refused('The office paused this billing. Ask them to clear it.');
    await fenceTechRoute(trx, tech, id);
  };
  const send = res.json.bind(res);
  res.json = (result) => {
    if (result.resumed) void alertTechBilling(req, { customerId: id, what: 'billing pause', did: 'cleared the billing pause', eventId: require('node:crypto').randomUUID() });
    return send(pick(result, ['success', 'resumed', 'reason', 'error']));
  };
  return next();
}

module.exports = { techInvoiceAction, techPauseClear };
