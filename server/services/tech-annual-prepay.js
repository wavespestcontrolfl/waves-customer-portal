/**
 * Annual prepay for a technician who handles billing (owner 2026-12-30: "Yes, they can."), for a customer on their own route: bill
 * a year up front, or record one paid in cash or by check. The office's handlers do the work: in front of them, only the form's own
 * fields are kept, and `req.techHold` is asked inside the handler's own transaction, so what it refuses was never saved. The
 * bill is made without being sent (`sendsNext`): the page then uses the send every invoice of theirs uses (tech-invoices.js).
 */
const db = require('../models/db');
const { billingTech, money } = require('./tech-billing');
const { lockedInvoiceCheck, linesOf, namesEstimate, ring, ESTIMATE_NOTE } = require('./tech-invoices');
const { accountProvesSinglePremises } = require('./reservice-property-scope');
const { paymentRowOnInvoice, onPrepayTerm } = require('./invoice-manual-payment');
const { resolveForInvoice } = require('./payer');
const { isInvoiceCollectibleStatus, invoiceAmountDue, invoiceDepositCreditCents } = require('./invoice-helpers');
const { visitBusy } = require('./technician-visit-scope');
const { TERMINAL_STATUSES } = require('./waveguard-existing-services');
const { dateOnlyString } = require('../utils/date-only');
const { etDateString } = require('../utils/datetime-et');

const pick = (source, keys) => Object.fromEntries(keys.filter((key) => source?.[key] !== undefined).map((key) => [key, source[key]]));
const refused = (message) => Object.assign(new Error(message), { statusCode: 409, isOperational: true });

const YEAR = ['amount', 'serviceType', 'visitCount', 'coverageCadence', 'termStart', 'termEnd', 'note', 'setupFeeAmount', 'scheduledServiceId'];
const FORMS = {
  invoice: {
    body: [...YEAR, 'dueDate', 'firstVisitDate', 'firstVisitWindowStart', 'applyDepositCredit', 'depositCreditEstimateId', 'depositCreditAmount'],
    did: 'billed a prepaid year of',
  },
  record: { body: [...YEAR, 'method', 'reference'], did: 'recorded a prepaid year of' },
};
const IN_HAND = ['cash', 'check'];
// What a refusal says, and what the form needs to ask about a bait station setup the year owes.
const REFUSAL = ['error', 'setupFeeRequired', 'setupFeeAmount', 'scheduledServiceId'];

// The price review already told the customer an amount, and only the office may charge another: no code, so nothing offers to.
const officeAmount = ({ code, ...answer }) => (code === 'RENEWAL_AMOUNT_NOTICED'
  ? { ...answer, error: `${answer.error.split('. ')[0]}. Ask the office to charge anything else.` } : { code, ...answer });

// The year covers the whole account. So nobody else may pay for the customer or for any visit still to come, and the account must
// provably be one home: a second one can be known only from a visit or an estimate. The visits are held, so neither changes first.
async function wholeAccountTheirs(trx, customerId) {
  const { payerId } = await resolveForInvoice({ database: trx, customerId, throwOnError: true });
  const payers = await trx('scheduled_services').where({ customer_id: customerId }).whereNotIn('status', TERMINAL_STATUSES).forUpdate().noWait().pluck('payer_id').catch(visitBusy);
  if ([payerId, ...payers].some(Boolean)) throw refused('Someone else pays for this customer. Ask the office.');
  if (!await accountProvesSinglePremises(trx, customerId)) throw refused('This customer may have more than one home. Ask the office.');
}

// A year names a service, not a plan: with two plans of that service it could pay for the visits of either one.
async function refuseTwoPlans(trx, customerId, serviceType) {
  const { normalizeCoverageServiceType, serviceMatchesCoverage } = require('./annual-prepay-renewals');
  const target = normalizeCoverageServiceType(serviceType);
  const visits = await trx('scheduled_services').where({ customer_id: customerId, is_recurring: true }).whereNotIn('status', TERMINAL_STATUSES).select('id', 'service_type', 'recurring_parent_id');
  const plans = new Set(visits.filter((visit) => serviceMatchesCoverage(visit, target)).map((visit) => visit.recurring_parent_id || visit.id));
  if (plans.size > 1) throw refused(`This customer has more than one ${serviceType} plan. Ask the office.`);
}

