'use strict';

// Strict proof-only triage closers (owner 2026-12-19):
//  - quote_booked_after_card: quote_promised closes when a live parent visit
//    is booked for that customer within STAFF_WORK_MAX_AGE_DAYS after the card
//    (matching snapshotted service ask when present; never on automated SMS
//    reminders, unsent drafts, commercial quotes, recurring children, or
//    multi-card ambiguity).
//  - cancellation_handled_after_card: cancellation_request closes ONLY when the
//    customer has 0 active future visits, sole open claimant, AND either a
//    cancelled visit or a delivered human-authored staff SMS/push followed.
//  - reschedule_handled_after_card: reschedule_or_cancel closes ONLY when sole
//    open claimant AND either a visit status changed to cancelled/rescheduled,
//    a new live parent booking was created, or a delivered human-authored staff
//    SMS/push followed (never raw updated_at bumps from background jobs).

const logger = require('./logger');
const { excludeUnresolvedSendReservations } = require('./messaging/review-ask-reservation');
const { operatorReplySql, smsDeliveredSql } = require('./staff-contact');

const CANCELLED_VISIT_STATUSES = new Set(['cancelled', 'canceled']);

function groupByCustomerId(rows) {
  const map = new Map();
  for (const r of rows || []) {
    const k = String(r.customer_id);
    if (!map.has(k)) map.set(k, []);
    map.get(k).push(r);
  }
  return map;
}

async function loadHandledCardRows(conn, custIds, needSms) {
  let visits = [];
  let humanSms = [];
  try {
    visits = await conn('scheduled_services')
      .whereIn('customer_id', custIds)
      .select(
        'id', 'customer_id', 'source_call_log_id', 'parent_service_id', 'recurring_parent_id',
        'status', 'service_type', 'service_category_snapshot', 'scheduled_date',
        'created_at', 'updated_at',
      );
  } catch (err) {
    logger.warn(`[triage-sweep] handled-card visit lookup skipped: ${err.message}`);
    return null;
  }
  if (needSms) {
    try {
      humanSms = await excludeUnresolvedSendReservations(
        conn('sms_log')
          .whereIn('customer_id', custIds)
          .where({ direction: 'outbound' })
          .whereRaw(operatorReplySql('sms_log'))
          .whereRaw(smsDeliveredSql('sms_log')),
      ).select('customer_id', 'created_at');
    } catch (err) {
      logger.warn(`[triage-sweep] handled-card sms lookup skipped: ${err.message}`);
    }
  }
  return { visitsByCust: groupByCustomerId(visits), smsByCust: groupByCustomerId(humanSms) };
}

function isLiveParentBookingForCard(v, item, boundary, h) {
  if (!h.LIVE_BOOKING_STATUSES.has(v.status)) return false;
  if (v.parent_service_id || v.recurring_parent_id) return false;
  if (v.source_call_log_id && String(v.source_call_log_id) !== String(item.call_log_id)) return false;
  if (!h.strictlyAfter(v.created_at, boundary)) return false;
  return h.ageDays(boundary, h.toDate(v.created_at) || new Date(NaN)) <= h.STAFF_WORK_MAX_AGE_DAYS;
}

function flagQuoteBookedAfterCard(quoteCards, visitsByCust, claimants, flag, h) {
  for (const item of quoteCards) {
    if (!h.soleClaimant(item, claimants, quoteCards)) continue;
    const payload = h.parseMaybeJson(item.payload) || {};
    if (payload.is_commercial === true || payload.quote_scope?.is_commercial === true) continue;
    const boundary = h.cardBoundary(item);
    const matching = (visitsByCust.get(String(item.call_customer_id)) || [])
      .filter((v) => isLiveParentBookingForCard(v, item, boundary, h));
    if (!matching.length) continue;
    const reqs = h.requestedServiceTokens(item);
    if (reqs.length && !h.coveredByDistinct(reqs, matching, (v) => `${v.service_type || ''} ${v.service_category_snapshot || ''}`)) {
      continue;
    }
    flag(item.id, 'quote_booked_after_card');
  }
}

