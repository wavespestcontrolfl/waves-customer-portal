'use strict';

/**
 * What a customer who cancelled one service hears about the one they keep (owner 2026-12-30, "Yes." to this wording):
 *   per visit: "Your Pest Control service continues at $90 per visit, starting with your next visit."
 *   monthly:   "Your Pest Control service continues at $50 per month."
 * Dropping a service can lower the WaveGuard tier and raise what the kept one costs, so "continue as before" was wrong.
 *
 * The price is read from the plan as it stands when the message is sent, never from the run that changed it, so a
 * retried message says the same thing. It is named only when every coming visit of the service bills that one amount;
 * otherwise, or with several services kept, the message keeps the words it had (no other wording is approved yet).
 */

const db = require('../models/db');
const logger = require('./logger');
const { etDateString } = require('../utils/datetime-et');
const { dateOnlyString } = require('../utils/date-only');
const { resolveBillingLane, completionInvoiceAmount } = require('./billing-lane');
const { FAMILY_LABELS, money } = require('./cancellation-resolution/templates');

async function loadLiveRows(customerId) {
  const { CANCELLABLE_STATUSES } = require('./cancellation-processor');
  const rows = await db('scheduled_services as s')
    .leftJoin('services as sv', 's.service_id', 'sv.id')
    .where('s.customer_id', customerId)
    .where((q) => q.where('s.recurring_ongoing', true).orWhereIn('s.status', CANCELLABLE_STATUSES))
    .select('s.*', 'sv.service_key', 'sv.name as service_name');
  const today = etDateString();
  const upcoming = (row) => CANCELLABLE_STATUSES.includes(String(row.status))
    && (row.status === 'rescheduled' || dateOnlyString(row.scheduled_date) >= today);
  return rows.map((row) => ({ ...row, upcoming: upcoming(row) })).filter((row) => row.upcoming || row.recurring_ongoing);
}

// The one amount every coming visit of these rows bills, or null: booked visits, and the ones the series adds next.
async function perVisitPrice(customer, rows) {
  const booked = rows.filter((row) => row.upcoming && !row.is_callback);
  if (!booked.length || booked.some((row) => row.payer_id || Number(row.prepaid_amount) > 0)) return null;
  // A visit already invoiced keeps its old terms.
  const invoiced = await db('invoices').whereIn('scheduled_service_id', booked.map((row) => row.id)).whereNot({ status: 'void' }).first('id');
  if (invoiced) return null;
  const prices = booked.map((row) => completionInvoiceAmount({
    estimatedPrice: row.estimated_price, primaryLinePrice: row.primary_line_price, serviceType: row.service_type,
    perApplicationBilling: true, perApplicationFee: customer.per_application_fee, billingMode: customer.billing_mode,
  }));
  const { seriesNextOccurrencePrices } = require('../routes/admin-schedule');
  for (const root of rows.filter((row) => row.is_recurring && row.recurring_ongoing && !row.recurring_parent_id)) {
    const next = await seriesNextOccurrencePrices(db, root.id);
    if (next?.unverified) return null;
    prices.push(...(next?.prices || []).map(Number));
  }
  return prices.every((price) => price > 0 && price === prices[0]) ? prices[0] : null;
}

async function readService(customerId, cancelled) {
  const customer = await db('customers').where({ id: customerId })
    .first('id', 'billing_mode', 'waveguard_tier', 'monthly_rate', 'per_application_fee', 'payer_id');
  const lane = resolveBillingLane(customer).mode;
  // A tier change moves the price of these two billing types only, and a payer's customer never sees the price.
  if (customer.payer_id || !['per_application', 'monthly_membership'].includes(lane)) return null;
  const { familyOfServiceRow } = require('./cancellation-processor');
  const rows = (await loadLiveRows(customerId)).map((row) => ({ ...row, family: familyOfServiceRow(row) }));
  const kept = Object.keys(FAMILY_LABELS).filter((family) => !cancelled.includes(family) && rows.some((row) => row.family === family));
  if (kept.length !== 1) return null;
  const [family] = kept;
  if (lane === 'per_application') {
    const price = await perVisitPrice(customer, rows.filter((row) => row.family === family));
    return price && { family, line: `Your ${FAMILY_LABELS[family]} service continues at ${money(price)} per visit, starting with your next visit.` };
  }
  const { loadComponents } = require('./plan-rate-ledger');
  const rate = Number((await loadComponents(db, customer.id)).find((row) => row.family_key === family)?.monthly_rate);
  return rate > 0 ? { family, line: `Your ${FAMILY_LABELS[family]} service continues at ${money(rate)} per month.` } : null;
}

/**
 * @param {string} customerId
 * @param {object|null} result the cancellation run: `scope` (families it ended) and `remaining` (families it kept)
 * @returns {Promise<{ remaining: string[], line: string|null }>} the kept families, and the price line when there is
 *   one. No line keeps the message's own words. Never throws.
 */
async function continuingService(customerId, result) {
  const asRun = { remaining: result?.remaining || [], line: null };
  if (!result?.scope?.length) return asRun;
  try {
    const service = await readService(customerId, result.scope);
    // A retry's result may not name the kept service; the live plan does.
    return service ? { remaining: [service.family], line: service.line } : asRun;
  } catch (err) {
    logger.warn(`[continuing-service-line] price not read for customer ${customerId}: ${err.message}`);
    return asRun;
  }
}

module.exports = { continuingService };