async function refusePlanned(trx, { id }) {
  if (await trx('payment_plans').where({ invoice_id: id, status: 'active' }).first('id')) throw refused('This invoice is on a payment plan. Ask the office.');
}

// Undoing a year changes what the whole account owes, as making one does. One billed as a year has nothing else to ask for, so it
// ends by voiding it.
async function refuseUnmark(trx, invoice, req) {
  const { annual_prepay_term_id: marked, customer_id: customerId } = invoice;
  if (!marked) throw refused('This invoice is not a prepaid year any more. Open it again.');
  const term = await trx('annual_prepay_terms').where({ id: marked }).first('term_start', 'renewed_from_term_id', 'annual_plan_version', 'prepay_amount');
  if (req.body.customerId !== customerId || req.body.termStart !== dateOnlyString(term?.term_start)) throw refused('This prepaid year changed. Open the invoice again.');
  if (term.renewed_from_term_id || term.annual_plan_version) throw refused('This is the customer\'s yearly plan, not a bill made a prepaid year. Ask the office.');
  if (linesOf(invoice.line_items).some(({ category }) => category === 'Annual prepay')) throw refused('This invoice was made for a prepaid year. Void it instead.');
  if (invoiceDepositCreditCents(invoice)) throw refused('This invoice has a deposit on it. Ask the office.');
  await refusePlanned(trx, invoice);
  await wholeAccountTheirs(trx, customerId);
  return term.prepay_amount;
}

// What the customer page asks of a new year (routes/admin-customers.js), for one made from a bill: a plan still sold or already
// theirs, no station setup left to bill with it, and no monthly dues or other plan it would silence.
async function refuseYear(trx, { customerId, coverageServiceType, planLabel, coverageCadence, visitCount, scheduledServiceId, termStart }) {
  // Their years, and a termite agreement still waiting for the customer's signature.
  await require('../routes/admin-customers')._private.lockAndAssertNoAnnualPrepayOverlap(trx, customerId, termStart, false, 'Customer already has a prepaid year through')
    .catch((err) => { throw err.annualPrepayOverlap ? refused(err.message) : err; });
  const serviceTypes = require('./prepay-cadence').annualPrepayRetiredPlanLabels({ coverageServiceType, planLabel, coverageCadence, visitCount });
  const [retired] = await require('./service-library').retiredServicesNotHeldBy({ customerId, serviceTypes });
  if (retired) throw refused(`${retired.name} is retired for new sales and this customer is not on that plan.`);
  const owed = await require('./secure-appointment-plans').findDirectRodentSetupObligationForCoverage(trx, { customerId, coverageServiceType })
    .catch((err) => { throw err.switchConflict ? refused(err.message) : err; });
  if (owed) throw refused(`This customer still owes the ${money(owed.amount)} bait station setup. Bill the year from the customer's Billing tab.`);
  await require('./estimate-manual-acceptance').assertCustomer360NoConflictingPlanForPrepay(trx, { customerId, coverageServiceType, scheduledServiceId, acquirePropertyLock: false });
}

// Money already on a bill was paid for something else, and would start the year at once.
async function refuseSettled(trx, invoice) {
  const { id, status, paid_at: paidAt, payment_recorded_at: recordedAt, total } = invoice;
  const settled = paidAt || recordedAt || !isInvoiceCollectibleStatus(status) || invoiceAmountDue(invoice) !== Number(total) || invoiceDepositCreditCents(invoice) || await paymentRowOnInvoice(trx, id);
  if (settled) throw refused('This invoice has a payment on it. Ask the office to make it a prepaid year.');
}

