'use strict';

// Standing record-based check for accepted estimates that still have no booked
// or completed non-assessment visit (owner ruling 2026-12-07 "ok do your picks").
// Shared between GET /api/admin/estimates (Needs visit list) and
// admin-alert-relevance.js (auto-closing doneWhen='visit_booked' alerts).

const { excludeAssessmentBookings } = require('./assessment-booking');
const { etDateString } = require('../utils/datetime-et');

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

function singleVisitMatches(v, { estId, linkedSvcId, custId, acceptMs, acceptDateEt }) {
  if (v.source_estimate_id && String(v.source_estimate_id) === estId) return true;
  if (linkedSvcId && String(v.id) === linkedSvcId) return true;
  if (!custId || String(v.customer_id || '') !== custId) return false;
  const visitCreatedMs = validTimeMs(v.created_at);
  if (acceptMs !== null && visitCreatedMs !== null && visitCreatedMs >= acceptMs - ACCEPT_WINDOW_SLACK_MS) {
    return true;
  }
  return Boolean(acceptDateEt && v.scheduled_date_et && String(v.scheduled_date_et) >= acceptDateEt);
}

function visitMatchesAcceptedEstimate(est, linkedSvcId, visits) {
  const acceptMs = validTimeMs(est.accepted_at) ?? validTimeMs(est.created_at);
  const ctx = {
    estId: String(est.id),
    linkedSvcId,
    custId: est.customer_id ? String(est.customer_id) : null,
    acceptMs,
    acceptDateEt: acceptMs !== null ? etDateString(new Date(acceptMs)) : null,
  };
  return (visits || []).some((v) => singleVisitMatches(v, ctx));
}

async function loadCandidateVisits(conn, acceptedRows, linkedSvcIds) {
  const estIds = acceptedRows.map((e) => e.id).filter(Boolean);
  const custIds = [...new Set(acceptedRows.map((e) => e.customer_id).filter(Boolean))];
  const linkedList = [...linkedSvcIds];
  if (!estIds.length && !custIds.length && !linkedList.length) return [];

  const q = excludeAssessmentBookings(
    conn('scheduled_services as ss')
      .leftJoin('services as sv', 'sv.id', 'ss.service_id')
      .whereNull('ss.reservation_expires_at')
      .where((s) => s.whereNull('ss.status').orWhereNotIn('ss.status', TERMINAL_UNBOOKED_STATUSES))
      .where((b) => b.whereNot('ss.status', 'pending').orWhereNotNull('ss.window_start')),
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
    'ss.created_at',
    conn.raw("to_char(ss.scheduled_date, 'YYYY-MM-DD') as scheduled_date_et"),
  );

  return (await q) || [];
}

/**
 * Returns Set of accepted non-archived estimate IDs that currently have zero
 * live or completed non-assessment visits on the schedule.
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
  const unscheduled = new Set();
  for (const e of acceptedRows) {
    const linkedSvcId = linkedByEst.get(String(e.id)) || null;
    if (!visitMatchesAcceptedEstimate(e, linkedSvcId, visits)) {
      unscheduled.add(String(e.id));
    }
  }
  return unscheduled;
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
  TERMINAL_UNBOOKED_STATUSES,
  findAcceptedUnscheduledIds,
  safeFindAcceptedUnscheduledIds,
  visitMatchesAcceptedEstimate,
};
