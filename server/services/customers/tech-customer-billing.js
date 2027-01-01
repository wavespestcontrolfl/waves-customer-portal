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
const { invoiceAmountDue } = require('../invoice-helpers');
const { techSafeInvoiceLineItems } = require('../invoice-property-lines');
const { openBalanceSummary } = require('../open-balance');
const { resolveForInvoice } = require('../payer');
const { loadLivePayerLinkage } = require('../payer-linkage');
const { listCustomerPrepaidPlans } = require('../prepaid-series');
const { collectStoredAccessCodes, redactFreeTextAccessCodes } = require('../technician-visit-scope');
const { namedToTechnicians } = require('../tech-own-estimates');
const { techHandlesBilling, techPaymentHistory } = require('../tech-billing');
const { AUTO_CLEARABLE_REASON } = require('../billing-pause');
const { etDateString } = require('../../utils/datetime-et');
const { mapEstimateFor360, mapInvoiceFor360, mapBillingSummaryFor360, mapPrepaidPlanFor360 } = require('./serialize-customer-360');

const INVOICE_FIELDS = ['id', 'invoice_number', 'status', 'created_at', 'due_date', 'subtotal', 'tax_amount', 'total',
  'credit_applied', 'amount_paid', 'amount_due'];
const LINE_FIELDS = ['description', 'quantity', 'unit_price', 'amount'];
const TERM_FIELDS = ['id', 'planLabel', 'status', 'termStart', 'termEnd', 'prepayAmount', 'coverageServiceType',
  'coverageVisitCount', 'lastScheduledServiceDate', 'renewalDecision'];
// What the prepay form starts a renewal from, for a technician who handles billing.
const RENEWAL_FIELDS = ['coverageCadence', 'prepayInvoiceSubtotal', 'prepaySetupFeeAmount', 'nextTermPrepayAmount'];
const CARD_FIELDS = ['method_type', 'card_brand', 'last_four', 'exp_month', 'exp_year', 'is_default'];
const ESTIMATE_FIELDS = ['id', 'estimate_slug', 'service_interest', 'status', 'created_at',
  'monthly_total', 'annual_total', 'onetime_total', 'oneTimePriceHeld', 'priceReferences'];
const CREDIT_FIELDS = ['id', 'delta', 'balance_after', 'source', 'created_at'];
const ROUTING_FIELDS = ['billing_contact_name', 'billing_email', 'appointment_notify_primary', 'service_report_notify_primary',
  'service_report_notify_billing'];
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
// That billing is paused, since when and whether Auto Pay did it: for a technician who handles billing, who may clear that one.
function billingPauseForTechnician(req, row) {
  if (!techHandlesBilling(req) || !row.service_paused_at) return {};
  return { servicePausedAt: row.service_paused_at, servicePausedOn: etDateString(new Date(row.service_paused_at)), servicePauseReason: row.service_pause_reason === AUTO_CLEARABLE_REASON ? AUTO_CLEARABLE_REASON : null };
}
const withoutCard = ({ card_brand: _brand, last_four: _digits, ...payment }) => payment;

async function techCustomerBilling(req, customerId, { mapAnnualPrepayTerm, dateOnlyForApi, officeTerms = [] }) {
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
    annualPrepayTerms: terms.map((term) => ({
      ...pick(mapAnnualPrepayTerm(term), TERM_FIELDS),
      ...(techHandlesBilling(req) ? pick(officeTerms.find(({ id }) => id === term.id) || {}, RENEWAL_FIELDS) : {}),
    })),
    prepaidPlans: plans.map((plan) => mapPrepaidPlanFor360(plan, dateOnlyForApi)),
  };
}

// A total of zero is a price still to be set. With one time offered in place of the plan, its price is not the stored total
// (tech-own-estimates.js) unless the customer took it: accepting one time saves the price they took. Written text can hold a
// gate code, which stays with the visit.
function techEstimate(estimate, codes) {
  const oneTimePriceHeld = estimate.show_one_time_option === true && estimate.accepted_service_mode !== 'one_time';
  const price = (value) => (Number(value) > 0 ? value : null);
  return pick({
    ...estimate, oneTimePriceHeld,
    service_interest: redactFreeTextAccessCodes(estimate.service_interest, codes),
    monthly_total: price(estimate.monthly_total), annual_total: price(estimate.annual_total),
    onetime_total: oneTimePriceHeld ? null : price(estimate.onetime_total),
    priceReferences: estimate.priceReferences.map((line) => ({ ...line, name: redactFreeTextAccessCodes(line.name, codes) })),
  }, ESTIMATE_FIELDS);
}

// Who gets which text and email, as the Contacts tab shows it.
const routingForTechnician = (row) => pick(row || {}, ROUTING_FIELDS);
// What a technician may change: the same fields, whatever else the request names.
const routingOnly = (updates) => Object.fromEntries(Object.entries(updates).filter(([field]) => ROUTING_FIELDS.includes(field)));

// A declined estimate is left out whole, as it is in the history (tech-customer-history.js).
async function techCustomerAccount(req, customer, estimateDeps) {
  const { id, payer_id: payerId } = customer;
  const [cards, payer, prefs, routing, estimates] = await Promise.all([
    db('payment_methods').where({ customer_id: id }).whereRaw("LOWER(COALESCE(method_type, '')) = 'card'")
      .orderBy('is_default', 'desc').orderBy('created_at', 'desc'),
    resolveForInvoice({ customer: { id, payer_id: payerId }, throwOnError: true }),
    db('property_preferences').where({ customer_id: id }).first(),
    db('notification_prefs').where({ customer_id: id }).first(),
    namedToTechnicians(db('estimates').where({ customer_id: id }), 'estimates').whereRaw("status IS DISTINCT FROM 'declined'").orderBy('created_at', 'desc'),
  ]);
  const codes = collectStoredAccessCodes(prefs, customer);
  return {
    cards: cards.map((card) => pick(card, CARD_FIELDS)),
    payerName: payer.payerId ? payer.snapshot.display_name || 'Someone else (no name saved)' : null,
    estimates: estimates.map((estimate) => techEstimate(mapEstimateFor360(estimate, estimateDeps), codes)),
    notificationPrefs: routingForTechnician(routing),
    canOpenEstimates: require('./tech-customer-history').mayOpenEstimates(req),
  };
}

// The office's notes on a credit, who made it, and the log of charge attempts stay with the office.
const creditForTechnician = ({ balance, ledger }) => ({ balance, ledger: ledger.map((row) => pick(row, CREDIT_FIELDS)) });
// No charge date: the stored one can outlive a change of billing day or type, or a month already paid.
const autopayForTechnician = ({ state, paused_until: until }) => ({ state, paused_until: state === 'paused' ? until : null });

module.exports = { billingPauseForTechnician, techCustomerBilling, techCustomerAccount, creditForTechnician, autopayForTechnician, routingForTechnician, routingOnly };