// A bill of theirs becoming a prepaid year, for its own total. One that is a year, or was, is the office's to change: the year
// can be the only side that says so. What else may be going on with the bill is asked after this (tech-credit-plans.js).
async function refuseMark(trx, invoice, req) {
  const { total, customer_id: customerId } = invoice;
  const { planLabel, coverageCadence, coverageVisitCount: visitCount } = req.body;
  const coverageServiceType = String(req.body.coverageServiceType || '').trim();
  if (req.body.customerId !== customerId) throw refused('This invoice belongs to another customer now. Open it again.');
  if (await onPrepayTerm(trx, invoice)) throw refused('This invoice already has a prepaid year. Ask the office to change it.');
  await refuseSettled(trx, invoice);
  // A year that names no service is not checked against the years they already have.
  if (!coverageServiceType) throw refused('Choose the service this year covers.');
  await refusePlanned(trx, invoice);
  if (Number(req.body.prepayAmount) !== Number(total)) throw refused('The prepaid amount is the invoice total. Open the invoice again.');
  if ([planLabel, coverageServiceType].some(namesEstimate)) throw refused(ESTIMATE_NOTE);
  await wholeAccountTheirs(trx, customerId);
  await refuseTwoPlans(trx, customerId, coverageServiceType);
  await refuseYear(trx, { customerId, coverageServiceType, planLabel: planLabel || invoice.title, coverageCadence, visitCount, scheduledServiceId: invoice.scheduled_service_id, termStart: req.body.termStart || dateOnlyString(invoice.service_date) || etDateString() });
}

// Once for a year that was saved.
const ringSaved = (req, bill, did) => ring(req, { invoice: bill, what: 'annual prepay', did: `${did} ${req.body.serviceType} (${money(Number(bill.total) + invoiceDepositCreditCents(bill) / 100)})` });

const techAnnualPrepay = (name) => (req, res, next) => {
  if (!billingTech(req)) return next();
  const { body, did } = FORMS[name];
  const customerId = req.params.id;
  req.body = pick(req.body, body);
  if (name === 'record' && !IN_HAND.includes(req.body.method)) return res.status(409).json({ error: 'Record cash or a check. The office records anything else.' });
  // With no start the year would begin after the last one, so the same tap sent twice would be paid for twice.
  if (!req.body.termStart) return res.status(409).json({ error: 'Choose the date the year starts.' });
  req.body.serviceType = String(req.body.serviceType || '').trim();
  if (!req.body.serviceType) return res.status(409).json({ error: 'Choose the service this year covers.' });
  if (Math.round(Number(req.body.amount) * 100) === 0) return res.status(409).json({ error: 'Enter an amount.' });
  // These words are printed on the bill, where an accepted estimate's name says its charges are on it.
  if ([req.body.note, req.body.reference, req.body.serviceType].some(namesEstimate)) return res.status(409).json({ error: ESTIMATE_NOTE });
  const theirs = lockedInvoiceCheck(req, 'set up a prepaid year for');
  let made;
  req.sendsNext = true;
  req.techHold = async (trx, invoice) => {
    made = invoice.id;
    await theirs(trx, made);
    await wholeAccountTheirs(trx, customerId);
    await refuseTwoPlans(trx, customerId, req.body.serviceType);
    // The cash or check in hand is what is recorded, and the tax added to it here may not be what the customer paid.
    if (name === 'record' && Number(invoice.total) !== Number(req.body.amount)) throw refused('Sales tax is added for this customer. Ask the office to record the year.');
  };
  const send = res.json.bind(res);
  // A refused year left no bill. One whose bill is there was saved, whatever failed after it: told as a failure, it would be made twice.
  res.json = async (answer) => {
    // Only a bill that is really there was saved. One that cannot be looked up is believed from the answer.
    const bill = made && await db('invoices').where({ id: made }).first().catch(() => answer.invoice);
    if (!bill && answer.success) return res.status(500) && send({ error: 'The prepaid year was not saved. Try again.' });
    if (!bill) return send(pick(officeAmount(answer), REFUSAL));
    void ringSaved(req, bill, did);
    const settledByDepositCredit = bill.status === 'prepaid';
    res.status(201);
    return send({ success: true, invoice: pick(bill, ['id', 'invoice_number', 'total']), settledByDepositCredit, ...pick(answer, ['warnings']), sendNext: name === 'invoice' && !settledByDepositCredit });
  };
  return next();
};

// The bill both handlers make: a technician's is checked before anything else uses it.
async function checkedPrepay(req, trx, invoice) {
  await req.techHold?.(trx, invoice);
  return invoice;
}

module.exports = { techAnnualPrepay, checkedPrepay, refuseMark, refuseUnmark, officeAmount };
