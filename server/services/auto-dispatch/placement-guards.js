'use strict';

/**
 * Shared hard placement & same-house integrity guards for auto-dispatch and day-replan.
 *
 * Single source of truth enforced at apply time (`apply.js`) and prefiltered by every
 * proposer (`candidate-slots.js`, `two-way-swap.js`, `full-day-repack.js`, `day-replan/index.js`)
 * so no proposer can emit a move the apply guard rejects and no route pass can split
 * same-house visits on a technician-day. Pure, zero DB, $0 extra API spend.
 */
const { toDateStr, shiftDateStr } = require('./dates');
const routeTiers = require('./route-tiers');
const { LAWN_ROUNDS_9, roundOf } = require('../lawn-rounds');

const RECURRING_DUE_DATE_RADIUS_DAYS = 3;
const RECURRING_DUE_DATE_ERROR = 'Placement is outside the recurring due date ±3 days';
const LAWN_ROUND_BOUND_ERROR = 'Placement is outside the 9-round lawn window';
const COORD_EPSILON = 1e-5;
const INACTIVE_STATUSES = new Set(['cancelled', 'skipped', 'completed', 'no_show', 'rescheduled']);

function checkRecurringDueDate(service, targetDate) {
  if (!service || !service.recurring_dispatch_due_date) return { ok: true };
  const due = toDateStr(service.recurring_dispatch_due_date);
  const target = toDateStr(targetDate);
  const drift = routeTiers.daysBetween(due, target);
  if (drift != null && Math.abs(drift) <= RECURRING_DUE_DATE_RADIUS_DAYS) return { ok: true };
  return {
    ok: false,
    code: 'RECURRING_DUE_DATE_LIMIT',
    message: RECURRING_DUE_DATE_ERROR,
    memberReason: 'would leave its recurring due date ±3 days',
  };
}

function checkLawnRoundBound(service, targetDate) {
  if (!service || service.recurring_pattern !== LAWN_ROUNDS_9) return { ok: true };
  const anchor = toDateStr(service.recurring_dispatch_due_date) || toDateStr(service.scheduled_date);
  const round = roundOf(anchor);
  if (!round) return { ok: true };
  const target = toDateStr(targetDate);
  if (target && target >= round.start && target <= round.end) return { ok: true };
  return {
    ok: false,
    code: 'LAWN_ROUND_BOUND_LIMIT',
    message: LAWN_ROUND_BOUND_ERROR,
    memberReason: `would leave lawn round ${round.round} (${round.start}..${round.end})`,
  };
}

/**
 * Verify a proposed targetDate satisfies every hard date bound enforced at apply time:
 *   1. permanent `recurring_dispatch_due_date` ±3 days (customer re-anchors / deferred rows)
 *   2. `lawn_rounds_9` program round boundaries (anchored on `due || scheduled_date`)
 */
function checkHardDateBounds(service, targetDate) {
  const dueCheck = checkRecurringDueDate(service, targetDate);
  if (!dueCheck.ok) return dueCheck;
  return checkLawnRoundBound(service, targetDate);
}

/**
 * Clamp a candidate `[dateFrom, dateTo]` window to the same hard bounds checked by
 * `checkHardDateBounds`. Callers handle collapsed windows (`dateFrom > dateTo`).
 */
function clampHardDateBounds(service, dateFrom, dateTo) {
  let from = dateFrom;
  let to = dateTo;
  if (service && service.recurring_dispatch_due_date) {
    const due = toDateStr(service.recurring_dispatch_due_date);
    const dueFrom = shiftDateStr(due, -RECURRING_DUE_DATE_RADIUS_DAYS);
    const dueTo = shiftDateStr(due, RECURRING_DUE_DATE_RADIUS_DAYS);
    if (dueFrom && (!from || from < dueFrom)) from = dueFrom;
    if (dueTo && (!to || to > dueTo)) to = dueTo;
  }
  if (service && service.recurring_pattern === LAWN_ROUNDS_9) {
    const anchor = toDateStr(service.recurring_dispatch_due_date) || toDateStr(service.scheduled_date);
    const round = roundOf(anchor);
    if (round) {
      if (!from || from < round.start) from = round.start;
      if (!to || to > round.end) to = round.end;
    }
  }
  return { dateFrom: from, dateTo: to };
}

function isActiveScheduleRow(row) {
  if (!row || row.held_at != null) return false;
  return !INACTIVE_STATUSES.has(String(row.status || '').toLowerCase());
}

function resolveCoords(row) {
  if (!row) return null;
  const lat = Number(row.lat ?? row.geo?.lat ?? row.customer_latitude);
  const lng = Number(row.lng ?? row.geo?.lng ?? row.customer_longitude);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || (lat === 0 && lng === 0)) return null;
  return { lat, lng };
}

