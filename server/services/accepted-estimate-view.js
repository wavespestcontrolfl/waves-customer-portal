/**
 * What a customer agreed to on an accepted estimate, beside what they are billed now (staff only, read-only). The signed
 * terms and the device they were accepted on print in the staff PDF, not here.
 *
 * Nothing here computes a price. The agreed lines are the ones the staff PDF prints (normalizeProposal in the caller's
 * billing options) and the bill for a visit is the close-out's own answer (loadCloseoutInputs + deriveBillingExpectation).
 * A comparison is made only when both sides are the same unit for the same service; anything else is shown and never
 * flagged, so a difference on the screen is a real one.
 */
const db = require('../models/db');
const { normalizeProposal } = require('./estimate-proposal');
const { withoutDuplicateWaveGuardSetupRow } = require('./estimate-document-setup-fee');
const { ACCEPT_SOURCE } = require('./commercial-first-visit');
const { serviceKeysFromText } = require('./estimate-service-lines');
const { loadCloseoutInputs, deriveBillingExpectation } = require('./closeout-status');
const { resolveBillingLane } = require('./billing-lane');
const { invoiceAmountDue, isInvoiceCollectibleStatus } = require('./invoice-helpers');
const { dateOnlyString } = require('../utils/date-only');
const { etDateString } = require('../utils/datetime-et');

const UPCOMING_STATUSES = ['pending', 'confirmed'];
const MAX_VISITS = 4;
const MAX_INVOICES = 5;
const PER_VISIT_KINDS = new Set(['invoice', 'auto_charge', 'prepaid', 'payer']);

const cents = (value) => Math.round(Number(value) * 100);
const list = (value) => (Array.isArray(value) ? value : []);
const amountOrNull = (value) => (Number(value) > 0 ? Number(value) : null);

// One shape for the proposal's three row containers.
function agreedLines(proposal) {
  return [
    ...list(proposal.buildings).flatMap((building) => list(building.lineItems)).map((line) => ({
      label: String(line.description || '').replace(/\s+—\s+\d+\s+applications?\/yr\s*$/, '').trim() || 'Service',
      service: line.service || null, amount: line.amount, unit: line.frequency, visitsPerYear: line.visitsPerYear || null,
    })),
    ...list(proposal.programs).map((program) => ({
      label: program.label, service: program.service, amount: program.pricePerApplication,
      unit: 'per_application', visitsPerYear: program.frequencyPerYear,
    })),
    ...list(proposal.correctiveWork).map((work) => ({
      label: work.label, service: work.service, amount: work.amount, unit: 'one_time', visitsPerYear: null,
    })),
  ];
}

// Who accepted it, or null when that is not on record. 'manual_accept' is also stamped when a commercial customer books
// their first visit online and when a recorded call is accepted for them, so staff is named only from the accept's log row.
async function acceptedVia(estimate, knex) {
  if (estimate.price_locked_by === 'customer_accept') return 'customer';
  if (estimate.price_locked_by !== 'manual_accept') return null;
  const log = await knex('activity_log').where({ estimate_id: estimate.id, action: 'estimate_manual_accept' })
    .orderBy('created_at', 'desc').first('admin_user_id', 'metadata');
  if (log?.metadata?.source === ACCEPT_SOURCE) return 'customer';
  return log?.admin_user_id ? 'staff' : null;
}

// A failed read must never look like a price: the visit's bill is then unknown.
function billingReadFailed(inputs) {
  return !inputs.visit || inputs.customerLookupFailed || inputs.payerBilled === null || inputs.autopayActive === null
    || inputs.liveInvoiceLookupFailed || inputs.terminalInvoiceLookupFailed
    || inputs.siblingInvoiceLookupFailed === true || inputs.annualCoverageLookupFailed === true || inputs.duesLookupFailed === true;
}

