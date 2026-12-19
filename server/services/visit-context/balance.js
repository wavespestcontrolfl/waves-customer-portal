/**
 * Open-balance facts for schedule cards, dispatch, and tech tools: what the
 * homeowner currently owes on collectible self-pay invoices. Delegates to the
 * canonical services/open-balance.js summary so payer-billed (including live
 * post-invoice payer reassignments), statement-rolled, withdrawn packet,
 * chemical-review held, and $0-due invoices are all excluded identically.
 */
const defaultDb = require('../../models/db');
const { openBalanceSummary, applyOpenSelfPayPredicates } = require('../open-balance');

function zeroOpenInvoiceFacts() {
  return { balance: 0, count: 0, overdue: false, complete: true };
}

async function openInvoiceFacts(customerId, { db = defaultDb } = {}) {
  if (!customerId) return zeroOpenInvoiceFacts();
  const summary = await openBalanceSummary(customerId, { database: db });
  if (!summary || summary.complete === false) {
    return { balance: null, count: null, overdue: false, complete: false, unavailable: true };
  }
  return {
    balance: Number(summary.total || 0),
    count: Number(summary.count || 0),
    overdue: Number(summary.overdueCount || 0) > 0,
    complete: true,
  };
}

// Single batched pre-filter for multi-stop day feeds: finds which customers have
// at least one candidate open self-pay invoice (same SQL predicates as
// openBalanceSummary). Customers absent from the returned Set have zero open
// self-pay invoices; customers present run openInvoiceFacts() for live payer
// re-resolution. Throws on DB error so callers never mistake an outage for $0.
async function loadOpenSelfPayCandidateCustomerIds(customerIds, { db = defaultDb } = {}) {
  const ids = [...new Set((customerIds || []).filter(Boolean))];
  if (!ids.length) return new Set();
  const rows = await applyOpenSelfPayPredicates(db('invoices').whereIn('customer_id', ids))
    .distinct('customer_id');
  return new Set((rows || []).map((r) => String(r.customer_id)));
}

module.exports = { openInvoiceFacts, zeroOpenInvoiceFacts, loadOpenSelfPayCandidateCustomerIds };
