'use strict';

// Strict proof-only triage closers (owner 2026-12-19):
//  - quote_booked_after_card: quote_promised closes ONLY when non-commercial,
//    sole open claimant, and a live parent booking after the card satisfies
//    triage-auto-resolve's canonical bookingCoversRequest (service, cadence,
//    property, unit, timing; fails closed when quote scope is missing).
//  - cancellation_handled_after_card: cancellation_request closes ONLY when
//    sole open claimant, 0 active future visits remain, AND job_status_history
//    records a real post-card transition to cancelled/canceled on the customer's
//    visit (bound to related_scheduled_service_id when present).
//  - reschedule_handled_after_card: reschedule_or_cancel closes ONLY when sole
//    open claimant, bound to a specific related_scheduled_service_id, AND
//    job_status_history records a real post-card transition of THAT visit to
//    rescheduled/cancelled/canceled.

const logger = require('./logger');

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

function isCommercialQuoteCard(item, commercialCallIds, parseMaybeJson) {
  if (item.call_log_id && commercialCallIds.has(String(item.call_log_id))) return true;
  const v2 = parseMaybeJson(item.call_extraction) || {};
  if (String(v2?.property?.property_type || '').toLowerCase() === 'commercial') return true;
  if (Array.isArray(v2?.triage_flags) && v2.triage_flags.includes('commercial_requires_quote')) return true;
  const payload = parseMaybeJson(item.payload) || {};
  return payload.is_commercial === true || payload.quote_scope?.is_commercial === true;
}

async function loadCommercialCallIds(conn, quoteCards) {
  const callIds = [...new Set(quoteCards.map((i) => i.call_log_id).filter(Boolean))];
  if (!callIds.length) return new Set();
  try {
    const rows = await conn('triage_items')
      .whereIn('call_log_id', callIds)
      .where({ reason_code: 'commercial_requires_quote' })
      .select('call_log_id');
    return new Set(rows.map((r) => String(r.call_log_id)));
  } catch (err) {
    logger.warn(`[triage-sweep] commercial sibling lookup failed: ${err.message}`);
    return null;
  }
}

async function loadQuoteBookingContext(conn, quoteCards, h) {
  const custIds = [...new Set(quoteCards.map((i) => i.call_customer_id))];
  try {
    const [propRows, visits, commercialCallIds, claimants] = await Promise.all([
      conn('customer_properties')
        .whereIn('customer_id', custIds)
        .where('active', true)
        .orderBy('id', 'asc')
        .select('id', 'customer_id', 'address_line1', 'address_line2', 'city', 'zip'),
      conn('scheduled_services')
        .whereIn('customer_id', custIds)
        .whereIn('status', [...h.LIVE_BOOKING_STATUSES])
        .orderBy('id', 'asc')
        .select(
          'id', 'customer_id', 'source_call_log_id', 'parent_service_id', 'recurring_parent_id',
          'status', 'service_type', 'service_category_snapshot', 'scheduled_date',
          'window_start', 'time_window', 'is_recurring', 'created_at', 'completed_at',
          'service_address_line1', 'service_address_line2', 'service_address_city', 'service_address_zip', 'property_id',
        ),
      loadCommercialCallIds(conn, quoteCards),
      h.loadCardClaimants(conn, custIds, 'quote_promised'),
    ]);
    if (!commercialCallIds) return null;
    const places = new Map();
    const activeCount = new Map();
    const soleProperty = new Map();
    for (const r of propRows || []) {
      places.set(String(r.id), {
        customer_id: r.customer_id,
        key: h.addressKey(r.address_line1),
        line1: r.address_line1,
        unit: h.unitOf(r.address_line1, r.address_line2),
        city: r.city,
        zip: r.zip,
      });
      const cid = String(r.customer_id);
      activeCount.set(cid, (activeCount.get(cid) || 0) + 1);
      soleProperty.set(cid, r);
    }
    for (const [cid, n] of activeCount) if (n !== 1) soleProperty.delete(cid);
    return { places, soleProperty, visitsByCust: groupByKey(visits, (v) => v.customer_id), commercialCallIds, claimants };
  } catch (err) {
    logger.warn(`[triage-sweep] quote booking context skipped: ${err.message}`);
    return null;
  }
}

