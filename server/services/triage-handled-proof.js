'use strict';

// Strict proof-only closers for handled cancellation & reschedule cards (owner 2026-12-19):
//  - cancellation_handled_after_card: cancellation_request closes ONLY when
//    sole open claimant, bound to related_scheduled_service_id, customer has 0
//    active future visits, the bound visit CURRENTLY has status cancelled/canceled
//    (rejecting reversed/restored cancellations), AND job_status_history records
//    a real post-card transition to that status.
//  - reschedule_handled_after_card: reschedule_or_cancel closes ONLY when sole
//    open claimant, bound to related_scheduled_service_id, AND either:
//      (a) reschedule_log records a post-card slot change (date or window) on
//          that visit while the visit is still live, OR
//      (b) the bound visit CURRENTLY has status rescheduled/cancelled/canceled
//          AND job_status_history records a real post-card transition to it.

const logger = require('./logger');
const { dateOnlyString } = require('../utils/date-only');

const CANCELLED_STATUSES = new Set(['cancelled', 'canceled']);
const RESCHED_OR_CANCEL_STATUSES = new Set(['rescheduled', 'cancelled', 'canceled']);

function groupByKey(rows, keyFn) {
  const map = new Map();
  for (const r of rows || []) {
    const k = String(keyFn(r));
    if (!map.has(k)) map.set(k, []);
    map.get(k).push(r);
  }
  return map;
}

function rescheduleRowChangedSlot(row) {
  const origDate = dateOnlyString(row.original_date);
  const newDate = dateOnlyString(row.new_date);
  if (origDate && newDate && origDate !== newDate) return true;
  return String(row.original_window || '').trim() !== String(row.new_window || '').trim();
}

async function loadVisitAndHistoryEvidence(conn, custIds, boundIds) {
  try {
    const [activeFuture, boundVisits, transitions, reschedules] = await Promise.all([
      conn('scheduled_services')
        .whereIn('customer_id', custIds)
        .whereIn('status', ['pending', 'confirmed'])
        .select('id', 'customer_id', 'scheduled_date'),
      conn('scheduled_services')
        .whereIn('id', boundIds)
        .select('id', 'customer_id', 'status'),
      conn('job_status_history as h')
        .whereIn('h.job_id', boundIds)
        .whereIn('h.to_status', [...RESCHED_OR_CANCEL_STATUSES])
        .select('h.job_id', 'h.from_status', 'h.to_status', 'h.transitioned_at'),
      conn('reschedule_log')
        .whereIn('scheduled_service_id', boundIds)
        .select('scheduled_service_id', 'customer_id', 'original_date', 'new_date', 'original_window', 'new_window', 'created_at'),
    ]);
    return {
      activeByCust: groupByKey(activeFuture, (v) => v.customer_id),
      boundById: new Map((boundVisits || []).map((v) => [String(v.id), v])),
      transByJob: groupByKey(transitions, (t) => t.job_id),
      reschedByJob: groupByKey(reschedules, (r) => r.scheduled_service_id),
    };
  } catch (err) {
    logger.warn(`[triage-sweep] handled-card evidence lookup skipped: ${err.message}`);
    return null;
  }
}

function hasCurrentPostCardTransition(boundVisit, transitions, { boundary, allowedStatuses }, h) {
  if (!boundVisit || !allowedStatuses.has(boundVisit.status)) return false;
  return (transitions || []).some((t) => t.to_status === boundVisit.status
    && t.from_status !== t.to_status
    && h.strictlyAfter(t.transitioned_at, boundary));
}

function hasPostCardSlotReschedule(boundVisit, reschedules, boundary, h) {
  if (!boundVisit || !h.LIVE_BOOKING_STATUSES.has(boundVisit.status)) return false;
  return (reschedules || []).some((r) => String(r.customer_id) === String(boundVisit.customer_id)
    && rescheduleRowChangedSlot(r)
    && h.strictlyAfter(r.created_at, boundary));
}

function boundVisitForCard(item, boundById) {
  const bound = boundById.get(String(item.related_scheduled_service_id));
  return bound && String(bound.customer_id) === String(item.call_customer_id) ? bound : null;
}

function flagHandledCancellations(cancelCards, data, claimants, todayEt, flag, h) {
  const isFuture = (v) => Boolean(h.toDate(v.scheduled_date)) && h.etCalendarDayOf(v.scheduled_date) >= todayEt;
  for (const item of cancelCards) {
    if (!h.soleClaimant(item, claimants, cancelCards)) continue;
    if ((data.activeByCust.get(String(item.call_customer_id)) || []).some(isFuture)) continue;
    const bound = boundVisitForCard(item, data.boundById);
    if (bound && hasCurrentPostCardTransition(bound, data.transByJob.get(String(bound.id)), {
      boundary: h.cardBoundary(item),
      allowedStatuses: CANCELLED_STATUSES,
    }, h)) {
      flag(item.id, 'cancellation_handled_after_card');
    }
  }
}

function flagHandledReschedules(reschedCards, data, claimants, flag, h) {
  for (const item of reschedCards) {
    if (!h.soleClaimant(item, claimants, reschedCards)) continue;
    const bound = boundVisitForCard(item, data.boundById);
    if (!bound) continue;
    const boundary = h.cardBoundary(item);
    const jobId = String(bound.id);
    if (hasPostCardSlotReschedule(bound, data.reschedByJob.get(jobId), boundary, h)
      || hasCurrentPostCardTransition(bound, data.transByJob.get(jobId), {
        boundary,
        allowedStatuses: RESCHED_OR_CANCEL_STATUSES,
      }, h)) {
      flag(item.id, 'reschedule_handled_after_card');
    }
  }
}

async function loadHandledCardProofEvidence(conn, items, flag, now, h) {
  const cancelCards = items.filter((i) => i.reason_code === 'cancellation_request' && i.call_customer_id && i.related_scheduled_service_id);
  const reschedCards = items.filter((i) => i.reason_code === 'reschedule_or_cancel' && i.call_customer_id && i.related_scheduled_service_id);
  const all = [...cancelCards, ...reschedCards];
  if (!all.length) return;

  const custIds = [...new Set(all.map((i) => String(i.call_customer_id)))];
  const boundIds = [...new Set(all.map((i) => String(i.related_scheduled_service_id)))];
  const [data, cancelClaimants, reschedClaimants] = await Promise.all([
    loadVisitAndHistoryEvidence(conn, custIds, boundIds),
    cancelCards.length ? h.loadCardClaimants(conn, [...new Set(cancelCards.map((i) => i.call_customer_id))], 'cancellation_request') : null,
    reschedCards.length ? h.loadCardClaimants(conn, [...new Set(reschedCards.map((i) => i.call_customer_id))], 'reschedule_or_cancel') : null,
  ]);
  if (!data) return;

  flagHandledCancellations(cancelCards, data, cancelClaimants, h.etCalendarDayOf(now), flag, h);
  flagHandledReschedules(reschedCards, data, reschedClaimants, flag, h);
}

module.exports = { loadHandledCardProofEvidence, rescheduleRowChangedSlot };