async function visitBill(visit, knex) {
  const base = { id: visit.id, date: dateOnlyString(visit.scheduled_date), serviceType: visit.service_type };
  const inputs = await loadCloseoutInputs(visit.id, { knex });
  // The visit's own invoice is its bill (it is reused, never repriced) and is listed with the invoices.
  if (inputs.liveInvoice || inputs.terminalInvoice) return { ...base, kind: 'invoiced', amount: null, stampedPrice: false };
  if (inputs.siblingInvoice?.invoice) return { ...base, kind: 'covered_sibling_invoice', amount: null, stampedPrice: false };
  const expected = billingReadFailed(inputs) ? null : deriveBillingExpectation(inputs);
  if (!expected) return { ...base, kind: 'unknown', amount: null, stampedPrice: false };
  return {
    ...base,
    kind: expected.kind,
    // A covered visit's gross is the plan's own rate, not a price for the visit.
    amount: PER_VISIT_KINDS.has(expected.kind) ? expected.grossAmount ?? expected.amount ?? null : null,
    stampedPrice: visit.estimated_price != null,
    perApplication: inputs.lane?.mode === 'per_application',
  };
}

// The next open visit of each service this estimate booked.
async function nextVisits(estimateId, knex) {
  const rows = await knex('scheduled_services')
    .where({ source_estimate_id: estimateId })
    .whereIn('status', UPCOMING_STATUSES)
    .where('scheduled_date', '>=', etDateString())
    .orderBy('scheduled_date', 'asc')
    .select('id', 'scheduled_date', 'service_type', 'estimated_price', 'is_recurring');
  const byService = new Map();
  for (const row of rows) if (!byService.has(row.service_type)) byService.set(row.service_type, row);
  return [...byService.values()].slice(0, MAX_VISITS);
}

// A commercial program is authored as 'pest' and books as 'Commercial Pest Control' (commercial-first-visit.js).
const serviceIdentity = (...text) => serviceKeysFromText(...text).map((key) => key.replace(/^commercial_/, '')).join();

// The one agreed line a visit's price can be held against, or null.
function lineForVisit(row, bill, lines, hasAddOns) {
  if (hasAddOns || !PER_VISIT_KINDS.has(bill.kind) || !(Number(bill.amount) > 0)) return null;
  // With no price of its own, only a per-application customer's visit bills an application price; others bill the plan's rate.
  if (!bill.stampedPrice && !bill.perApplication) return null;
  const unit = row.is_recurring === true ? 'per_application' : 'one_time';
  const sameUnit = lines.filter((line) => line.unit === unit);
  // A multi-service visit with no price of its own bills the plan's combined fee, which is no single line's price.
  if (sameUnit.length > 1 && !bill.stampedPrice) return null;
  const visitKeys = serviceIdentity(row.service_type);
  const matches = sameUnit.filter((line) => visitKeys && serviceIdentity(line.service, line.label) === visitKeys);
  return matches.length === 1 ? matches[0] : null;
}

async function billedVisits(estimate, lines, knex) {
  const rows = await nextVisits(estimate.id, knex);
  if (!rows.length) return [];
  const addOnRows = await knex('scheduled_service_addons').whereIn('scheduled_service_id', rows.map((row) => row.id))
    .distinct('scheduled_service_id');
  const withAddOns = new Set(addOnRows.map((row) => row.scheduled_service_id));
  const visits = [];
  // One visit at a time: each bill is its own set of reads.
  for (const row of rows) {
    const bill = await visitBill(row, knex);
    const line = lineForVisit(row, bill, lines, withAddOns.has(row.id));
    visits.push({
      id: bill.id, date: bill.date, serviceType: bill.serviceType, kind: bill.kind, amount: bill.amount,
      agreedAmount: line ? line.amount : null,
      differs: line ? cents(line.amount) !== cents(bill.amount) : null,
    });
  }
  return visits;
}

// A one-time accept leaves the recurring option's totals on the row; the customer did not agree to them.
const tookOneTime = (estimate) => estimate.accepted_service_mode === 'one_time';

