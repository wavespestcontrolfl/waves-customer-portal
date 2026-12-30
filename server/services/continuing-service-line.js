'use strict';

/**
 * What a customer who cancelled one service hears about what they keep (owner 2026-12-30, "Yes." to this wording):
 *   one kept:    "Your Pest Control service continues at $90 per application, starting with your next visit."
 *   two kept:    "Your Pest Control service continues at $90 per application and Mosquito at $60, starting with your next visit."
 *   monthly:     "Your Pest Control service continues at $50 per month."
 *   no one price: "Your Pest Control service continues."
 * Dropping a service can lower the WaveGuard tier and raise what the kept one costs, so "continue as before" was wrong.
 *
 * The price is read from the plan as it stands when the message is sent, never from the run that changed it, so a
 * retried message says the same thing. It is named only when every kept service bills one amount on all its coming
 * visits. Three or more kept services are named without prices, which keeps the text within two segments.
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

// The price of each kept family, or null when any of them has no single one to name.
async function keptPrices(customer, lane, families, rows) {
  if (lane === 'per_application') {
    const prices = [];
    for (const family of families) prices.push(await perVisitPrice(customer, rows.filter((row) => row.family === family)));
    return prices.every(Boolean) ? prices : null;
  }
  const { loadComponents } = require('./plan-rate-ledger');
  const components = await loadComponents(db, customer.id);
  const rates = families.map((family) => Number(components.find((row) => row.family_key === family)?.monthly_rate));
  return rates.every((rate) => rate > 0) ? rates : null;
}

async function readKept(customerId, cancelled) {
  const customer = await db('customers').where({ id: customerId })
    .first('id', 'billing_mode', 'waveguard_tier', 'monthly_rate', 'per_application_fee', 'payer_id');
  const { familyOfServiceRow } = require('./cancellation-processor');
  const rows = (await loadLiveRows(customerId)).map((row) => ({ ...row, family: familyOfServiceRow(row) }));
  const families = Object.keys(FAMILY_LABELS).filter((family) => !cancelled.includes(family) && rows.some((row) => row.family === family));
  const lane = resolveBillingLane(customer).mode;
  // A tier change moves the price of these two billing types only, and a payer's customer never sees the price.
  const priced = !customer.payer_id && ['per_application', 'monthly_membership'].includes(lane) && [1, 2].includes(families.length);
  return { families, lane, prices: priced ? await keptPrices(customer, lane, families, rows) : null };
}

const LIST = new Intl.ListFormat('en-US', { type: 'conjunction' });

function continuingLine({ families, lane, prices }) {
  const names = families.map((family) => FAMILY_LABELS[family]).filter(Boolean);
  if (!names.length) return null;
  if (!prices) return `Your ${LIST.format(names)} ${names.length > 1 ? 'services continue' : 'service continues'}.`;
  const [unit, end] = lane === 'per_application' ? ['per application', ', starting with your next visit'] : ['per month', ''];
  const second = names[1] ? ` and ${names[1]} at ${money(prices[1])}` : '';
  return `Your ${names[0]} service continues at ${money(prices[0])} ${unit}${second}${end}.`;
}

/**
 * @param {string} customerId
 * @param {object|null} result the cancellation run: `scope` (families it ended) and `remaining` (families it kept)
 * @returns {Promise<string|null>} the sentence about the kept services, or null when none is known. Never throws.
 */
async function continuingServiceLine(customerId, result) {
  if (!result?.scope?.length) return null;
  const asRun = { families: result.remaining || [], prices: null };
  try {
    // A retry's result may not name the kept service; the live plan does.
    const kept = await readKept(customerId, result.scope);
    return continuingLine(kept.families.length ? kept : asRun);
  } catch (err) {
    logger.warn(`[continuing-service-line] price not read for customer ${customerId}: ${err.message}`);
    return continuingLine(asRun);
  }
}

module.exports = { continuingServiceLine };
