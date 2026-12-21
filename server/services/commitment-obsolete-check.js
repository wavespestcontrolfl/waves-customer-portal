'use strict';

// Detects provably obsolete SMS/email call_commitments so the refresh loops
// auto-dismiss them cleanly (closing their open bell) instead of re-ringing
// indefinitely on pre-churn inbound scheduling asks for a currently inactive
// customer (`active === false` with a strict post-commitment churn DATE and
// zero upcoming active or pending-rescheduled visits).
const { etDateString } = require('../utils/datetime-et');
const { dateOnlyString, validDateOnly } = require('../utils/date-only');

// Pure visit-scheduling asks only (never quotes/estimates, billing/complaints,
// technician_follow_up issues, or staff promises).
const INACTIVE_OBSOLETE_KINDS = new Set([
  'schedule_visit',
  'send_appointment_confirmation',
  'send_reschedule_link',
]);
// 'rescheduled' is a pending rebooking request in Waves — never terminal, even past-dated.
const TERMINAL_VISIT_STATUSES = ['cancelled', 'canceled', 'completed', 'no_show', 'skipped'];

function sourceDateOf(row) {
  const raw = row?.sms_context?.source_at || row?.created_at || null;
  if (!raw) return null;
  const d = new Date(raw);
  return Number.isNaN(d.getTime()) ? null : d;
}

function isInboundRequestRow(row, direction) {
  if (!row || row.sms_context?.basis === 'promise') return false;
  return direction !== 'outbound';
}

async function hasUpcomingOrRescheduledVisits(conn, customerId, today) {
  const row = await conn('scheduled_services')
    .where({ customer_id: customerId })
    .where((q) => q
      .where((u) => u.where('scheduled_date', '>=', today)
        .where((sq) => sq.whereNull('status').orWhereNotIn('status', TERMINAL_VISIT_STATUSES)))
      .orWhere({ status: 'rescheduled' }))
    .first('id');
  return Boolean(row);
}

function hasPostCommitmentChurn(customer, sourceDate) {
  if (!sourceDate) return false;
  const churnDay = dateOnlyString(customer?.churned_at);
  return validDateOnly(churnDay) && churnDay > etDateString(sourceDate);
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

function resolveCommitmentCustomerId(row, customer, customerId) {
  return customer?.id || customerId || row.email_customer_id || row.sms_context?.customer_id || null;
}

async function evaluateObsoleteCommitment(conn, {
  row, customer = null, customerId = null, direction = 'inbound', now = new Date(),
} = {}) {
  if (!isOpenUnreviewedWaves(row) || !isInboundRequestRow(row, direction)) return null;
  if (!INACTIVE_OBSOLETE_KINDS.has(row.kind)) return null;
  const cid = resolveCommitmentCustomerId(row, customer, customerId);
  if (!cid || typeof conn !== 'function') return null;
  const cust = await loadCustomerActivity(conn, customer, cid);
  if (!cust || cust.active !== false) return null;
  if (!hasPostCommitmentChurn(cust, sourceDateOf(row))) return null;
  if (await hasUpcomingOrRescheduledVisits(conn, cid, etDateString(now))) return null;
  return {
    kind: 'obsolete_inactive_customer',
    basis: 'customer_inactive_no_upcoming_visits',
    resolution: 'Customer account became inactive after the request with no upcoming visits',
  };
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
  TERMINAL_VISIT_STATUSES,
  evaluateObsoleteCommitment,
  buildObsoleteFulfillment,
};
