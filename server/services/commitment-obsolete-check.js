'use strict';

// Detects provably obsolete SMS/email call_commitments so the refresh loops
// auto-dismiss them cleanly (closing their open bell) instead of re-ringing
// indefinitely on:
//   1. Bare single-word/courtesy acknowledgments ("Yes", "Ok", "Sounds good")
//      captured as kind='other'.
//   2. Inbound visit-scheduling requests for an inactive/cancelled customer
//      with post-commitment churn/cancellation proof and zero upcoming visits
//      (never dismisses send_estimate, staff promises, billing/refund, or asks
//      arriving after churn).
//   3. Whole-reply estimate declines (classified by estimate-reply-decline.js
//      on the full source message) where EVERY unarchived estimate is terminal,
//      a matching estimate was declined/archived on or after the message, and
//      the customer has no active upcoming recurring service.
const { etDateString } = require('../utils/datetime-et');
const { isBareAcknowledgment } = require('./sms-operational-extractor');
const { classifyEstimateReplyDecline } = require('./estimate-reply-decline');

const INACTIVE_OBSOLETE_KINDS = new Set([
  'schedule_visit',
  'send_appointment_confirmation',
  'send_reschedule_link',
  'technician_follow_up',
]);
const TERMINAL_VISIT_STATUSES = ['cancelled', 'canceled', 'completed', 'no_show', 'skipped', 'rescheduled'];
const CANCELLED_VISIT_STATUSES = ['cancelled', 'canceled'];
const TERMINAL_ESTIMATE_STATUSES = ['declined', 'expired', 'accepted', 'cancelled', 'canceled', 'superseded', 'void'];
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

function sourceDateOf(row) {
  const raw = row?.sms_context?.source_at || row?.created_at || null;
  if (!raw) return null;
  const d = new Date(raw);
  return Number.isNaN(d.getTime()) ? null : d;
}

function isBareAckCommitment(row) {
  if (!row || row.kind !== 'other') return false;
  if (!isBareAcknowledgment(row.description)) return false;
  const quotes = parseEvidenceQuotes(row.evidence);
  return quotes.length === 0 || quotes.every((q) => isBareAcknowledgment(q));
}

function matchesWholeReplyEstimateDecline(row, { sourceText = null, channel = 'email' } = {}) {
  if (!row || (row.kind !== 'other' && row.kind !== 'send_estimate')) return false;
  if (row.sms_context?.basis === 'promise') return false;
  const fullText = String(sourceText || '').trim();
  if (!fullText || SERVICE_OR_MONEY_GUARD_RE.test(fullText)) return false;
  const verdict = classifyEstimateReplyDecline({
    channel: channel === 'sms' ? 'sms' : 'email',
    bodyText: fullText,
    authOk: true,
  });
  return Boolean(verdict && verdict.disposition);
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

async function hasPostCommitmentCancellation(conn, customerId, customer, sourceDate) {
  if (!sourceDate) return false;
  if (customer?.churned_at && new Date(customer.churned_at) > sourceDate) return true;
  const cancelled = await conn('scheduled_services')
    .where({ customer_id: customerId })
    .whereIn('status', CANCELLED_VISIT_STATUSES)
    .where('updated_at', '>', sourceDate)
    .first('id');
  return Boolean(cancelled);
}

async function isDeclinedEstimateSettled(conn, customerId, today, sourceDate) {
  if (!sourceDate) return false;
  // Fail closed: any unarchived estimate whose status is not provably terminal
  // (including draft, sent, viewed, scheduled, sending, send_failed) blocks dismissal.
  const openEstimate = await conn('estimates')
    .where({ customer_id: customerId })
    .whereNull('archived_at')
    .where((q) => q.whereNull('status').orWhereNotIn('status', TERMINAL_ESTIMATE_STATUSES))
    .first('id');
  if (openEstimate) return false;

  // Require an estimate that already existed at/before the customer's reply and
  // was explicitly declined or archived on or after the reply.
  const settledEstimate = await conn('estimates')
    .where({ customer_id: customerId })
    .where('created_at', '<=', sourceDate)
    .where((q) => q.where({ status: 'declined' }).orWhereNotNull('archived_at'))
    .whereRaw('COALESCE(archived_at, updated_at) >= ?', [sourceDate])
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

async function checkInactiveCustomerObsolete(conn, row, customer, cid, today, sourceDate) {
  if (!INACTIVE_OBSOLETE_KINDS.has(row.kind) || row.sms_context?.basis === 'promise') return null;
  const cust = await loadCustomerActivity(conn, customer, cid);
  if (!isInactiveCustomer(cust)) return null;
  if (!(await hasPostCommitmentCancellation(conn, cid, cust, sourceDate))) return null;
  if (await hasUpcomingVisits(conn, cid, today)) return null;
  return {
    kind: 'obsolete_inactive_customer',
    basis: 'customer_inactive_no_upcoming_visits',
    resolution: 'Customer account became inactive after the request with no upcoming visits',
  };
}

async function checkDeclinedEstimateObsolete(conn, row, cid, today, sourceDate, { sourceText, channel }) {
  if (!matchesWholeReplyEstimateDecline(row, { sourceText, channel })) return null;
  if (!(await isDeclinedEstimateSettled(conn, cid, today, sourceDate))) return null;
  return {
    kind: 'obsolete_estimate_declined',
    basis: 'estimate_already_declined',
    resolution: 'Estimate was already declined or closed',
  };
}

function resolveCommitmentCustomerId(row, customer, customerId) {
  return customer?.id || customerId || row.email_customer_id || row.sms_context?.customer_id || null;
}

async function evaluateObsoleteCommitment(conn, { row, customer = null, customerId = null, sourceText = null, channel = 'email', now = new Date() } = {}) {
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
  const sourceDate = sourceDateOf(row);
  return (await checkInactiveCustomerObsolete(conn, row, customer, cid, today, sourceDate))
    || checkDeclinedEstimateObsolete(conn, row, cid, today, sourceDate, { sourceText, channel });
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
  TERMINAL_ESTIMATE_STATUSES,
  isBareAckCommitment,
  matchesWholeReplyEstimateDecline,
  evaluateObsoleteCommitment,
  buildObsoleteFulfillment,
};
