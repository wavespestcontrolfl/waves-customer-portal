'use strict';

// Schedule & accepted-estimate auto-closers for admin-alert-relevance.js
// (owner ruling 2026-12-07 "ok do your picks"):
//   1. Accepted-unbooked estimate bells (category='estimate', doneWhen='visit_booked')
//      close automatically once a non-assessment visit is booked, or the estimate ends.
//   2. Phone-booked schedule overlap bells (category='schedule', conflicting_visit_ids)
//      close automatically once the primary or all listed conflicting visits move, close,
//      or pass their service date.

const logger = require('./logger');
const { findAcceptedUnscheduledIds } = require('./accepted-unscheduled-estimates');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CLOSED_OVERLAP_STATUSES = new Set(['cancelled', 'rescheduled', 'skipped', 'no_show', 'completed']);

function uuidOrNull(v) {
  return typeof v === 'string' && UUID_RE.test(v.trim()) ? v.trim().toLowerCase() : null;
}

function parseMeta(metadata) {
  if (metadata && typeof metadata === 'object') return metadata;
  if (typeof metadata !== 'string') return {};
  try { const m = JSON.parse(metadata); return m && typeof m === 'object' ? m : {}; } catch { return {}; }
}

function isAcceptedVisitBookedBell(meta) {
  return meta?.doneWhen === 'visit_booked'
    && meta?.source !== 'estimate_first_visit_request'
    && !String(meta?.dedupeKey || '').startsWith('estimate-first-visit-request:');
}

// The accept that left the office nothing to do (estimate-public.js, doneWhen 'already_done').
function isAcceptedNoticeBell(meta) {
  return meta?.triggerKey === 'estimate_accepted' && meta?.doneWhen === 'already_done';
}

// The reschedule page's two alerts (reschedule-follow-up.js), about one visit.
const RESCHEDULE_PAGE_ALERTS = new Set(['reschedule-request', 'reschedule-left']);
function isReschedulePageBell(meta) {
  return RESCHEDULE_PAGE_ALERTS.has(meta?.ownerAlert) && meta.subject?.type === 'visit';
}

function isCallBookingOverlapBell(meta) {
  return Array.isArray(meta?.conflicting_visit_ids) && meta.conflicting_visit_ids.length > 0;
}

function toMinutes(raw) {
  if (typeof raw !== 'string') return null;
  const m = /^(\d{1,2}):(\d{2})/.exec(raw.trim());
  if (!m) return null;
  const hh = Number(m[1]);
  const mm = Number(m[2]);
  if (!Number.isFinite(hh) || !Number.isFinite(mm) || hh > 23 || mm > 59) return null;
  return hh * 60 + mm;
}

function windowBounds(visit) {
  const start = toMinutes(visit?.window_start);
  if (start === null) return null;
  const rawEnd = toMinutes(visit?.window_end);
  const dur = Number(visit?.estimated_duration_minutes);
  const fallbackEnd = start + (Number.isFinite(dur) && dur > 0 ? dur : 60);
  const end = rawEnd !== null && rawEnd > start ? rawEnd : fallbackEnd;
  return { start, end };
}

function windowsOverlap(a, b) {
  const wa = windowBounds(a);
  const wb = windowBounds(b);
  if (!wa || !wb) return false;
  return wa.start < wb.end && wb.start < wa.end;
}

function collectAcceptedEstimateIds(rows, refsFromRow) {
  const ids = new Set();
  for (const row of rows) {
    if (row.category !== 'estimate') continue;
    const meta = parseMeta(row.metadata);
    if (!isAcceptedVisitBookedBell(meta) && !isAcceptedNoticeBell(meta)) continue;
    const estId = refsFromRow(row).estimateId;
    if (estId) ids.add(estId);
  }
  return [...ids];
}

function collectOverlapVisitIds(rows, refsFromRow) {
  const ids = new Set();
  for (const row of rows) {
    if (row.category !== 'schedule') continue;
    const meta = parseMeta(row.metadata);
    if (!isCallBookingOverlapBell(meta)) continue;
    const primary = refsFromRow(row).visitId;
    if (primary) ids.add(primary);
    const followUp = uuidOrNull(meta.followUpScheduledServiceId);
    if (followUp) ids.add(followUp);
    for (const rawId of meta.conflicting_visit_ids) {
      const id = uuidOrNull(rawId);
      if (id) ids.add(id);
    }
  }
  return [...ids];
}

async function loadAcceptedVisitBookedData(rows, data, conn, refsFromRow) {
  const estIds = collectAcceptedEstimateIds(rows, refsFromRow);
  if (!estIds.length) return;
  try {
    const estRows = await conn('estimates')
      .whereIn('id', estIds)
      .select('id', 'status', 'archived_at', 'accepted_at', 'created_at', 'customer_id', 'estimate_data');
    const unscheduledIds = await findAcceptedUnscheduledIds(conn, estRows);
    data.acceptedVisitBooked = {
      loaded: true,
      byId: new Map(estRows.map((r) => [String(r.id).toLowerCase(), r])),
      unscheduledIds: new Set([...unscheduledIds].map((id) => String(id).toLowerCase())),
    };
  } catch (err) {
    logger.warn(`[alert-relevance] accepted-visit-booked load failed (${err?.code || err?.name || 'error'})`);
  }
}

