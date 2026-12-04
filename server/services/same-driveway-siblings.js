/**
 * Same-driveway sibling helpers for independent multi-service appointments
 * (owner 2026-12-04, Same-Driveway Tech Flow — zero stored visit groups).
 * Strictly requires non-null (customer_id, property_id, technician_id), same ET day,
 * visit_id IS NULL, and window_start within 120m. Sync writes timestamps/status/history
 * only and never sends SMS (`one-text-per-day.js` owns the 1 En Route + 1 Arrived text).
 */
const defaultDb = require('../models/db');
const logger = require('./logger');
const { transitionJobStatus } = require('./job-status');
const { buildOnSiteLifecycleUpdates, finiteDate } = require('../utils/service-duration-capture');
const { awaitingOfficeReview } = require('./tech-unreviewed-booking-alert');
const visitHold = require('./visit-hold');
const { isStreetLevelHoldVisit } = require('./street-level-hold');

const MAX_DRIVEWAY_WINDOW_GAP_MIN = 120;
const MAX_SHARED_ARRIVAL_DIFF_MS = 15 * 60 * 1000;
const EN_ROUTE_OPEN_STATUSES = ['pending', 'confirmed', 'rescheduled'];
const ON_SITE_OPEN_STATUSES = ['pending', 'confirmed', 'rescheduled', 'en_route'];
const NON_STOP_STATUSES = ['cancelled', 'canceled', 'rescheduled', 'skipped', 'no_show'];

function dateOnlyStr(value) {
  if (!value) return null;
  if (typeof value === 'string') { const m = /^(\d{4}-\d{2}-\d{2})/.exec(value.trim()); return m ? m[1] : null; }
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
  const n = Number(row?.route_order);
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

function buildSiblingPatch(sibling, kind, stamp) {
  if (kind === 'en_route') {
    const patch = { updated_at: stamp };
    if (!sibling.en_route_at) patch.en_route_at = stamp;
    if (!['en_route', 'on_property', 'complete'].includes(String(sibling.track_state || ''))) patch.track_state = 'en_route';
    return patch;
  }
  const patch = { ...buildOnSiteLifecycleUpdates(sibling, stamp), updated_at: stamp };
  if (String(sibling.track_state || '') !== 'complete') patch.track_state = 'on_property';
  return patch;
}

async function syncSameDrivewaySiblings(primaryRow, kind, { actorId = null, timestamp = null, db = defaultDb } = {}) {
  if (!primaryRow || primaryRow.visit_id || (kind !== 'en_route' && kind !== 'on_site')) return { siblingIds: [] };
  const statuses = kind === 'en_route' ? EN_ROUTE_OPEN_STATUSES : ON_SITE_OPEN_STATUSES;
  const toStatus = kind === 'en_route' ? 'en_route' : 'on_site';
  const stamp = finiteDate(timestamp) || new Date();

  let candidates;
  try {
    candidates = await loadSameDrivewayCandidates(db, primaryRow, statuses, { excludeHeld: true });
  } catch (err) {
    logger.warn(`[same-driveway] candidate lookup failed for ${primaryRow.id}: ${err.message}`);
    return { siblingIds: [] };
  }
  if (!candidates.length) return { siblingIds: [] };

  const synced = [];
  for (const sib of candidates) {
    if (awaitingOfficeReview(sib) || visitHold.rowIsHeld(sib)) continue;
    try {
      await db.transaction(async (trx) => {
        const fresh = await trx('scheduled_services')
          .where({ id: sib.id })
          .whereNull('visit_id')
          .whereIn('status', statuses)
          .forUpdate()
          .first();
        if (!fresh || !isSameDrivewayPair(primaryRow, fresh) || awaitingOfficeReview(fresh)) return;
        if (await visitHold.isVisitHeld(fresh.id, trx) || await isStreetLevelHoldVisit(fresh.id, trx)) return;
        await trx('scheduled_services').where({ id: fresh.id }).update(buildSiblingPatch(fresh, kind, stamp));
        await transitionJobStatus({ jobId: fresh.id, fromStatus: fresh.status, toStatus, transitionedBy: actorId || null, trx });
        synced.push(fresh.id);
      });
    } catch (err) {
      logger.warn(`[same-driveway] ${kind} sync skipped for sibling ${sib.id}: ${err.message}`);
    }
  }
  return { siblingIds: synced };
}

function arrivalMsOf(row) {
  const dt = finiteDate(row?.actual_start_time) || finiteDate(row?.check_in_time) || finiteDate(row?.arrived_at);
  return dt ? dt.getTime() : null;
}

function completionMsOf(row) {
  const dt = finiteDate(row?.actual_end_time) || finiteDate(row?.check_out_time) || finiteDate(row?.completed_at);
  return dt ? dt.getTime() : null;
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
  const sharedArrival = siblings.filter((row) => {
    const aMs = arrivalMsOf(row);
    const eMs = completionMsOf(row);
    return aMs != null && eMs != null && Math.abs(aMs - myArrivalMs) <= MAX_SHARED_ARRIVAL_DIFF_MS;
  });
  if (!sharedArrival.length) return null;

  const group = [svc, ...sharedArrival].sort((a, b) => (
    completionMsOf(a) - completionMsOf(b) || String(a.id).localeCompare(String(b.id))
  ));
  const index = group.findIndex((row) => String(row.id) === String(svc.id));
  if (index <= 0) return { ownsDriveCost: true, effectiveStartTime: svc.actual_start_time };

  const prevEndMs = completionMsOf(group[index - 1]);
  const effectiveStartMs = Math.max(myArrivalMs, prevEndMs);
  const deltaMin = Math.max(0, Math.round((myEndMs - effectiveStartMs) / 60000));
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
  isSameDrivewayPair, partitionSameDrivewayStops, syncSameDrivewaySiblings, resolveSameDrivewayCostShare, applySameDrivewayCostShare,
};