// customers.monthly_rate is the whole account's rate. It is held against this estimate only when no other accepted
// recurring estimate can be part of it.
async function monthlyRate(estimate, customer, knex) {
  if (resolveBillingLane(customer).mode !== 'monthly_membership') return null;
  const amount = amountOrNull(customer.monthly_rate);
  const agreed = tookOneTime(estimate) ? null : amountOrNull(estimate.monthly_total);
  if (!amount || !agreed) return { amount, agreedAmount: null, differs: null };
  const other = await knex('estimates').where({ customer_id: customer.id, status: 'accepted' })
    .whereNot({ id: estimate.id }).where('monthly_total', '>', 0)
    .whereRaw("accepted_service_mode IS DISTINCT FROM 'one_time'").first('id');
  if (other) return { amount, agreedAmount: null, differs: null };
  return { amount, agreedAmount: agreed, differs: cents(amount) !== cents(agreed) };
}

async function recentInvoices(estimateId, knex) {
  const rows = await knex('invoices as i')
    .join('scheduled_services as ss', 'ss.id', 'i.scheduled_service_id')
    .where('ss.source_estimate_id', estimateId)
    .whereNotIn('i.status', ['void', 'canceled', 'cancelled'])
    .orderBy('i.created_at', 'desc')
    .limit(MAX_INVOICES)
    .select('i.id', 'i.invoice_number', 'i.status', 'i.total', 'i.credit_applied', 'i.amount_paid', 'ss.scheduled_date', 'ss.service_type');
  return rows.map((row) => ({
    id: row.id, number: row.invoice_number, status: row.status, total: Number(row.total),
    due: isInvoiceCollectibleStatus(row.status) ? invoiceAmountDue(row) : 0,
    date: dateOnlyString(row.scheduled_date), serviceType: row.service_type,
  }));
}

async function billedNow(estimate, lines, knex) {
  const customer = estimate.customer_id
    ? await knex('customers').where({ id: estimate.customer_id }).first('id', 'billing_mode', 'waveguard_tier', 'monthly_rate')
    : null;
  if (!customer) return null;
  return {
    lane: resolveBillingLane(customer).mode,
    monthly: await monthlyRate(estimate, customer, knex),
    visits: await billedVisits(estimate, lines, knex),
    invoices: await recentInvoices(estimate.id, knex),
  };
}

/**
 * @param estimate the accepted `estimates` row
 * @param pdfOptions the billing options the staff PDF renders this row with
 */
async function acceptedEstimateView(estimate, pdfOptions, { knex = db } = {}) {
  const { normalizeManualDiscountSummary } = require('../routes/estimate-public');
  const { recurringMode, livePricing = null, setupFeeDisplay = null } = pdfOptions;
  const proposal = withoutDuplicateWaveGuardSetupRow(
    normalizeProposal(estimate, { recurringMode, livePricing }), { estimate, setupFeeDisplay },
  );
  const lines = agreedLines(proposal);
  const data = typeof estimate.estimate_data === 'string' ? JSON.parse(estimate.estimate_data) : estimate.estimate_data;
  const recurring = !tookOneTime(estimate);
  const summary = normalizeManualDiscountSummary(data || {});
  const discount = recurring || !/^recurring/.test(summary?.scope || '') ? summary : null;
  return {
    accepted: { at: estimate.accepted_at, via: await acceptedVia(estimate, knex) },
    agreed: {
      lines: lines.map(({ label, amount, unit, visitsPerYear }) => ({ label, amount, unit, visitsPerYear })),
      monthlyAverage: recurring ? amountOrNull(estimate.monthly_total) : null,
      yearly: recurring ? amountOrNull(estimate.annual_total) : null,
      setupFee: amountOrNull(setupFeeDisplay?.amount),
      discount: discount ? { label: discount.label, amount: discount.amount } : null,
    },
    billed: await billedNow(estimate, lines, knex),
  };
}

module.exports = { acceptedEstimateView, lineForVisit };
