/**
 * Account credit, payment plans, an invoice's prepaid year and a billing pause for a technician who handles billing (owner 2026-12-30: "Yes, they can."),
 * for a customer on their own route. The office's handlers do the work: in front of them, only the form's own fields are kept, and
 * `req.techHold` is what each handler asks first inside its own transaction, on locks it keeps, so a customer, a payer or a hold
 * that changed meanwhile refuses the whole change.
 */
const { billingTech, fenceTechRoute, alertTechBilling, money } = require('./tech-billing');
const { lockedInvoiceCheck, ring } = require('./tech-invoices');
const { TOUCH_CLAIM_TTL_MS } = require('./invoice-followups');
const { refuseMark, refuseUnmark, officeAmount } = require('./tech-annual-prepay');
const { invoiceAmountDue, neverRanVisitStatus } = require('./invoice-helpers');
const { planChoicePairKey, lockPlanChoicePair, assertPlanChoiceCounterpartPayable } = require('./pay-plan-choice');
const { unsettledDispute, onPrepayTerm } = require('./invoice-manual-payment');
const { AUTO_CLEARABLE_REASON } = require('./billing-pause');

const pick = (source, keys) => Object.fromEntries(keys.filter((key) => source?.[key] !== undefined).map((key) => [key, source[key]]));
const OPEN_CARD = 'The customer has a card payment open on this invoice. Ask the office.';
const refused = (message) => Object.assign(new Error(message), { statusCode: 409, isOperational: true });

// The bill or a reminder already being sent asks for all of it, whatever is saved meanwhile.
async function refuseWhileSending(trx, { id, status }) {
  if (status === 'sending') throw refused('This invoice is being sent now. Try again in a few minutes.');
  const reminder = await trx('invoice_followup_sequences').where({ invoice_id: id }).forUpdate().first('touch_claimed_at');
  if (reminder?.touch_claimed_at > new Date(Date.now() - TOUCH_CLAIM_TTL_MS)) throw refused('A reminder for this invoice is going out now. Try again in a few minutes.');
}

// An accepted estimate can leave two bills, one visit or the whole year, and only one of them is ever paid. Gives the bill's visit.
async function refuseCredit(trx, invoice, _req, otherMayBeOpen = true) {
  await refuseWhileSending(trx, invoice);
  const visitId = await require('./invoice').linkedScheduledServiceId(invoice, trx);
  const svc = visitId && await trx('scheduled_services').where({ id: visitId }).first();
  if (neverRanVisitStatus(svc?.status)) throw refused('The visit for this invoice was called off. Ask the office.');
  if (svc && await require('./billing-lane').visitCarriesUnappliedPrepayment({ dbConn: trx, svc, invoice })) throw refused('The visit has a payment recorded that this invoice does not show yet. Ask the office.');
  // As before a cash payment: a deposit not yet taken off the bill, or a dispute that may put an earlier payment back.
  await require('./estimate-deposits').assertInvoiceDepositSettlementReady(trx, invoice)
    .catch((err) => { throw err.code === 'DEPOSIT_RECONCILIATION_REQUIRED' ? refused('The customer paid a deposit this invoice does not show yet. Ask the office.') : err; });
  if (await unsettledDispute(trx, invoice)) throw refused('This invoice has a card dispute that is not settled yet. Ask the office.');
  await assertPlanChoiceCounterpartPayable(trx, invoice, {
    alsoRefuse: async (other) => {
      if (!otherMayBeOpen) throw refused('The customer can still choose another bill for this work. Ask the office.');
      // A card page left open on it could still charge it.
      if (other.stripe_payment_intent_id) throw refused('The customer has a card payment open on the other bill for this work. Ask the office.');
      if (await trx('payment_plans').where({ invoice_id: other.id, status: 'active' }).first('id')) throw refused('The other bill for this work is on a payment plan. Ask the office.');
    },
  });
  return svc;
}

// Anything that is collecting the bill, or may have: an open card payment, a charge not yet settled, and all that stops credit.
async function refuseBusy(trx, invoice) {
  if (invoice.stripe_payment_intent_id) throw refused(OPEN_CARD);
  const svc = await refuseCredit(trx, invoice, null, false);
  await require('./stripe').assertNoInvoiceChargeReconciliationPending(invoice.id, trx, { readOnly: true })
    .catch((err) => { throw err.code ? refused(OPEN_CARD) : err; });
  return svc;
}

// A plan is for money owed that nothing else is about to collect: not for a bill set to go out later, a card charge not yet
// settled, a visit still to come (finishing it can charge the card or send the bill), or a prepaid year.
async function refusePlan(trx, invoice) {
  const svc = await refuseBusy(trx, invoice);
  if (await onPrepayTerm(trx, invoice)) throw refused('This invoice is for a prepaid year. Ask the office to set up a plan.');
  if (invoice.status === 'scheduled' || invoice.scheduled_send_at) throw refused('This invoice is set to go out later. Ask the office to change that first.');
  if (await require('./invoice').queuedPayLinkText(invoice.id, { database: trx })) throw refused('A text with this invoice is waiting to go out. Ask the office to change that first.');
  if (svc && svc.status !== 'completed') throw refused('Finish the visit first, then set up the plan.');
}

// A bill becoming a prepaid year, which then waits for all of it: nothing else may be collecting it either.
async function refusePrepay(trx, invoice, req) {
  await refuseMark(trx, invoice, req);
  await refuseBusy(trx, invoice);
}