/**
 * True when two visits belong to the same customer at the same service house.
 * Distinguishes multi-property landlords by `property_id` or coordinates; fails closed
 * (treats same customer as same house) only when location data is missing.
 */
function isSameHousePair(a, b) {
  if (!a || !b || a.customer_id == null || b.customer_id == null) return false;
  if (String(a.customer_id) !== String(b.customer_id)) return false;
  if (a.property_id != null && b.property_id != null) {
    return String(a.property_id) === String(b.property_id);
  }
  const ca = resolveCoords(a);
  const cb = resolveCoords(b);
  if (ca && cb) {
    return Math.abs(ca.lat - cb.lat) < COORD_EPSILON && Math.abs(ca.lng - cb.lng) < COORD_EPSILON;
  }
  return true;
}

function hasSameHousePartner(service, otherRows) {
  if (!service || !Array.isArray(otherRows) || !otherRows.length) return false;
  const selfId = service.id != null ? String(service.id) : null;
  return otherRows.some((r) => isActiveScheduleRow(r)
    && (selfId == null || String(r.id) !== selfId)
    && isSameHousePair(service, r));
}

function buildSameHouseSets(rows) {
  const active = (rows || []).filter(isActiveScheduleRow);
  const visited = new Set();
  const sets = [];
  for (let i = 0; i < active.length; i += 1) {
    if (visited.has(i)) continue;
    const queue = [i];
    visited.add(i);
    const group = [];
    while (queue.length) {
      const idx = queue.shift();
      group.push(active[idx]);
      for (let j = 0; j < active.length; j += 1) {
        if (!visited.has(j) && isSameHousePair(active[idx], active[j])) {
          visited.add(j);
          queue.push(j);
        }
      }
    }
    if (group.length >= 2) sets.push(group);
  }
  return sets;
}

function sortActiveRows(rows) {
  const active = (rows || []).filter(isActiveScheduleRow);
  if (active.length <= 1 || !active.every((r) => typeof r.window_start === 'string' && r.window_start.length >= 5)) {
    return active;
  }
  return active
    .map((r, idx) => ({ r, idx, key: r.window_start.slice(0, 8) }))
    .sort((a, b) => (a.key < b.key ? -1 : (a.key > b.key ? 1 : a.idx - b.idx)))
    .map((x) => x.r);
}

function isContiguousGroup(memberIds, orderedRows, indexById) {
  let firstIdx = Infinity;
  let lastIdx = -1;
  for (const id of memberIds) {
    const idx = indexById.get(id);
    if (idx == null) return false;
    if (idx < firstIdx) firstIdx = idx;
    if (idx > lastIdx) lastIdx = idx;
  }
  for (let i = firstIdx + 1; i < lastIdx; i += 1) {
    if (!memberIds.has(String(orderedRows[i].id))) return false;
  }
  return true;
}

/**
 * Same-house integrity rule for intra-day route plans (`day-replan`, `full-day-repack`):
 *   - Any same-house set that was contiguous before MUST stay present and contiguous
 *     after (even if only an unrelated stop moves into an open hour between them).
 *   - Any same-house set that was ALREADY split before does NOT freeze unrelated moves;
 *     if a member of that set moves, the whole set must end present and contiguous
 *     (reuniting is allowed; shifting while still split or removing a member is rejected).
 */
function movedRowsSplitSameHouse(beforeRows, plannedRows, movedIds) {
  const movedSet = new Set((movedIds || []).map((id) => String(id)));
  if (!movedSet.size) return false;
  const activeBefore = sortActiveRows(beforeRows);
  const sets = buildSameHouseSets(activeBefore);
  if (!sets.length) return false;

  const beforeIndexById = new Map(activeBefore.map((r, idx) => [String(r.id), idx]));
  const activePlanned = (plannedRows || []).filter(isActiveScheduleRow);
  const plannedIndexById = new Map(activePlanned.map((r, idx) => [String(r.id), idx]));

  for (const group of sets) {
    const memberIds = new Set(group.map((r) => String(r.id)));
    const wasContiguous = isContiguousGroup(memberIds, activeBefore, beforeIndexById);
    const memberMoved = group.some((r) => movedSet.has(String(r.id)));
    if (!wasContiguous && !memberMoved) continue;
    if (!isContiguousGroup(memberIds, activePlanned, plannedIndexById)) return true;
  }
  return false;
}

module.exports = {
  RECURRING_DUE_DATE_RADIUS_DAYS,
  RECURRING_DUE_DATE_ERROR,
  LAWN_ROUND_BOUND_ERROR,
  checkHardDateBounds,
  clampHardDateBounds,
  isActiveScheduleRow,
  isSameHousePair,
  hasSameHousePartner,
  buildSameHouseSets,
  movedRowsSplitSameHouse,
};
