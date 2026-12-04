/**
 * Same-driveway sibling helpers for independent multi-service appointments
 * (owner 2026-12-04, Same-Driveway Tech Flow — zero stored visit groups).
 * Strictly requires non-null (customer_id, property_id, technician_id), same day,
 * visit_id IS NULL, and window_start within 120m. Sync delegates to canonical
 * track-transitions writers with SMS suppressed so stale-attempt repair, holds,
 * CAS fences, and job_status_history stay single-source-of-truth.
 */
const defaultDb = require('../models/db');
const logger = require('./logger');
const { awaitingOfficeReview } = require('./tech-unreviewed-booking-alert');
const visitHold = require('./visit-hold');
const { dateOnlyString, validDateOnly } = require('../utils/date-only');

const MAX_DRIVEWAY_WINDOW_GAP_MIN = 120;
const MAX_SHARED_ARRIVAL_DIFF_MS = 15 * 60 * 1000;
const EN_ROUTE_OPEN_STATUSES = ['pending', 'confirmed'];
const ON_SITE_OPEN_STATUSES = ['pending', 'confirmed', 'en_route'];
const NON_STOP_STATUSES = ['cancelled', 'canceled', 'rescheduled', 'skipped', 'no_show'];

function dateOnlyStr(value) {
  if (!value) return null;
  if (typeof value === 'string') return dateOnlyString(value.trim());
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    return `${value.getFullYear()}-${String(value.getMonth() + 1).padStart(2, '0')}-${String(value.getDate()).padStart(2, '0')}`;
  }
  return null;
}

function parseWindowMinutes(value) {
  if (!value) return null;
  const m = String(value).trim().match(/^(\d{1,2}):(\d{2})/);
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  return Number.isInteger(h) && Number.isInteger(min) && h >= 0 && h <= 23 && min >= 0 && min <= 59
    ? h * 60 + min
    : null;
}

function sameNonEmptyId(a, b) {
  return Boolean(a && b) && String(a) === String(b);
}

function shareRequiredIdentity(a, b) {
  return sameNonEmptyId(a.customer_id, b.customer_id)
    && sameNonEmptyId(a.property_id, b.property_id)
    && sameNonEmptyId(a.technician_id, b.technician_id);
}

function isSameDrivewayPair(a, b, { maxGapMinutes = MAX_DRIVEWAY_WINDOW_GAP_MIN } = {}) {
  if (!a || !b || String(a.id || '') === String(b.id || '')) return false;
  if (a.visit_id || b.visit_id || !shareRequiredIdentity(a, b)) return false;
  const dayA = dateOnlyStr(a.scheduled_date);
  if (!dayA || dayA !== dateOnlyStr(b.scheduled_date)) return false;
  const minA = parseWindowMinutes(a.window_start);
  const minB = parseWindowMinutes(b.window_start);
  return minA != null && minB != null && Math.abs(minA - minB) <= maxGapMinutes;
}

function routeOrderOf(row) {
  if (row?.route_order == null || row.route_order === '') return 999;
  const n = Number(row.route_order);
  return Number.isFinite(n) ? n : 999;
}

function compareStopFeedOrder(a, b) {
  const ro = routeOrderOf(a) - routeOrderOf(b);
  if (ro !== 0) return ro;
  const win = (parseWindowMinutes(a.window_start) ?? 9999) - (parseWindowMinutes(b.window_start) ?? 9999);
  if (win !== 0) return win;
  return String(a.id || '').localeCompare(String(b.id || ''));
}

function partitionSameDrivewayStops(rows) {
  const sorted = [...(Array.isArray(rows) ? rows : [])].filter((r) => r && r.id).sort(compareStopFeedOrder);
  const buckets = [];
  for (const row of sorted) {
    const bucket = buckets.find((b) => b.every((m) => isSameDrivewayPair(m, row)));
    if (bucket) bucket.push(row);
    else buckets.push([row]);
  }
  return buckets;
}

function drivewayLookupKey(row) {
  const day = dateOnlyStr(row?.scheduled_date);
  if (!day || !row?.customer_id || !row?.property_id || !row?.technician_id) return null;
  if (row.visit_id || parseWindowMinutes(row.window_start) == null) return null;
  return { customer_id: row.customer_id, property_id: row.property_id, technician_id: row.technician_id, scheduled_date: day };
}

