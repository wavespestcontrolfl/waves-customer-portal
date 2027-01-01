/**
 * Annual prepay for a technician who handles billing (owner 2026-12-30: "Yes, they can."), for a customer on their own route: bill
 * a year up front, or record one paid in cash or by check. The office's handlers do the work: in front of them, only the form's own
 * fields are kept, and `req.techHold` is asked inside the handler's own transaction, so what it refuses was never saved. The
 * bill is made without being sent (`sendsNext`): the page then uses the send every invoice of theirs uses (tech-invoices.js).
 */
const db = require('../models/db');
const { billingTech, money } = require('./tech-billing');
const { lockedInvoiceCheck, namesEstimate, ring, ESTIMATE_NOTE } = require('./tech-invoices');
const { homesVisited } = require('./customers/tech-customer-home');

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

// The year covers every home on the account, so each one must be theirs.
async function everyHomeTheirs(trx, req, customerId) {
  const { visited, single } = await homesVisited(req, customerId, trx, { lock: true });
  const homes = await trx('customer_properties').where({ customer_id: customerId, active: true }).pluck('id');
  if (!single && (!homes.length || homes.length !== visited.length)) throw refused('This customer has a home off your route. Ask the office.');
}

// Undoing a year changes what every home owes, as making one does.
async function refuseUnmark(trx, { annual_prepay_term_id: marked, customer_id: customerId }, req) {
  if (!marked) throw refused('This invoice is not a prepaid year any more. Open it again.');
  await everyHomeTheirs(trx, req, customerId);
}

// A bill of theirs becoming a prepaid year, for its own total. One that already is a year is the office's to change.
async function refuseMark(trx, { id, annual_prepay_term_id: marked, total, customer_id: customerId }, req) {
  if (req.body.customerId !== customerId) throw refused('This invoice belongs to another customer now. Open it again.');
  if (marked) throw refused('This invoice is already a prepaid year. Ask the office to change it.');
  if (await trx('payment_plans').where({ invoice_id: id, status: 'active' }).first('id')) throw refused('This invoice is on a payment plan. Ask the office.');
  if (Number(req.body.prepayAmount) !== Number(total)) throw refused('The prepaid amount is the invoice total. Open the invoice again.');
  if ([req.body.planLabel, req.body.coverageServiceType].some(namesEstimate)) throw refused(ESTIMATE_NOTE);
  await everyHomeTheirs(trx, req, customerId);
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
    await everyHomeTheirs(trx, req, customerId);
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
