'use strict';

// Standing record-based check for accepted estimates that still have no booked
// or completed non-assessment visit (owner ruling 2026-12-07 "ok do your picks").
// Shared between GET /api/admin/estimates (Needs visit list) and
// admin-alert-relevance.js (auto-closing doneWhen='visit_booked' alerts).

const { excludeAssessmentBookings } = require('./assessment-booking');
const { isReService } = require('./re-service');
const { etDateString } = require('../utils/datetime-et');
const { loadCustomerLeft, quoteCustomerLeftSql } = require('./customer-stages');

const TERMINAL_UNBOOKED_STATUSES = Object.freeze(['cancelled', 'rescheduled', 'skipped', 'no_show']);
const ACCEPT_WINDOW_SLACK_MS = 60 * 60 * 1000;

function parseEstimateDataSafe(raw) {
  if (!raw) return null;
  if (typeof raw === 'object') return raw;
  try { return JSON.parse(String(raw)); } catch { return null; }
}

function validTimeMs(raw) {
  if (!raw) return null;
  const ms = new Date(raw).getTime();
  return Number.isFinite(ms) ? ms : null;
}

// A visit that names the estimate is its visit. Another visit of the customer counts only when it was booked since the
// quote was made: a visit already on the calendar then, or a later one of that series, is for something else (owner
// 2026-12-23). loadCandidateVisits dates a later series visit by when
// its series was booked, and leaves out follow-ups and free re-services.
function singleVisitMatches(v, { estId, linkedSvcId, custId, quotedMs, acceptMs, acceptDateEt }) {
  if (v.source_estimate_id && String(v.source_estimate_id) === estId) return true;
  if (linkedSvcId && String(v.id) === linkedSvcId) return true;
  if (!custId || String(v.customer_id || '') !== custId) return false;
  const visitCreatedMs = validTimeMs(v.created_at);
  if (acceptMs !== null && visitCreatedMs !== null && visitCreatedMs >= acceptMs - ACCEPT_WINDOW_SLACK_MS) {
    return true;
  }
  if (visitCreatedMs !== null && visitCreatedMs < quotedMs) return false; // an unknown quote time (null) rules out nothing
  return Boolean(acceptDateEt && v.scheduled_date_et && String(v.scheduled_date_et) >= acceptDateEt);
}

function visitMatchesAcceptedEstimate(est, linkedSvcId, visits) {
  const acceptMs = validTimeMs(est.accepted_at) ?? validTimeMs(est.created_at);
  const ctx = {
    estId: String(est.id),
    linkedSvcId,
    custId: est.customer_id ? String(est.customer_id) : null,
    quotedMs: validTimeMs(est.created_at),
    acceptMs,
    acceptDateEt: acceptMs !== null ? etDateString(new Date(acceptMs)) : null,
  };
  return (visits || []).some((v) => singleVisitMatches(v, ctx));
}

async function loadCandidateVisits(conn, estimates, linkedSvcIds) {
  const estIds = estimates.map((e) => e.id).filter(Boolean);
  const custIds = [...new Set(estimates.map((e) => e.customer_id).filter(Boolean))];
  const linkedList = [...linkedSvcIds];
  if (!estIds.length && !custIds.length && !linkedList.length) return [];

  const q = excludeAssessmentBookings(
    conn('scheduled_services as ss')
      .leftJoin('services as sv', 'sv.id', 'ss.service_id')
      .leftJoin('scheduled_services as origin', 'origin.id', 'ss.recurring_parent_id')
      .where((s) => s.whereNull('ss.status').orWhereNotIn('ss.status', TERMINAL_UNBOOKED_STATUSES))
      .where((b) => b.whereNot('ss.status', 'pending').orWhereNotNull('ss.window_start'))
      // A time held online whose booking was never finished is not a visit.
      .where((h) => h.whereNotNull('ss.customer_id').orWhereNull('ss.reservation_expires_at')),
    'ss',
    'sv',
  ).where(function () {
    if (estIds.length) this.whereIn('ss.source_estimate_id', estIds);
    if (linkedList.length) this.orWhereIn('ss.id', linkedList);
    if (custIds.length) this.orWhereIn('ss.customer_id', custIds);
  }).select(
    'ss.id',
    'ss.customer_id',
    'ss.source_estimate_id',
    'ss.is_callback',
    'ss.parent_service_id',
    'ss.followup_source_service_id',
    'ss.service_type',
    'sv.service_key',
    'sv.name as service_name',
    conn.raw('COALESCE(origin.created_at, ss.created_at) as created_at'),
    conn.raw("to_char(ss.scheduled_date, 'YYYY-MM-DD') as scheduled_date_et"),
  );

  // A follow-up of another visit or a free re-service sells nothing, so only a quote it names can count it: it goes by
  // no customer. (The visit a follow-up belongs to counts by itself.)
  const soldNothing = (v) => v.parent_service_id || v.followup_source_service_id || v.is_callback || isReService({ serviceKey: v.service_key, serviceName: v.service_name, serviceType: v.service_type });
  return ((await q) || []).map((v) => (soldNothing(v) ? { ...v, customer_id: null } : v));
}