async function flagQuoteBookedAfterCard(conn, quoteCards, flag, h) {
  if (!quoteCards.length) return;
  const ctx = await loadQuoteBookingContext(conn, quoteCards, h);
  if (!ctx) return;
  for (const item of quoteCards) {
    if (!h.soleClaimant(item, ctx.claimants, quoteCards)) continue;
    if (isCommercialQuoteCard(item, ctx.commercialCallIds, h.parseMaybeJson)) continue;
    const cid = String(item.call_customer_id);
    const sole = ctx.soleProperty.get(cid);
    const mine = (ctx.visitsByCust.get(cid) || []).map((v) => h.withSoleProperty(v, sole));
    const staffMade = h.staffBookingsAfterCard(item, mine);
    if (h.bookingCoversRequest(item, staffMade, { singleProperty: Boolean(sole), places: ctx.places, handMade: true })) {
      flag(item.id, 'quote_booked_after_card');
    }
  }
}

async function loadStatusTransitions(conn, custIds) {
  try {
    const [activeFuture, transitions] = await Promise.all([
      conn('scheduled_services')
        .whereIn('customer_id', custIds)
        .whereIn('status', ['pending', 'confirmed'])
        .select('id', 'customer_id', 'scheduled_date'),
      conn('job_status_history as h')
        .join('scheduled_services as ss', 'ss.id', 'h.job_id')
        .whereIn('ss.customer_id', custIds)
        .whereIn('h.to_status', [...RESCHED_OR_CANCEL_STATUSES])
        .select('h.job_id', 'h.from_status', 'h.to_status', 'h.transitioned_at', 'ss.customer_id'),
    ]);
    return {
      activeByCust: groupByKey(activeFuture, (v) => v.customer_id),
      transByCust: groupByKey(transitions, (t) => t.customer_id),
    };
  } catch (err) {
    logger.warn(`[triage-sweep] status-transition lookup skipped: ${err.message}`);
    return null;
  }
}

function hasPostCardTransition(transitions, { boundary, allowedStatuses, jobId = null }, h) {
  return (transitions || []).some((t) => allowedStatuses.has(t.to_status)
    && t.from_status !== t.to_status
    && (!jobId || String(t.job_id) === String(jobId))
    && h.strictlyAfter(t.transitioned_at, boundary));
}

async function flagCancelAndReschedule(conn, cancelCards, reschedCards, flag, now, h) {
  const all = [...cancelCards, ...reschedCards];
  if (!all.length) return;
  const custIds = [...new Set(all.map((i) => String(i.call_customer_id)))];
  const [data, cancelClaimants, reschedClaimants] = await Promise.all([
    loadStatusTransitions(conn, custIds),
    cancelCards.length ? h.loadCardClaimants(conn, [...new Set(cancelCards.map((i) => i.call_customer_id))], 'cancellation_request') : null,
    reschedCards.length ? h.loadCardClaimants(conn, [...new Set(reschedCards.map((i) => i.call_customer_id))], 'reschedule_or_cancel') : null,
  ]);
  if (!data) return;

  const todayEt = h.etCalendarDayOf(now);
  const isFuture = (v) => Boolean(h.toDate(v.scheduled_date)) && h.etCalendarDayOf(v.scheduled_date) >= todayEt;

  for (const item of cancelCards) {
    if (!h.soleClaimant(item, cancelClaimants, cancelCards)) continue;
    const cid = String(item.call_customer_id);
    if ((data.activeByCust.get(cid) || []).some(isFuture)) continue;
    if (hasPostCardTransition(data.transByCust.get(cid), {
      boundary: h.cardBoundary(item),
      allowedStatuses: CANCELLED_STATUSES,
      jobId: item.related_scheduled_service_id || null,
    }, h)) {
      flag(item.id, 'cancellation_handled_after_card');
    }
  }

  for (const item of reschedCards) {
    if (!item.related_scheduled_service_id) continue;
    if (!h.soleClaimant(item, reschedClaimants, reschedCards)) continue;
    const cid = String(item.call_customer_id);
    if (hasPostCardTransition(data.transByCust.get(cid), {
      boundary: h.cardBoundary(item),
      allowedStatuses: RESCHED_OR_CANCEL_STATUSES,
      jobId: item.related_scheduled_service_id,
    }, h)) {
      flag(item.id, 'reschedule_handled_after_card');
    }
  }
}

async function loadHandledCardProofEvidence(conn, items, flag, now, helpers) {
  const quoteCards = items.filter((i) => i.reason_code === 'quote_promised' && i.call_customer_id);
  const cancelCards = items.filter((i) => i.reason_code === 'cancellation_request' && i.call_customer_id);
  const reschedCards = items.filter((i) => i.reason_code === 'reschedule_or_cancel' && i.call_customer_id);
  await flagQuoteBookedAfterCard(conn, quoteCards, flag, helpers);
  await flagCancelAndReschedule(conn, cancelCards, reschedCards, flag, now, helpers);
}

module.exports = { loadHandledCardProofEvidence, isCommercialQuoteCard };
