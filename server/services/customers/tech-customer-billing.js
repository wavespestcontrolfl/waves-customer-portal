/**
 * The billing a technician reads on a customer's profile (owner 2026-12-23: "I think we need to show them prices
 * collectively"): balance, invoices with their lines, payments, annual prepay and prepaid plans. The route has already
 * checked that the customer is on their route.
 *
 * Fields are picked, never passed through: an invoice row carries its public pay token and office notes, and a payment
 * its Stripe ids. A bill that goes to a third party, and its payments, stay with the office: when who pays cannot be
 * told, the read fails rather than guess. A payment says which card paid it
 * only to a technician who handles billing, who needs that to pick a refund.
 *
 * techCustomerAccount adds what the customer page shows beside them (owner 2026-12-30, "Yes, they can."): saved cards, who
 * pays by default, and the estimates. See only: never a Stripe id, a pay link or an estimate's public token.
 */
const db = require('../../models/db');
const { dateOnlyString } = require('../../utils/date-only');
const { resolveBillingLane } = require('../billing-lane');
const { invoiceAmountDue } = require('../invoice-helpers');
const { techSafeInvoiceLineItems } = require('../invoice-property-lines');
const { openBalanceSummary } = require('../open-balance');
const { resolveForInvoice } = require('../payer');
const { loadLivePayerLinkage } = require('../payer-linkage');
const { listCustomerPrepaidPlans } = require('../prepaid-series');
const { namedToTechnicians } = require('../tech-own-estimates');
const { techHandlesBilling, techPaymentHistory } = require('../tech-billing');
const { mapEstimateFor360, mapInvoiceFor360, mapBillingSummaryFor360, mapPrepaidPlanFor360 } = require('./serialize-customer-360');

const INVOICE_FIELDS = ['id', 'invoice_number', 'status', 'created_at', 'due_date', 'subtotal', 'tax_amount', 'total',
  'credit_applied', 'amount_paid', 'amount_due'];
const LINE_FIELDS = ['description', 'quantity', 'unit_price', 'amount'];
const TERM_FIELDS = ['id', 'planLabel', 'status', 'termStart', 'termEnd', 'prepayAmount', 'coverageServiceType',
  'coverageVisitCount', 'lastScheduledServiceDate', 'renewalDecision'];
const CARD_FIELDS = ['method_type', 'card_brand', 'last_four', 'exp_month', 'exp_year', 'is_default'];
const ESTIMATE_FIELDS = ['id', 'estimate_slug', 'service_interest', 'status', 'created_at',
  'monthly_total', 'annual_total', 'onetime_total', 'oneTimeOffered', 'priceReferences'];
const CREDIT_FIELDS = ['id', 'delta', 'balance_after', 'source', 'created_at'];
const pick = (row, fields) => Object.fromEntries(fields.map((field) => [field, row[field] ?? null]));

// A discount taken off the whole invoice has no line of its own, so it gets one and the lines add up to the total.
function wholeInvoiceDiscount(row, lines) {
  const onLines = lines.filter((line) => line?.category !== 'deposit_credit' && Number(line?.amount) < 0)
    .reduce((sum, line) => sum - Number(line.amount), 0);
  const amount = Math.round((Number(row.discount_amount || 0) - onLines) * 100) / 100;
  return amount > 0 ? [{ description: row.discount_label || 'Discount', amount: -amount }] : [];
}

function techInvoice(row) {
  const lines = techSafeInvoiceLineItems(row.line_items);
  return {
    ...pick(mapInvoiceFor360(row, invoiceAmountDue), INVOICE_FIELDS),
    line_items: [...lines, ...wholeInvoiceDiscount(row, lines)].map((line) => pick(line || {}, LINE_FIELDS)),
  };
}
const withoutCard = ({ card_brand: _brand, last_four: _digits, ...payment }) => payment;

async function techCustomerBilling(req, customerId, { mapAnnualPrepayTerm, dateOnlyForApi }) {
  const payer = await loadLivePayerLinkage(customerId);
  if (payer.failed) throw new Error('Who pays this customer\'s invoices could not be checked');
  const [invoices, payments, balance, terms, plans] = await Promise.all([
    db('invoices').where({ customer_id: customerId }).whereNotIn('id', [...payer.payerInvoiceIds])
      .orderBy('created_at', 'desc').limit(10),
    techPaymentHistory(customerId, payer.isPayerLinked),
    openBalanceSummary(customerId, { displayLimit: 0 }),
    db('annual_prepay_terms').where({ customer_id: customerId }).orderBy('term_end', 'desc').limit(5),
    listCustomerPrepaidPlans(db, customerId),
  ]);
  return {
    invoices: invoices.map(techInvoice),
    payments: techHandlesBilling(req) ? payments : payments.map(withoutCard),
    billingSummary: mapBillingSummaryFor360(balance),
    annualPrepayTerms: terms.map((term) => pick(mapAnnualPrepayTerm(term), TERM_FIELDS)),
    prepaidPlans: plans.map((plan) => mapPrepaidPlanFor360(plan, dateOnlyForApi)),
  };
}

// While the customer may still pick one time in place of the plan, their one-time price is not the stored total
// (tech-own-estimates.js). Once they accept, the total is the price they took.
const withOneTimeOffer = (estimate) => (estimate.show_one_time_option && !estimate.accepted_service_mode
  ? { ...estimate, onetime_total: null, oneTimeOffered: true } : { ...estimate, oneTimeOffered: false });

// A declined estimate is left out whole, as it is in the history (tech-customer-history.js).
async function techCustomerAccount(req, { id, payer_id: payerId }, estimateDeps) {
  const [cards, payer, estimates] = await Promise.all([
    db('payment_methods').where({ customer_id: id }).whereRaw("LOWER(COALESCE(method_type, '')) = 'card'")
      .orderBy('is_default', 'desc').orderBy('created_at', 'desc'),
    resolveForInvoice({ customer: { id, payer_id: payerId }, throwOnError: true }),
    namedToTechnicians(db('estimates').where({ customer_id: id }), 'estimates').whereRaw("status IS DISTINCT FROM 'declined'").orderBy('created_at', 'desc'),
  ]);
  return {
    cards: cards.map((card) => pick(card, CARD_FIELDS)),
    payerName: payer.payerId ? payer.snapshot.display_name || 'Someone else (no name saved)' : null,
    estimates: estimates.map((estimate) => pick(withOneTimeOffer(mapEstimateFor360(estimate, estimateDeps)), ESTIMATE_FIELDS)),
    canOpenEstimates: require('./tech-customer-history').mayOpenEstimates(req),
  };
}

// The office's notes on a credit, who made it, and the log of charge attempts stay with the office.
const creditForTechnician = ({ balance, ledger }) => ({ balance, ledger: ledger.map((row) => pick(row, CREDIT_FIELDS)) });
// A charge date stays stored after the account leaves monthly billing: it is shown only when that charge will run, as on the
// customer's own Auto Pay page (routes/customer-autopay.js).
function autopayForTechnician(answer, customer) {
  const day = dateOnlyString(answer.next_charge_date);
  const pausedUntil = answer.state === 'paused' ? dateOnlyString(answer.paused_until) : null;
  const billsMonthly = resolveBillingLane(customer).mode === 'monthly_membership' && Number(customer.monthly_rate) > 0;
  return { state: answer.state, paused_until: pausedUntil, next_charge_date: billsMonthly && day && !(pausedUntil >= day) ? day : null };
}

module.exports = { techCustomerBilling, techCustomerAccount, creditForTechnician, autopayForTechnician };