async function loadOverlapVisitData(rows, data, conn, refsFromRow) {
  const visitIds = collectOverlapVisitIds(rows, refsFromRow);
  if (!visitIds.length) return;
  try {
    const visitRows = await conn('scheduled_services as ss')
      .whereIn('ss.id', visitIds)
      .select(
        'ss.id',
        'ss.status',
        'ss.technician_id',
        'ss.window_start',
        'ss.window_end',
        'ss.estimated_duration_minutes',
        conn.raw("to_char(ss.scheduled_date, 'YYYY-MM-DD') as service_date"),
      );
    data.overlapVisits = new Map(visitRows.map((r) => [String(r.id).toLowerCase(), r]));
    data.overlapLoaded = true;
  } catch (err) {
    logger.warn(`[alert-relevance] overlap-visits load failed (${err?.code || err?.name || 'error'})`);
  }
}

async function loadReschedulePageMoves(rows, data, conn, refsFromRow) {
  const visitIds = [...new Set(rows.filter((row) => isReschedulePageBell(parseMeta(row.metadata)))
    .map((row) => refsFromRow(row).visitId).filter(Boolean))];
  if (!visitIds.length) return;
  try {
    data.visitMovedAt = await require('./reschedule-follow-up').lastMovedByPerson(conn, visitIds);
  } catch (err) {
    logger.warn(`[alert-relevance] reschedule-page moves load failed (${err?.code || err?.name || 'error'})`);
  }
}

async function loadScheduleRelevanceData(rows, data, conn, refsFromRow) {
  await loadReschedulePageMoves(rows, data, conn, refsFromRow);
  await loadAcceptedVisitBookedData(rows, data, conn, refsFromRow);
  await loadOverlapVisitData(rows, data, conn, refsFromRow);
}

function acceptedVisitBookedSettled(s) {
  const state = s.acceptedVisitBooked;
  const estId = s.refs?.estimateId ? String(s.refs.estimateId).toLowerCase() : null;
  if (!state?.loaded || !estId) return null;
  const est = state.byId.get(estId);
  if (!est) return 'Estimate is gone';
  if (est.archived_at) return 'Estimate was archived';
  const status = String(est.status || '').toLowerCase();
  if (status === 'declined') return 'Estimate was declined';
  if (status === 'expired') return 'Estimate expired';
  if (status === 'accepted' && !state.unscheduledIds.has(estId)) return 'A visit was booked';
  return null;
}

// Every accept rings (owner 2026-12-24), and one overnight rings at 8 AM, so it stays a full day before it may close.
const NOTICE_STAYS_MS = 24 * 60 * 60 * 1000;
function acceptedNoticeSettled(s) {
  // Its own words: "scheduled" there also covers an accept that needs no visit.
  return acceptedVisitBookedSettled(s) && s.bellAt && Date.now() - s.bellAt.getTime() >= NOTICE_STAYS_MS ? 'Nothing is left to schedule' : null;
}

// The visit the customer wanted to move was cancelled, ran, or was moved by them or the office since (owner 2026-12-30).
// Only the two states the page takes no message in (reschedule-eligibility.js): a customer may write about a skipped visit.
const PAGE_CLOSED_STATUSES = new Set(['cancelled', 'canceled', 'completed']);
function reschedulePageSettled(s) {
  if (!s.refs?.visitId) return null;
  if (!s.visit) return 'Visit is gone';
  const status = String(s.visit.status || '').toLowerCase();
  if (PAGE_CLOSED_STATUSES.has(status)) return `Visit is ${status}`;
  const movedAt = s.visitMovedAt?.get(String(s.refs.visitId));
  return movedAt && s.bellAt && new Date(movedAt) > s.bellAt ? 'Visit was moved' : null;
}

function stillOverlapsAny(primary, conflictingIds, overlapVisits) {
  const { techScopedConfirmActive } = require('./scheduling/occupancy');
  const techScoped = techScopedConfirmActive();
  for (const rawId of conflictingIds) {
    const id = uuidOrNull(rawId);
    if (!id) continue;
    const other = overlapVisits.get(id);
    if (!other || CLOSED_OVERLAP_STATUSES.has(String(other.status || '').toLowerCase())) continue;
    if (other.service_date !== primary.service_date) continue;
    if (techScoped && primary.technician_id && other.technician_id && String(primary.technician_id) !== String(other.technician_id)) {
      continue;
    }
    if (windowsOverlap(primary, other)) return true;
  }
  return false;
}

function visitStillConflicts(visit, conflictIds, overlapVisits, todayET) {
  if (!visit || CLOSED_OVERLAP_STATUSES.has(String(visit.status || '').toLowerCase())) return false;
  if (visit.service_date && todayET && visit.service_date < todayET) return false;
  if (!visit.window_start) return false;
  return stillOverlapsAny(visit, conflictIds, overlapVisits);
}

function callBookingOverlapSettled(s) {
  const followUpId = uuidOrNull(s.meta?.followUpScheduledServiceId);
  if (!s.overlapLoaded || (!s.refs?.visitId && !followUpId)) return null;
  const conflictIds = Array.isArray(s.meta?.conflicting_visit_ids) ? s.meta.conflicting_visit_ids : [];
  const candidates = [s.refs?.visitId, followUpId]
    .filter(Boolean)
    .map((id) => s.overlapVisits.get(String(id).toLowerCase()));
  if (candidates.some((v) => visitStillConflicts(v, conflictIds, s.overlapVisits, s.todayET))) {
    return null;
  }
  return 'The overlapping visit moved or ended';
}

module.exports = {
  isAcceptedVisitBookedBell,
  isAcceptedNoticeBell,
  isReschedulePageBell,
  isCallBookingOverlapBell,
  loadScheduleRelevanceData,
  acceptedVisitBookedSettled,
  acceptedNoticeSettled,
  reschedulePageSettled,
  callBookingOverlapSettled,
  windowsOverlap,
};
