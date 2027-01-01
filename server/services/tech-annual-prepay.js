/**
 * Annual prepay for a technician who handles billing (owner 2026-12-30: "Yes, they can."), for a customer on their own route: bill
 * a year up front, or record one paid in cash or by check. The office's handlers do the work: in front of them, only the form's own
 * fields are kept, and `req.techHold` is asked inside the handler's own transaction, so what it refuses was never saved. The
 * bill is made without being sent (`sendsNext`): the page then uses the send every invoice of theirs uses (tech-invoices.js).
 */
const db = require('../models/db');
const { billingTech, money } = require('./tech-billing');
const { lockedInvoiceCheck, linesOf, namesEstimate, ring, ESTIMATE_NOTE } = require('./tech-invoices');
const { homesVisited } = require('./customers/tech-customer-home');
const { unsettledDispute } = require('./invoice-manual-payment');
const { resolveForInvoice } = require('./payer');
const { isInvoiceCollectibleStatus, invoiceAmountDue, invoiceDepositCreditCents } = require('./invoice-helpers');
const { visitBusy } = require('./technician-visit-scope');
const { TERMINAL_STATUSES } = require('./waveguard-existing-services');
const { dateOnlyString } = require('../utils/date-only');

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
async function wholeAccountTheirs(trx, req, customerId) {
  const { payerId } = await resolveForInvoice({ database: trx, customerId, throwOnError: true });
  const payers = await trx('scheduled_services').where({ customer_id: customerId }).whereNotIn('status', TERMINAL_STATUSES).forUpdate().noWait().pluck('payer_id').catch(visitBusy);
  if ([payerId, ...payers].some(Boolean)) throw refused('Someone else pays for this customer. Ask the office.');
  const { single } = await homesVisited(req, customerId, trx, { lock: true });
  if (!single) throw refused('This customer may have more than one home. Ask the office.');
}

// Undoing a year changes what the whole account owes, as making one does. One billed as a year has nothing else to ask for, so it
// ends by voiding it.
async function refuseUnmark(trx, invoice, req) {
  const { annual_prepay_term_id: marked, customer_id: customerId } = invoice;
  if (!marked) throw refused('This invoice is not a prepaid year any more. Open it again.');
  const term = await trx('annual_prepay_terms').where({ id: marked }).first('term_start');
  if (req.body.customerId !== customerId || req.body.termStart !== dateOnlyString(term?.term_start)) throw refused('This prepaid year changed. Open the invoice again.');
  if (linesOf(invoice.line_items).some(({ category }) => category === 'Annual prepay')) throw refused('This invoice was made for a prepaid year. Void it instead.');
  if (invoiceDepositCreditCents(invoice)) throw refused('This invoice has a deposit on it. Ask the office.');
  await wholeAccountTheirs(trx, req, customerId);
}

// What the customer page asks of a new year (routes/admin-customers.js), for one made from a bill: a plan still sold or already
// theirs, no station setup left to bill with it, and no monthly dues or other plan it would silence.
async function refuseYear(trx, { customerId, coverageServiceType, planLabel, coverageCadence, visitCount, scheduledServiceId }) {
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
  const { status, paid_at: paidAt, total } = invoice;
  const settled = paidAt || !isInvoiceCollectibleStatus(status) || invoiceAmountDue(invoice) !== Number(total) || invoiceDepositCreditCents(invoice) || await unsettledDispute(trx, invoice);
  if (settled) throw refused('This invoice has a payment on it. Ask the office to make it a prepaid year.');
}

// A bill of theirs becoming a prepaid year, for its own total. One that already is a year is the office's to change: the year can
// be the only side that says so. One that was undone may be made again.
async function refuseMark(trx, invoice, req) {
  const { id, total, customer_id: customerId } = invoice;
  const { planLabel, coverageCadence, coverageVisitCount: visitCount } = req.body;
  const coverageServiceType = String(req.body.coverageServiceType || '').trim();
  if (req.body.customerId !== customerId) throw refused('This invoice belongs to another customer now. Open it again.');
  const year = await trx('annual_prepay_terms').where({ prepay_invoice_id: id }).whereRaw("(status <> 'cancelled' OR renewal_decision IS NOT NULL)").first('id');
  if (invoice.annual_prepay_term_id || year) throw refused('This invoice is already a prepaid year. Ask the office to change it.');
  await refuseSettled(trx, invoice);
  // A year that names no service is not checked against the years they already have.
  if (!coverageServiceType) throw refused('Choose the service this year covers.');
  if (await trx('payment_plans').where({ invoice_id: id, status: 'active' }).first('id')) throw refused('This invoice is on a payment plan. Ask the office.');
  if (Number(req.body.prepayAmount) !== Number(total)) throw refused('The prepaid amount is the invoice total. Open the invoice again.');
  if ([planLabel, coverageServiceType].some(namesEstimate)) throw refused(ESTIMATE_NOTE);
  await wholeAccountTheirs(trx, req, customerId);
  await refuseYear(trx, { customerId, coverageServiceType, planLabel: planLabel || invoice.title, coverageCadence, visitCount, scheduledServiceId: invoice.scheduled_service_id });
}

// Once for a year that was saved: a refused one left no bill, and one whose answer then failed is told all the same.
async function ringSaved(req, id, { did, credit = 0 }) {
  const bill = await db('invoices').where({ id }).first('total').catch(() => null);
  if (!bill) return;
  const term = await db('annual_prepay_terms').where({ prepay_invoice_id: id }).first('coverage_service_type').catch(() => null);
  await ring(req, { invoiceId: id, what: 'annual prepay', did: `${did} ${term?.coverage_service_type || 'service'} (${money(Number(bill.total) + credit)})` });
}

const techAnnualPrepay = (name) => (req, res, next) => {
  if (!billingTech(req)) return next();
  const { body, did } = FORMS[name];
  const customerId = req.params.id;
  req.body = pick(req.body, body);
  if (name === 'record' && !IN_HAND.includes(req.body.method)) return res.status(409).json({ error: 'Record cash or a check. The office records anything else.' });
  // These words are printed on the bill, where an accepted estimate's name says its charges are on it.
  if ([req.body.note, req.body.reference, req.body.serviceType].some(namesEstimate)) return res.status(409).json({ error: ESTIMATE_NOTE });
  const theirs = lockedInvoiceCheck(req, 'set up a prepaid year for');
  let made;
  req.sendsNext = true;
  req.techHold = async (trx, invoice) => {
    made = invoice.id;
    await theirs(trx, made);
    await wholeAccountTheirs(trx, req, customerId);
  };
  const send = res.json.bind(res);
  res.json = (answer) => {
    const { invoice, appliedDepositCredit: credit } = answer;
    if (made) void ringSaved(req, made, { did, credit });
    if (!invoice) return send(pick(officeAmount(answer), REFUSAL));
    return send({ success: true, invoice: pick(invoice, ['id', 'invoice_number', 'total']), ...pick(answer, ['settledByDepositCredit', 'warnings']), sendNext: name === 'invoice' && !answer.settledByDepositCredit });
  };
  return next();
};

// The bill both handlers make: a technician's is checked before anything else uses it.
async function checkedPrepay(req, trx, invoice) {
  await req.techHold?.(trx, invoice);
  return invoice;
}

module.exports = { techAnnualPrepay, checkedPrepay, refuseMark, refuseUnmark, officeAmount };