// The box names whose invoice it showed and what was due: a bill merged to somebody else, or changed, is not the one they meant.
function refuseStale(invoice, { customerId, due }) {
  if (customerId !== invoice.customer_id) throw refused('This invoice belongs to another customer now. Open it again.');
  if (Number(due) !== invoiceAmountDue(invoice)) throw refused('The amount due changed. Open the invoice again.');
}

// act: what a refusal says they cannot do. body: the form's fields. seen: the one holding the amount due it showed. answer: what
// they are told of the result. also: what else the locked invoice is asked. bell: what the admins are told of what was saved, or
// nothing.
const ACTIONS = {
  credit: {
    act: 'apply credit to', body: ['customerId', 'note', 'amountDue'], seen: 'amountDue', answer: ['ok', 'applied', 'fully_covered', 'balance'], also: refuseCredit,
    bell: ({ cover }) => (cover ? { what: `${money(cover)} account credit`, did: 'paid with the customer\'s credit' } : null),
  },
  plan: {
    act: 'set up a payment plan for', body: ['customerId', 'totalBalance', 'paymentAmount', 'paymentFrequency', 'planStartDate', 'nextPaymentDate', 'notes'], seen: 'totalBalance', answer: ['ok'], also: refusePlan,
    bell: () => ({ what: 'payment plan', did: 'set up a payment plan' }),
  },
  cancelPlan: {
    act: 'cancel the payment plan of', body: ['paymentPlanId'], answer: ['ok', 'alreadyCancelled', 'completedInsteadOfCancelled', 'message'],
    bell: ({ completedInsteadOfCancelled, alreadyCancelled }) => (completedInsteadOfCancelled || alreadyCancelled ? null : { what: 'payment plan', did: 'cancelled the payment plan' }),
  },
  prepay: {
    act: 'mark a prepaid year on', answer: ['ok'], also: refusePrepay,
    body: ['customerId', 'termStart', 'termEnd', 'months', 'planLabel', 'prepayAmount', 'coverageServiceType', 'coverageVisitCount', 'coverageCadence'],
    bell: (term) => (term ? { what: 'annual prepay', did: `marked a prepaid year (${money(term.prepay_amount)})` } : null),
  },
  unprepay: {
    act: 'remove the prepaid year from', body: ['customerId', 'termStart'], answer: ['ok'], also: refuseUnmark,
    bell: (refusal, amount) => (refusal ? null : { what: 'annual prepay', did: `removed the prepaid year (${money(amount)})` }),
  },
};

const techInvoiceAction = (name) => (req, res, next) => {
  if (!billingTech(req)) return next();
  const { act, body, seen, answer, also, bell } = ACTIONS[name];
  req.body = pick(req.body, body);
  const theirs = lockedInvoiceCheck(req, act);
  let asked;
  req.techHold = async (trx, id) => {
    // All of it at once: the save changes the customer too, and two taps that each shared the row would wait for one another.
    const invoice = await trx('invoices').where({ id }).first();
    if (!invoice) throw refused('This invoice is gone. Reload the page.');
    await trx('customers').where({ id: invoice.customer_id }).forUpdate().first('id');
    await lockPlanChoicePair(trx, invoice);
    const locked = await theirs(trx, id);
    if (planChoicePairKey(locked) !== planChoicePairKey(invoice)) throw refused('This invoice changed. Open it again.');
    if (seen) refuseStale(locked, { customerId: req.body.customerId, due: req.body[seen] });
    asked = await also?.(trx, locked, req);
    return locked;
  };
  // Once for what was saved: not for a repeat, and still when a step after the save failed.
  req.techDone = (saved) => {
    const done = bell(saved, asked);
    if (done) void ring(req, { invoiceId: req.params.id, ...done });
  };
  const send = res.json.bind(res);
  res.json = (result) => {
    if (/\bpi_/.test(result.error)) result.error = OPEN_CARD;
    return send({ ...pick(officeAmount(result), [...answer, 'error', 'code']), ...(result.email ? { email: pick(result.email, ['ok', 'skipped', 'reason', 'error']) } : {}) });
  };
  return next();
};

// What the handler saved, past its transaction.
function saved(req, outcome) {
  req.techDone?.(outcome);
  return outcome;
}

// A settlement first ends the customer's open card payment. A technician's never does: it could still be refused afterwards.
const retireForCaller = (req, invoice, options) => (req.techHold && invoice.stripe_payment_intent_id
  ? { status: 409, error: OPEN_CARD }
  : require('./invoice-manual-payment').retireOpenPaymentIntentBeforeSettlement(invoice, options));

// Only the pause Auto Pay put on by itself. One a person set is the office's to lift.
function techPauseClear(req, res, next) {
  const tech = billingTech(req);
  if (!tech) return next();
  const { id } = req.params;
  const shown = new Date(req.body?.servicePausedAt).getTime();
  req.techHold = async (trx) => {
    const customer = await trx('customers').where({ id }).forUpdate().first('service_paused_at', 'service_pause_reason');
    if (customer?.service_paused_at && customer.service_pause_reason !== AUTO_CLEARABLE_REASON) throw refused('The office paused this billing. Ask them to clear it.');
    if (customer?.service_paused_at && customer.service_paused_at.getTime() !== shown) throw refused('Billing was paused again since this page opened. Open the customer again.');
    await fenceTechRoute(trx, tech, id);
  };
  const send = res.json.bind(res);
  res.json = (result) => {
    if (result.resumed) void alertTechBilling(req, { customerId: id, what: 'billing pause', did: 'cleared the billing pause', eventId: require('node:crypto').randomUUID() });
    return send(pick(result, ['success', 'resumed', 'reason', 'error']));
  };
  return next();
}

module.exports = { techInvoiceAction, techPauseClear, saved, retireForCaller };
