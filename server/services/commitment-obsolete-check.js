'use strict';

// Detects provably obsolete SMS/email call_commitments so the refresh loops
// auto-dismiss them cleanly (closing their open bell) instead of re-ringing
// indefinitely on:
//   1. Bare single-word/courtesy acknowledgments ("Yes", "Ok", "Sounds good")
//      captured as kind='other'.
//   2. Schedule/visit/estimate asks for an inactive/cancelled customer who has
//      zero active upcoming non-terminal visits (never touches billing/refund/
//      complaint/'other' asks).
//   3. Pure estimate-decline / close-estimate messages ("close my estimate",
//      "went with another company") where all estimates are already closed/
//      declined/expired and the customer has no active upcoming recurring
//      service (never touches active-service cancellations).
const { etDateString } = require('../utils/datetime-et');
const { isBareAcknowledgment } = require('./sms-operational-extractor');

const INACTIVE_OBSOLETE_KINDS = new Set([
  'schedule_visit',
  'send_appointment_confirmation',
  'send_reschedule_link',
  'technician_follow_up',
  'send_estimate',
]);
const TERMINAL_VISIT_STATUSES = ['cancelled', 'canceled', 'completed', 'no_show', 'skipped', 'rescheduled'];
const OPEN_ESTIMATE_STATUSES = ['draft', 'sent', 'viewed'];
const SETTLED_ESTIMATE_STATUSES = ['declined', 'expired'];
const ESTIMATE_DECLINE_RE = /\b(?:close|cancel|decline|withdraw|disregard|remove)\s+(?:my|our|the|this)\s+(?:estimate|quote|proposal)\b|\b(?:went|going|decided\s+to\s+go|chose|hired|signed)\s+with\s+(?:another|a\s+different|someone\s+else)\b/i;
const SERVICE_OR_MONEY_GUARD_RE = /\b(?:service|services|account|plan|subscription|membership|autopay|auto[\s-]?pay|billing|invoice|refund|charge|payment|visit|visits|spray|treatment)\b/i;

function parseEvidenceQuotes(evidence) {
  let list = evidence;
  if (typeof list === 'string') {
    try { list = JSON.parse(list); } catch { list = []; }
  }
  if (!Array.isArray(list)) return [];
  return list
    .map((item) => (typeof item?.quote === 'string' ? item.quote.trim() : ''))
    .filter(Boolean);
}

function isBareAckCommitment(row) {
  if (!row || row.kind !== 'other') return false;
  if (!isBareAcknowledgment(row.description)) return false;
  const quotes = parseEvidenceQuotes(row.evidence);
  return quotes.length === 0 || quotes.every((q) => isBareAcknowledgment(q));
}

function matchesEstimateDecline(row) {
  if (!row || (row.kind !== 'other' && row.kind !== 'send_estimate')) return false;
  const texts = [String(row.description || '').trim(), ...parseEvidenceQuotes(row.evidence)].filter(Boolean);
  if (!texts.length) return false;
  const combined = texts.join(' ');
  if (SERVICE_OR_MONEY_GUARD_RE.test(combined)) return false;
  return ESTIMATE_DECLINE_RE.test(combined);
}

async function hasUpcomingVisits(conn, customerId, today, { recurringOnly = false } = {}) {
  const row = await conn('scheduled_services')
    .where({ customer_id: customerId })
    .where('scheduled_date', '>=', today)
    .where((q) => q.whereNull('status').orWhereNotIn('status', TERMINAL_VISIT_STATUSES))
    .modify((q) => {
      if (recurringOnly) q.where((rq) => rq.where({ is_recurring: true }).orWhereNotNull('recurring_parent_id'));
    })
    .first('id');
  return Boolean(row);
}

async function isDeclinedEstimateSettled(conn, customerId, today) {
  const openEstimate = await conn('estimates')
    .where({ customer_id: customerId })
    .whereIn('status', OPEN_ESTIMATE_STATUSES)
    .whereNull('archived_at')
    .first('id');
  if (openEstimate) return false;

  const settledEstimate = await conn('estimates')
    .where({ customer_id: customerId })
    .where((q) => q.whereIn('status', SETTLED_ESTIMATE_STATUSES).orWhereNotNull('archived_at'))
    .first('id');
  if (!settledEstimate) return false;

  return !(await hasUpcomingVisits(conn, customerId, today, { recurringOnly: true }));
}

async function loadCustomerActivity(conn, customer, customerId) {
  if (customer && Object.prototype.hasOwnProperty.call(customer, 'active')) return customer;
  if (!customerId) return null;
  return conn('customers')
    .where({ id: customerId })
    .whereNull('deleted_at')
    .first('id', 'active', 'churned_at');
}

function isOpenUnreviewedWaves(row) {
  return Boolean(row && row.status === 'open' && row.party === 'waves' && row.human_state == null);
}

function isInactiveCustomer(cust) {
  return Boolean(cust && (cust.active === false || cust.churned_at));
}

async function checkInactiveCustomerObsolete(conn, row, customer, cid, today) {
  if (!INACTIVE_OBSOLETE_KINDS.has(row.kind)) return null;
  const cust = await loadCustomerActivity(conn, customer, cid);
  if (!isInactiveCustomer(cust) || await hasUpcomingVisits(conn, cid, today)) return null;
  return {
    kind: 'obsolete_inactive_customer',
    basis: 'customer_inactive_no_upcoming_visits',
    resolution: 'Customer account is inactive with no upcoming visits',
  };
}

async function checkDeclinedEstimateObsolete(conn, row, cid, today) {
  if (!matchesEstimateDecline(row) || !(await isDeclinedEstimateSettled(conn, cid, today))) return null;
  return {
    kind: 'obsolete_estimate_declined',
    basis: 'estimate_already_declined',
    resolution: 'Estimate was already declined or closed',
  };
}

function resolveCommitmentCustomerId(row, customer, customerId) {
  return customer?.id || customerId || row.email_customer_id || row.sms_context?.customer_id || null;
}

async function evaluateObsoleteCommitment(conn, { row, customer = null, customerId = null, now = new Date() } = {}) {
  if (!isOpenUnreviewedWaves(row)) return null;
  if (isBareAckCommitment(row)) {
    return {
      kind: 'obsolete_bare_ack',
      basis: 'bare_acknowledgment',
      resolution: 'Dismissed bare acknowledgment (no action owed)',
    };
  }
  const cid = resolveCommitmentCustomerId(row, customer, customerId);
  if (!cid || typeof conn !== 'function') return null;
  const today = etDateString(now);
  return (await checkInactiveCustomerObsolete(conn, row, customer, cid, today))
    || checkDeclinedEstimateObsolete(conn, row, cid, today);
}

function buildObsoleteFulfillment(reason, now) {
  return {
    kind: reason.kind,
    basis: reason.basis,
    closed_by: 'commitment_obsolete_guard',
    closed_at: now.toISOString(),
  };
}

module.exports = {
  INACTIVE_OBSOLETE_KINDS,
  isBareAckCommitment,
  matchesEstimateDecline,
  evaluateObsoleteCommitment,
  buildObsoleteFulfillment,
};