function flagCancelHandledAfterCard(cancelCards, visitsByCust, smsByCust, claimants, todayEt, flag, h) {
  const isFutureActive = (v) => (v.status === 'pending' || v.status === 'confirmed')
    && Boolean(h.toDate(v.scheduled_date)) && h.etCalendarDayOf(v.scheduled_date) >= todayEt;
  for (const item of cancelCards) {
    if (!h.soleClaimant(item, claimants, cancelCards)) continue;
    const custId = String(item.call_customer_id);
    const custVisits = visitsByCust.get(custId) || [];
    if (custVisits.some(isFutureActive)) continue;
    const boundary = h.cardBoundary(item);
    const floorMs = (h.toDate(boundary)?.getTime() || 0) - 60 * 60 * 1000;
    const cancelledAfter = custVisits.some((v) => CANCELLED_VISIT_STATUSES.has(v.status)
      && (h.toDate(v.updated_at)?.getTime() || 0) >= floorMs);
    const humanSmsAfter = (smsByCust.get(custId) || []).some((s) => h.strictlyAfter(s.created_at, boundary));
    if (cancelledAfter || humanSmsAfter) flag(item.id, 'cancellation_handled_after_card');
  }
}

function flagRescheduleHandledAfterCard(reschedCards, visitsByCust, smsByCust, claimants, flag, h) {
  for (const item of reschedCards) {
    if (!h.soleClaimant(item, claimants, reschedCards)) continue;
    const custId = String(item.call_customer_id);
    const custVisits = visitsByCust.get(custId) || [];
    const boundary = h.cardBoundary(item);
    const floorMs = (h.toDate(boundary)?.getTime() || 0) - 60 * 60 * 1000;
    const movedOrCancelled = custVisits.some((v) => (CANCELLED_VISIT_STATUSES.has(v.status) || v.status === 'rescheduled')
      && (h.toDate(v.updated_at)?.getTime() || 0) >= floorMs);
    const rebooked = custVisits.some((v) => isLiveParentBookingForCard(v, item, boundary, h));
    const humanSmsAfter = (smsByCust.get(custId) || []).some((s) => h.strictlyAfter(s.created_at, boundary));
    if (movedOrCancelled || rebooked || humanSmsAfter) flag(item.id, 'reschedule_handled_after_card');
  }
}

async function loadHandledCardProofEvidence(conn, items, flag, now, helpers) {
  const quoteCards = items.filter((i) => i.reason_code === 'quote_promised' && i.call_customer_id);
  const cancelCards = items.filter((i) => i.reason_code === 'cancellation_request' && i.call_customer_id);
  const reschedCards = items.filter((i) => i.reason_code === 'reschedule_or_cancel' && i.call_customer_id);
  if (!quoteCards.length && !cancelCards.length && !reschedCards.length) return;

  const custIds = [...new Set([...quoteCards, ...cancelCards, ...reschedCards].map((i) => String(i.call_customer_id)))];
  const data = await loadHandledCardRows(conn, custIds, Boolean(cancelCards.length || reschedCards.length));
  if (!data) return;

  const [quoteClaimants, cancelClaimants, reschedClaimants] = await Promise.all([
    quoteCards.length ? helpers.loadCardClaimants(conn, [...new Set(quoteCards.map((i) => i.call_customer_id))], 'quote_promised') : null,
    cancelCards.length ? helpers.loadCardClaimants(conn, [...new Set(cancelCards.map((i) => i.call_customer_id))], 'cancellation_request') : null,
    reschedCards.length ? helpers.loadCardClaimants(conn, [...new Set(reschedCards.map((i) => i.call_customer_id))], 'reschedule_or_cancel') : null,
  ]);
  flagQuoteBookedAfterCard(quoteCards, data.visitsByCust, quoteClaimants, flag, helpers);
  flagCancelHandledAfterCard(cancelCards, data.visitsByCust, data.smsByCust, cancelClaimants, helpers.etCalendarDayOf(now), flag, helpers);
  flagRescheduleHandledAfterCard(reschedCards, data.visitsByCust, data.smsByCust, reschedClaimants, flag, helpers);
}

module.exports = { loadHandledCardProofEvidence };
