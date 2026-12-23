/**
 * The billing a technician reads on a customer's profile (owner 2026-12-23: "I think we need to show them prices
 * collectively"): balance, invoices with their lines, payments, annual prepay and prepaid plans. The route has already
 * checked that the customer is on their route.
 *
 * Fields are picked, never passed through: an invoice row carries its public pay token and office notes, and a payment
 * its Stripe ids. A bill that goes to a third party stays with the office. The saved card's brand and last digits show
 * only to a technician who handles billing, who needs them to pick a refund.
 */
const db = require('../../models/db');
const { invoiceAmountDue } = require('../invoice-helpers');
const { techSafeInvoiceLineItems } = require('../invoice-property-lines');
const { openBalanceSummary } = require('../open-balance');
const { listCustomerPrepaidPlans } = require('../prepaid-series');
const { techHandlesBilling, techPaymentHistory } = require('../tech-billing');
const { mapInvoiceFor360, mapBillingSummaryFor360, mapPrepaidPlanFor360 } = require('./serialize-customer-360');

const INVOICE_FIELDS = ['id', 'invoice_number', 'status', 'created_at', 'due_date', 'subtotal', 'tax_amount', 'total',
  'credit_applied', 'amount_paid', 'amount_due'];
const LINE_FIELDS = ['description', 'quantity', 'unit_price', 'amount'];
const TERM_FIELDS = ['id', 'planLabel', 'status', 'termStart', 'termEnd', 'prepayAmount', 'coverageServiceType',
  'coverageVisitCount', 'lastScheduledServiceDate', 'renewalDecision'];
const pick = (row, fields) => Object.fromEntries(fields.map((field) => [field, row[field] ?? null]));

const techInvoice = (row) => ({
  ...pick(mapInvoiceFor360(row, invoiceAmountDue), INVOICE_FIELDS),
  line_items: techSafeInvoiceLineItems(row.line_items).map((line) => pick(line || {}, LINE_FIELDS)),
});
const withoutCard = ({ card_brand: _brand, last_four: _digits, ...payment }) => payment;

async function techCustomerBilling(req, customerId, { mapAnnualPrepayTerm, dateOnlyForApi }) {
  const [invoices, payments, balance, terms, plans] = await Promise.all([
    db('invoices').where({ customer_id: customerId }).whereNull('payer_id').orderBy('created_at', 'desc').limit(10),
    techPaymentHistory(customerId),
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