function bucketSiblingsOf(primaryRow, rows, statuses) {
  const primaryId = String(primaryRow.id);
  const byId = new Map([[primaryId, primaryRow]]);
  for (const row of Array.isArray(rows) ? rows : []) {
    if (row?.id && String(row.id) !== primaryId) byId.set(String(row.id), row);
  }
  const bucket = partitionSameDrivewayStops([...byId.values()])
    .find((b) => b.some((m) => String(m.id) === primaryId)) || [];
  const wanted = new Set(statuses);
  return bucket.filter((row) => String(row.id) !== primaryId && wanted.has(row.status));
}

async function loadSameDrivewayCandidates(conn, primaryRow, statuses, { excludeHeld = false } = {}) {
  const key = drivewayLookupKey(primaryRow);
  if (!key) return [];
  const q = conn('scheduled_services').where(key).whereNull('visit_id');
  if (typeof q.whereNotIn === 'function') q.whereNotIn('status', NON_STOP_STATUSES);
  if (excludeHeld) visitHold.excludeHeld(q, 'scheduled_services');
  return bucketSiblingsOf(primaryRow, await q.select('*'), statuses);
}

function expectScheduledDateOf(row) {
  const raw = row?.scheduled_date instanceof Date ? row.scheduled_date.toISOString() : String(row?.scheduled_date || '');
  const day = raw.slice(0, 10);
  return validDateOnly(day) ? day : '';
}

function buildSiblingTransitionOpts(primaryRow, sib, kind, { actorType = 'tech', actorId = null } = {}) {
  const baseOpts = {
    actorType,
    actorId: actorId || null,
    _visitSibling: true,
    expectTechnicianId: primaryRow.technician_id,
    expect: { visitId: '', scheduledDate: expectScheduledDateOf(sib), status: sib.status },
  };
  if (kind === 'en_route') {
    return { ...baseOpts, syncOperationalStatus: true, suppressCustomerSms: true };
  }
  return { ...baseOpts, actingTechId: actorId || null, suppressArrivalSms: true };
}

const OPEN_STATUSES_BY_KIND = { en_route: EN_ROUTE_OPEN_STATUSES, on_site: ON_SITE_OPEN_STATUSES };

async function syncSameDrivewaySiblings(primaryRow, kind, {
  actorType = 'tech', actorId = null, db = defaultDb, transition = null,
} = {}) {
  const statuses = OPEN_STATUSES_BY_KIND[kind];
  if (!primaryRow || primaryRow.visit_id || !statuses) return { siblingIds: [] };
  let candidates;
  try {
    candidates = await loadSameDrivewayCandidates(db, primaryRow, statuses, { excludeHeld: true });
  } catch (err) {
    logger.warn(`[same-driveway] candidate lookup failed for ${primaryRow.id}: ${err.message}`);
    return { siblingIds: [] };
  }
  const eligible = candidates.filter((sib) => !awaitingOfficeReview(sib) && !visitHold.rowIsHeld(sib));
  if (!eligible.length) return { siblingIds: [] };

  const transitions = transition || require('./track-transitions');
  const advance = kind === 'en_route' ? transitions.markEnRoute : transitions.markOnProperty;
  const synced = [];
  for (const sib of eligible) {
    try {
      const res = await advance(sib.id, buildSiblingTransitionOpts(primaryRow, sib, kind, { actorType, actorId }));
      if (res?.ok) synced.push(sib.id);
    } catch (err) {
      logger.warn(`[same-driveway] ${kind} sync skipped for sibling ${sib.id}: ${err.message}`);
    }
  }
  return { siblingIds: synced };
}

function finiteMs(value) {
  if (!value) return null;
  const dt = value instanceof Date ? value : new Date(value);
  return Number.isNaN(dt.getTime()) ? null : dt.getTime();
}

const arrivalMsOf = (row) => finiteMs(row?.actual_start_time) ?? finiteMs(row?.check_in_time) ?? finiteMs(row?.arrived_at);
const completionMsOf = (row) => finiteMs(row?.actual_end_time) ?? finiteMs(row?.check_out_time) ?? finiteMs(row?.completed_at);

/**
 * Partition completed driveway-bucket rows into deterministic, monotonic
 * shared-arrival clusters. Rows are processed in completion order and matched
 * to the first cluster whose anchor (earliest-completed member) arrived within
 * MAX_SHARED_ARRIVAL_DIFF_MS, so later completions never bridge or invalidate
 * earlier persisted drive/labor allocations.
 */