/**
 * Returns Set of accepted non-archived estimate IDs that currently have zero
 * live or completed non-assessment visits on the schedule. A customer who left after accepting waits for no visit:
 * cancelling the plan takes its visits off the calendar, which used to put the quote back on the list (owner 2026-12-28).
 */
async function findAcceptedUnscheduledIds(conn, estimates = []) {
  const { isRodentGuaranteeOnlyEstimate } = require('../routes/estimate-public');
  const acceptedRows = (estimates || []).filter((e) => {
    if (!e || !e.id || String(e.status || '').toLowerCase() !== 'accepted' || e.archived_at) return false;
    return !isRodentGuaranteeOnlyEstimate(e, parseEstimateDataSafe(e.estimate_data));
  });
  if (!acceptedRows.length) return new Set();

  const linkedByEst = new Map();
  const linkedSvcIds = new Set();
  for (const e of acceptedRows) {
    const data = parseEstimateDataSafe(e.estimate_data);
    if (data?.scheduled_service_id) {
      const id = String(data.scheduled_service_id);
      linkedByEst.set(String(e.id), id);
      linkedSvcIds.add(id);
    }
  }

  const visits = await loadCandidateVisits(conn, acceptedRows, linkedSvcIds);
  const accepted = await loadCustomerLeft(conn, acceptedRows.map((e) => ({ id: String(e.id), customer_id: e.customer_id, created_at: e.accepted_at || e.created_at })));
  const left = new Set(accepted.filter((e) => e.customer_left_at).map((e) => e.id));
  const unscheduled = new Set();
  for (const e of acceptedRows) {
    const linkedSvcId = linkedByEst.get(String(e.id)) || null;
    if (!left.has(String(e.id)) && !visitMatchesAcceptedEstimate(e, linkedSvcId, visits)) {
      unscheduled.add(String(e.id));
    }
  }
  return unscheduled;
}

/**
 * The open (sent or viewed) estimates whose customer has booked since the quote went out, as a Set of ids: a live or
 * completed non-assessment visit that names the estimate, or that the customer booked after it was sent. Those leave
 * the staff call lists, as the automatic follow-ups already stop (estimate-conversion-guard.js). So does a quote whose
 * customer has left since (quoteCustomerLeftSql, owner 2026-12-28). A failed read throws.
 */
async function findBookedSinceSentIds(conn, estimates = []) {
  const open = estimates.filter((e) => ['sent', 'viewed'].includes(e.status) && e.sent_at);
  if (!open.length) return new Set();
  const visits = await loadCandidateVisits(conn, open, new Set());
  const left = new Set(await conn('estimates').whereIn('id', open.map((e) => e.id)).whereRaw(quoteCustomerLeftSql('estimates')).pluck('id'));
  const bookedSince = (e, v) => String(v.source_estimate_id || '') === String(e.id)
    || (!!e.customer_id && v.customer_id === e.customer_id && new Date(v.created_at) > new Date(e.sent_at));
  return new Set(open.filter((e) => left.has(e.id) || visits.some((v) => bookedSince(e, v))).map((e) => e.id));
}

async function safeFindAcceptedUnscheduledIds(conn, estimates, logger) {
  try {
    return await findAcceptedUnscheduledIds(conn, estimates);
  } catch (err) {
    logger?.warn(`[estimates] accepted-unscheduled read failed (${err?.code || 'no code'})`);
    return new Set();
  }
}

module.exports = {
  parseEstimateDataSafe,
  TERMINAL_UNBOOKED_STATUSES,
  findAcceptedUnscheduledIds,
  findBookedSinceSentIds,
  safeFindAcceptedUnscheduledIds,
  visitMatchesAcceptedEstimate,
};
