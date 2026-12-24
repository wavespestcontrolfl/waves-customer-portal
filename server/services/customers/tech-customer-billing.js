/**
 * The billing a technician reads on a customer's profile (owner 2026-12-23: "I think we need to show them prices
 * collectively"): balance, invoices with their lines, payments, annual prepay and prepaid plans. The route has already
 * checked that the customer is on their route.
 *
 * Fields are picked, never passed through: an invoice row carries its public pay token and office notes, and a payment
 * its Stripe ids. A bill that goes to a third party, and its payments, stay with the office: when who pays cannot be
 * told, the read fails rather than guess. The saved card's brand and last digits show
 * only to a technician who handles billing, who needs them to pick a refund.
 */
const db = require('../../models/db');
const { invoiceAmountDue } = require('../invoice-helpers');
const { techSafeInvoiceLineItems } = require('../invoice-property-lines');
const { openBalanceSummary } = require('../open-balance');
const { loadLivePayerLinkage } = require('../payer-linkage');
const { listCustomerPrepaidPlans } = require('../prepaid-series');
const { techHandlesBilling, techPaymentHistory } = require('../tech-billing');
const { mapInvoiceFor360, mapBillingSummaryFor360, mapPrepaidPlanFor360 } = require('./serialize-customer-360');

const INVOICE_FIELDS = ['id', 'invoice_number', 'status', 'created_at', 'due_date', 'subtotal', 'tax_amount', 'total',
  'credit_applied', 'amount_paid', 'amount_due'];
const LINE_FIELDS = ['description', 'quantity', 'unit_price', 'amount'];
const TERM_FIELDS = ['id', 'planLabel', 'status', 'termStart', 'termEnd', 'prepayAmount', 'coverageServiceType',
  'coverageVisitCount', 'lastScheduledServiceDate', 'renewalDecision'];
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

module.exports = { techCustomerBilling };