function partitionSharedArrivalGroups(rows) {
  const timed = rows
    .filter((row) => arrivalMsOf(row) != null && completionMsOf(row) != null)
    .sort((a, b) => completionMsOf(a) - completionMsOf(b) || String(a.id).localeCompare(String(b.id)));
  const clusters = [];
  for (const row of timed) {
    const match = clusters.find((cluster) => Math.abs(arrivalMsOf(row) - arrivalMsOf(cluster[0])) <= MAX_SHARED_ARRIVAL_DIFF_MS);
    if (match) match.push(row);
    else clusters.push([row]);
  }
  return clusters;
}

function subtractIntervals(start, end, covered) {
  if (!(end > start)) return [];
  let segments = [[start, end]];
  for (const [cStart, cEnd] of covered) {
    const next = [];
    for (const [s, e] of segments) {
      if (cEnd <= s || cStart >= e) {
        next.push([s, e]);
      } else {
        if (cStart > s) next.push([s, cStart]);
        if (cEnd < e) next.push([cEnd, e]);
      }
    }
    segments = next;
  }
  return segments;
}

async function resolveSameDrivewayCostShare(conn, svc) {
  if (!conn || !svc || svc.status !== 'completed' || svc.visit_id) return null;
  const myArrivalMs = arrivalMsOf(svc);
  const myEndMs = completionMsOf(svc);
  if (myArrivalMs == null || myEndMs == null) return null;

  let siblings;
  try {
    siblings = await loadSameDrivewayCandidates(conn, svc, ['completed']);
  } catch {
    return null;
  }
  if (!siblings.length) return null;

  const cluster = partitionSharedArrivalGroups([svc, ...siblings])
    .find((g) => g.some((row) => String(row.id) === String(svc.id)));
  if (!cluster || cluster.length <= 1) return null;

  const group = [...cluster].sort((a, b) => completionMsOf(a) - completionMsOf(b) || String(a.id).localeCompare(String(b.id)));
  const index = group.findIndex((row) => String(row.id) === String(svc.id));
  if (index <= 0) return { ownsDriveCost: true, effectiveStartTime: svc.actual_start_time };

  const covered = group.slice(0, index)
    .map((row) => [arrivalMsOf(row), completionMsOf(row)])
    .filter(([s, e]) => e > s);
  const uncovered = subtractIntervals(myArrivalMs, myEndMs, covered);
  const uncoveredMs = uncovered.reduce((sum, [s, e]) => sum + (e - s), 0);
  const effectiveStartMs = uncovered.length ? uncovered[0][0] : myEndMs;
  const deltaMin = Math.max(0, Math.round(uncoveredMs / 60000));
  return { ownsDriveCost: false, effectiveStartTime: new Date(effectiveStartMs), allocatedLaborMinutes: deltaMin };
}

async function applySameDrivewayCostShare(conn, svc, {
  driveAllocation = null, allocatedLaborMinutes, untrustedLifecycleSpan = false, overrideLaborMinutes = null,
} = {}) {
  const marked = driveAllocation?.version === 1;
  const defaults = { marked, effectiveStartTime: svc.actual_start_time, effectiveAllocatedLabor: allocatedLaborMinutes, ownsDriveCost: marked ? svc.id === driveAllocation.ownerServiceId : true };
  if (marked) return defaults;
  const share = await resolveSameDrivewayCostShare(conn, svc);
  if (!share) return defaults;
  const preserveLabor = allocatedLaborMinutes !== undefined || untrustedLifecycleSpan || overrideLaborMinutes != null;
  return {
    marked: false,
    effectiveStartTime: preserveLabor ? svc.actual_start_time : share.effectiveStartTime,
    effectiveAllocatedLabor: preserveLabor ? allocatedLaborMinutes : (share.allocatedLaborMinutes !== undefined ? share.allocatedLaborMinutes : allocatedLaborMinutes),
    ownsDriveCost: share.ownsDriveCost,
  };
}

module.exports = {
  MAX_DRIVEWAY_WINDOW_GAP_MIN, MAX_SHARED_ARRIVAL_DIFF_MS, dateOnlyStr, parseWindowMinutes,
  isSameDrivewayPair, partitionSameDrivewayStops, partitionSharedArrivalGroups,
  syncSameDrivewaySiblings, resolveSameDrivewayCostShare, applySameDrivewayCostShare,
};
