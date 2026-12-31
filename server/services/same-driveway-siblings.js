/**
 * Same-driveway sibling helpers for independent multi-service appointments
 * (owner 2026-12-04, Same-Driveway Tech Flow — zero stored visit groups).
 * Strictly requires non-null (customer_id, property_id, technician_id), same day,
 * visit_id IS NULL, and window_start within 120m. Sync delegates to canonical
 * track-transitions writers with SMS suppressed so stale-attempt repair, holds,
 * CAS fences, and job_status_history stay single-source-of-truth.
 *
 * Which jobs go together is linked-visit.js's answer (built on isSameDrivewayPair below): one arrival marks the whole visit at
 * that one property, from every signal: GPS, a time clock start, an office or technician tap (owner 2026-12-30, "one arrival
 * should mark both"), and never a job the office unlinked.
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
  if (!day || row.visit_id || !row.customer_id || !row.property_id || !row.technician_id) return null;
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

// Every ungrouped job of this customer at this property with this technician that day, whatever its hour.
async function loadSameHomeRows(conn, primaryRow, { excludeHeld = false } = {}) {
  const key = drivewayLookupKey(primaryRow);
  if (!key) return [];
  const q = conn('scheduled_services').where(key).whereNull('visit_id');
  if (typeof q.whereNotIn === 'function') q.whereNotIn('status', NON_STOP_STATUSES);
  if (excludeHeld) visitHold.excludeHeld(q, 'scheduled_services');
  return (await q.select('*')).filter((row) => !row.visit_id && shareRequiredIdentity(primaryRow, row));
}

// The linked jobs an En route may mark quietly. Its own En route stays for a job with an on-site contact of its own and, with
// `needsProof`, for one no delivered text covers (the once-a-day rule's own answer): that tap still has somebody to text.
async function quietEnRoute(conn, primaryRow, rows, needsProof) {
  const apart = await require('./call-visit-recipient').visitsWithOwnOnSite(primaryRow.id, rows.map((row) => row.id), conn);
  const together = rows.filter((row) => !apart.includes(row.id));
  if (!needsProof) return together;
  const told = await Promise.all(together.map((row) => require('./one-text-per-day').alreadyCovered(row, 'en_route')));
  return together.filter((_, i) => told[i]);
}

// `rows` without those the office took apart by hand in the Same-day jobs box; none when `primaryRow` itself was.
async function notUnlinked(conn, primaryRow, rows) {
  if (!rows.length) return rows;
  const apart = await conn('linked_day_choices').whereIn('scheduled_service_id', [primaryRow.id, ...rows.map((row) => row.id)])
    .where({ unlinked: true }).pluck('scheduled_service_id');
  return apart.includes(primaryRow.id) ? [] : rows.filter((row) => !apart.includes(row.id));
}

// The rows of `open` that are one visit with `primaryRow` (linked-visit.js). With linking switched off, its driveway bucket.
async function sameVisit(conn, primaryRow, open, near) {
  const LinkedDayJobs = require('./linked-day-jobs');
  if (!LinkedDayJobs.linkedJobsLive()) return near();
  const [day] = await LinkedDayJobs.loadDays(conn, [dateOnlyStr(primaryRow.scheduled_date)], primaryRow.customer_id);
  const visit = require('./linked-visit').visitWith(day, primaryRow.id);
  return open.filter((row) => visit?.has(String(row.id)));
}

// The open jobs that go with `primaryRow`: its visit, for a technician's own tap and for any arrival. `linkedOnly` is every
// other signal: its En route marks only the jobs that share its invoice. When the links cannot be read, a tapped arrival
// keeps to the jobs booked close by that nobody unlinked, and everything else marks nobody.
async function openSiblings(conn, primaryRow, statuses, { linkedOnly = false, needsProof = false } = {}) {
  const rows = await loadSameHomeRows(conn, primaryRow, { excludeHeld: true });
  const enRoute = statuses === EN_ROUTE_OPEN_STATUSES;
  const open = rows.filter((row) => String(row.id) !== String(primaryRow.id) && statuses.includes(row.status));
  if (!open.length) return [];
  const bucket = bucketSiblingsOf(primaryRow, rows, statuses);
  const near = () => notUnlinked(conn, primaryRow, bucket);
  try {
    const together = linkedOnly && enRoute ? [] : await sameVisit(conn, primaryRow, open, near);
    if (!enRoute) return together;
    const linkedIds = await require('./linked-day-arrival').linkedIdsToWatch(conn, primaryRow.technician_id, primaryRow.id);
    // Linked, and not only by being close by: its own En route may still have somebody to text.
    const asked = open.filter((row) => linkedIds.includes(row.id) || (together.includes(row) && !bucket.includes(row)));
    const goes = asked.length ? await quietEnRoute(conn, primaryRow, asked, needsProof) : asked;
    return open.filter((row) => (asked.includes(row) ? goes : together).includes(row));
  } catch (err) {
    logger.warn(`[same-driveway] linked jobs unreadable for ${primaryRow.id}: ${err.message}`);
    return enRoute || linkedOnly ? [] : near();
  }
}

// The linked jobs an En route on `row` marks with it, and those it leaves for the office's approval (`moves` false).
async function linkedEnRouteSiblings(conn, row) {
  const siblings = await openSiblings(conn, row, EN_ROUTE_OPEN_STATUSES, { linkedOnly: true });
  return siblings.map((sib) => ({ id: sib.id, service: sib.service_type, moves: !awaitingOfficeReview(sib) }))
    .sort((a, b) => String(a.id).localeCompare(String(b.id)));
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
    expect: { visitId: '', scheduledDate: expectScheduledDateOf(sib), status: sib.status, propertyId: primaryRow.property_id },
  };
  if (kind === 'en_route') {
    return { ...baseOpts, syncOperationalStatus: true, suppressCustomerSms: true, keepCurrentJob: true };
  }
  return { ...baseOpts, actingTechId: actorId || null, suppressArrivalSms: true };
}

const OPEN_STATUSES_BY_KIND = { en_route: EN_ROUTE_OPEN_STATUSES, on_site: ON_SITE_OPEN_STATUSES };

// `onlyIds`: the jobs a confirmation card listed; no other one moves.
async function syncSameDrivewaySiblings(primaryRow, kind, {
  actorType = 'tech', actorId = null, db = defaultDb, transition = null, linkedOnly, needsProof, onlyIds,
} = {}) {
  const statuses = OPEN_STATUSES_BY_KIND[kind];
  if (!primaryRow || primaryRow.visit_id || !statuses) return { siblingIds: [] };
  let found;
  try {
    found = await openSiblings(db, primaryRow, statuses, { linkedOnly, needsProof });
  } catch (err) {
    logger.warn(`[same-driveway] candidate lookup failed for ${primaryRow.id}: ${err.message}`);
    return { siblingIds: [] };
  }
  const eligible = found.filter((sib) => !awaitingOfficeReview(sib) && !visitHold.rowIsHeld(sib) && (!onlyIds || onlyIds.includes(sib.id)));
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
    // Judged by the arrivals below, not the booked hours: linked jobs hours apart still share one arrival.
    siblings = (await loadSameHomeRows(conn, svc)).filter((row) => row.status === 'completed' && String(row.id) !== String(svc.id));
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
  isSameDrivewayPair, shareRequiredIdentity, partitionSameDrivewayStops, partitionSharedArrivalGroups,
  syncSameDrivewaySiblings, linkedEnRouteSiblings, resolveSameDrivewayCostShare, applySameDrivewayCostShare,
};
