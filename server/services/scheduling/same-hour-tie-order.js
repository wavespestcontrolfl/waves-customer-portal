'use strict';

/**
 * Same-hour tie ordering by shortest total path (owner 2026-12-18).
 * Orders unlocked stops sharing the exact same arrival start minute by shortest
 * straight-line path across prev -> tie group -> next (end=origin), subject to
 * arrival-window non-regression (local simulateArrivalRoute, $0) and a 1.0 mi
 * deadband for already-numbered groups (0 mi for fresh timeFallbackOrder inserts).
 */
const RouteOptimizer = require('../route-optimizer');
const logger = require('../logger');
const {
  effectiveDayOrder, effectiveWindowRange, isCoVisitPair, simulateArrivalRoute,
} = require('../route-reorder-window-fit');
const { NOT_A_ROUTE_STOP_STATUSES } = require('../stops-ahead');
const { dayStopsQuery, guardedCoordSelects } = require('./day-stops');
const { bookedVisitOrLiveHold } = require('./reservation-occupancy');
const { lockTechDays } = require('./tech-day-lock');
const { loadTechStartPoint } = require('./tech-start-point');
const { dayDepartureMinutes } = require('./departure-time');
const { isBeyondRouteOrderHorizon } = require('./route-order-horizon');
const {
  loadDayBlocks, mergeDayBlocks, toSimBlock, normalizeScheduleBlock,
} = require('./day-blocks');
const { etDateString } = require('../../utils/datetime-et');
const { dateOnlyString, validDateOnly } = require('../../utils/date-only');

const DONE_OR_UNDER_WAY = new Set(['completed', 'en_route', 'on_site']);
const MAX_TIE_GROUP_SIZE = 4;
const DEFAULT_MIN_SAVING_MILES = 1.0;
const ARRIVAL_MARGIN_MIN = 15;
const CLOCK_EPS_MIN = 0.5;
const DIST_EPS_MILES = 1e-6;
const DAY_COLUMNS = [
  'id', 'customer_id', 'technician_id', 'scheduled_date', 'window_start', 'window_end',
  'time_window', 'estimated_duration_minutes', 'status', 'route_order', 'created_at',
  'visit_id', 'service_type', 'is_recurring', 'is_callback', 'followup_included', 'notes',
  'service_address_line1', 'service_address_line2', 'service_address_city', 'service_address_zip',
];
const CUSTOMER_PREMISE_ALIASES = [
  'customers.address_line1 as customer_address_line1', 'customers.address_line2 as customer_address_line2',
  'customers.city as customer_city', 'customers.state as customer_state', 'customers.zip as customer_zip',
];

function pointOf(stop) {
  if (!stop || stop.lat == null || stop.lng == null) return null;
  const lat = Number(stop.lat);
  const lng = Number(stop.lng);
  return Number.isFinite(lat) && Number.isFinite(lng) && lat !== 0 && lng !== 0 ? { lat, lng } : null;
}

const isPositiveInt = (v) => v != null && v !== '' && typeof v !== 'boolean' && Number.isInteger(Number(v)) && Number(v) > 0;

function samePhysicalStop(prevRow, row) {
  if (!prevRow || !row) return false;
  if (prevRow.visit_id != null && row.visit_id != null && String(prevRow.visit_id) === String(row.visit_id)) return true;
  return isCoVisitPair(effectiveWindowRange, prevRow, row);
}

/** Collapse consecutive rows of one physical stop (visit_id or co-visit) into indivisible units. */
function physicalUnits(orderedRows) {
  const units = [];
  for (const row of orderedRows || []) {
    const last = units[units.length - 1];
    if (last && samePhysicalStop(last.rows[last.rows.length - 1], row)) {
      last.rows.push(row);
      if (!pointOf(last.anchor) && pointOf(row)) last.anchor = row;
      if (DONE_OR_UNDER_WAY.has(row.status) || effectiveWindowRange(row)?.startMin !== last.startMin) last.locked = true;
    } else {
      units.push({
        rows: [row], anchor: row,
        startMin: effectiveWindowRange(row)?.startMin ?? null,
        locked: DONE_OR_UNDER_WAY.has(row.status),
      });
    }
  }
  return units;
}

const flattenUnits = (units) => units.flatMap((u) => u.rows);

function pathMiles(run, prevCoords, nextCoords) {
  let total = 0;
  let cur = prevCoords;
  for (const unit of run) {
    const pt = pointOf(unit.anchor);
    if (!pt) return Infinity;
    total += RouteOptimizer.haversine(cur.lat, cur.lng, pt.lat, pt.lng);
    cur = pt;
  }
  return nextCoords ? total + RouteOptimizer.haversine(cur.lat, cur.lng, nextCoords.lat, nextCoords.lng) : total;
}

function permutationsOf(items) {
  if (items.length <= 1) return [items];
  const out = [];
  const used = new Array(items.length).fill(false);
  const current = [];
  const walk = () => {
    if (current.length === items.length) { out.push([...current]); return; }
    for (let i = 0; i < items.length; i += 1) {
      if (used[i]) continue;
      used[i] = true; current.push(items[i]); walk(); current.pop(); used[i] = false;
    }
  };
  walk();
  return out;
}

function effectiveDayStartMin(rows, departureMin = 8 * 60) {
  let earliest = departureMin;
  for (const row of rows || []) {
    const start = effectiveWindowRange(row)?.startMin;
    if (Number.isFinite(start) && start < earliest) earliest = start;
  }
  return earliest;
}

function toBlockedIntervals(blocks, techId = null) {
  const matching = (blocks || [])
    .filter((block) => {
      if (block?.source === 'calendar_reminder') {
        return techId == null || (block.technician_id != null && String(block.technician_id) === String(techId));
      }
      return techId == null || block.technician_id == null || String(block.technician_id) === String(techId);
    })
    .map((block) => (block?.source ? block : normalizeScheduleBlock(block)));
  if (matching.some((b) => !Number.isFinite(b.startMin) || !Number.isFinite(b.endMin) || b.endMin <= b.startMin)) {
    return matching.map((b) => ({ startMin: b.startMin, endMin: b.endMin }));
  }
  return mergeDayBlocks(matching).map(toSimBlock);
}

function simulateMetrics(seq, { origin, startMin, blockedIntervals = [] }) {
  const sim = simulateArrivalRoute(RouteOptimizer, effectiveWindowRange, seq, {
    startMin, origin, end: origin, reportLate: true, blockedIntervals,
  });
  if (!sim || !Array.isArray(sim.arrivals) || sim.arrivals.length !== seq.length) return null;
  const byId = new Map();
  for (let i = 0; i < seq.length; i += 1) {
    const stop = seq[i];
    const arrival = sim.arrivals[i];
    const range = effectiveWindowRange(stop);
    const late = Number(arrival.lateMinutes) || 0;
    const hasCushion = !range || (range.endMin - arrival.arrivalMin >= ARRIVAL_MARGIN_MIN - CLOCK_EPS_MIN);
    byId.set(String(stop.id), { late, hasCushion });
  }
  if (byId.size !== seq.length) return null;
  const blocksById = new Map();
  (sim.locatedBlockArrivals || []).forEach((b, idx) => {
    blocksById.set(String(b.reminderId ?? b.id ?? idx), { late: Number(b.lateMinutes) || 0 });
  });
  return { byId, blocksById, finishMin: sim.serviceFinishMin };
}

function passesArrivalNonRegression(before, after) {
  if (!before || !after || after.finishMin > before.finishMin + CLOCK_EPS_MIN) return false;
  if (before.byId.size !== after.byId.size || before.blocksById.size !== after.blocksById.size) return false;
  for (const [id, prev] of before.byId.entries()) {
    const next = after.byId.get(id);
    if (!next || next.late > prev.late + CLOCK_EPS_MIN || (prev.hasCushion && !next.hasCushion)) return false;
  }
  for (const [key, prevBlock] of before.blocksById.entries()) {
    const nextBlock = after.blocksById.get(key);
    if (!nextBlock || nextBlock.late > prevBlock.late + CLOCK_EPS_MIN) return false;
  }
  return true;
}

function findTieRuns(units, focusStartMin) {
  const runs = [];
  for (let i = 0; i < units.length;) {
    const u = units[i];
    if (u.locked || !Number.isFinite(u.startMin)) { i += 1; continue; }
    let j = i;
    while (j + 1 < units.length && !units[j + 1].locked && units[j + 1].startMin === u.startMin) j += 1;
    const len = j - i + 1;
    if ((focusStartMin == null || u.startMin === focusStartMin) && len >= 2 && len <= MAX_TIE_GROUP_SIZE) {
      runs.push({ start: i, end: j, startMin: u.startMin });
    }
    i = j + 1;
  }
  return runs;
}

function runHasDistinctNumbers(run) {
  const nums = flattenUnits(run).map((r) => (isPositiveInt(r.route_order) ? Number(r.route_order) : null));
  return nums.every((n) => n != null) && new Set(nums).size === nums.length;
}

function pickBestRunPermutation(units, runInfo, {
  origin, startMin, minSavingMiles, requireNumberedGroup, blockedIntervals,
}) {
  const { start, end } = runInfo;
  const run = units.slice(start, end + 1);
  if ((requireNumberedGroup && !runHasDistinctNumbers(run)) || run.some((u) => !pointOf(u.anchor))) return null;
  const originPt = pointOf(origin);
  const prevCoords = start === 0 ? originPt : pointOf(units[start - 1].anchor);
  const nextCoords = end + 1 === units.length ? originPt : pointOf(units[end + 1].anchor);
  if (!prevCoords || !nextCoords) return null;

  const baseMiles = pathMiles(run, prevCoords, nextCoords);
  const threshold = minSavingMiles > 0 ? minSavingMiles : DIST_EPS_MILES;
  const candidates = permutationsOf(run).slice(1)
    .map((perm) => ({ perm, miles: pathMiles(perm, prevCoords, nextCoords) }))
    .map((c) => ({ ...c, savedMiles: baseMiles - c.miles }))
    .filter((c) => c.savedMiles >= threshold)
    .sort((a, b) => a.miles - b.miles);
  if (!candidates.length) return null;

  const baseMetrics = simulateMetrics(flattenUnits(units), { origin, startMin, blockedIntervals });
  if (!baseMetrics) return null;
  for (const cand of candidates) {
    const nextUnits = [...units.slice(0, start), ...cand.perm, ...units.slice(end + 1)];
    const candMetrics = simulateMetrics(flattenUnits(nextUnits), { origin, startMin, blockedIntervals });
    if (passesArrivalNonRegression(baseMetrics, candMetrics)) {
      const beforeRows = flattenUnits(run);
      const afterRows = flattenUnits(cand.perm);
      return {
        perm: cand.perm, savedMiles: Math.round(cand.savedMiles * 100) / 100,
        beforeRows, afterRows, beforeIds: beforeRows.map((r) => r.id), afterIds: afterRows.map((r) => r.id),
      };
    }
  }
  return null;
}

function optimizeSameHourTies(rows, {
  origin = RouteOptimizer.HQ, startMin = null,
  minSavingMiles = DEFAULT_MIN_SAVING_MILES, focusStartMin = null, requireNumberedGroup = false,
  blockedIntervals = [],
} = {}) {
  const input = Array.isArray(rows) ? [...rows] : [];
  if (input.length < 2) return { changed: false, orderedRows: input, flips: [], totalSavedMiles: 0 };
  const units = physicalUnits(input);
  const runs = findTieRuns(units, focusStartMin);
  if (!runs.length) return { changed: false, orderedRows: input, flips: [], totalSavedMiles: 0 };

  const effectiveStart = Number.isFinite(startMin) ? startMin : effectiveDayStartMin(input);
  const flips = [];
  let totalSavedMiles = 0;
  for (const runInfo of runs) {
    const winner = pickBestRunPermutation(units, runInfo, {
      origin, startMin: effectiveStart, minSavingMiles, requireNumberedGroup, blockedIntervals,
    });
    if (!winner) continue;
    units.splice(runInfo.start, runInfo.end - runInfo.start + 1, ...winner.perm);
    flips.push({ startMin: runInfo.startMin, ...winner });
    totalSavedMiles += winner.savedMiles;
  }
  return {
    changed: flips.length > 0,
    orderedRows: flips.length > 0 ? flattenUnits(units) : input,
    flips, totalSavedMiles: Math.round(totalSavedMiles * 100) / 100,
  };
}

/** Permute only the existing distinct positive route_order slots of each flipped tie group. */
function buildFlipRouteOrderUpdates(flips) {
  const updates = [];
  const beforeMap = {};
  const afterMap = {};
  for (const flip of flips || []) {
    const slots = flip.beforeRows.map((r) => Number(r.route_order)).sort((a, b) => a - b);
    for (let i = 0; i < flip.afterRows.length; i += 1) {
      const row = flip.afterRows[i];
      const nextOrder = slots[i];
      if (Number(row.route_order) !== nextOrder) {
        updates.push({ id: row.id, beforeOrder: Number(row.route_order), nextOrder });
        beforeMap[row.id] = Number(row.route_order);
        afterMap[row.id] = nextOrder;
      }
    }
  }
  updates.sort((a, b) => String(a.id).localeCompare(String(b.id)));
  return { updates, beforeMap, afterMap };
}

async function reconcileInSavepoint(sp, { day, technicianId, reason, minSavingMiles }) {
  if (!await lockTechDays(sp, [{ techId: technicianId, date: day }], { wait: false })) return null;
  const rows = await dayStopsQuery(sp, {
    dateStr: day, technicianId, excludeStatuses: NOT_A_ROUTE_STOP_STATUSES, includeTechRamp: true,
    select: [...DAY_COLUMNS.map((c) => `scheduled_services.${c}`), ...guardedCoordSelects(sp), ...CUSTOMER_PREMISE_ALIASES],
  }).where(bookedVisitOrLiveHold);
  const ordered = effectiveDayOrder(rows || []);
  if (ordered.length < 2) return null;

  const [origin, departureMin, rawBlocks] = await Promise.all([
    loadTechStartPoint(sp, technicianId).catch(() => RouteOptimizer.HQ),
    dayDepartureMinutes(sp).catch(() => 8 * 60),
    loadDayBlocks(sp, {
      date: day, technicianId, includeScheduleBlocks: true, includeReminders: true, keepInvalid: true,
    }),
  ]);
  const blockedIntervals = toBlockedIntervals(rawBlocks, technicianId);
  const result = optimizeSameHourTies(ordered, {
    origin, startMin: effectiveDayStartMin(ordered, departureMin), minSavingMiles, requireNumberedGroup: true, blockedIntervals,
  });
  if (!result.changed) return null;

  const { updates, beforeMap, afterMap } = buildFlipRouteOrderUpdates(result.flips);
  if (!updates.length) return null;
  for (const { id, nextOrder } of updates) {
    await sp('scheduled_services')
      .where({ id, scheduled_date: day, technician_id: technicianId })
      .whereNotIn('status', NOT_A_ROUTE_STOP_STATUSES)
      .whereRaw('route_order IS DISTINCT FROM ?', [nextOrder])
      .update({ route_order: nextOrder });
  }
  await require('../audit-log').recordAuditEvent({
    actor_type: 'system', action: 'schedule.route_order_placed',
    resource_type: 'scheduled_service', resource_id: updates[0].id, trx: sp,
    metadata: {
      policy: 'same_hour_tie_proximity_2026_12_18', reason, scheduled_date: day, technician_id: technicianId,
      saved_miles: result.totalSavedMiles, before_route_order: beforeMap, after_route_order: afterMap,
    },
  });
  logger.info(`[same-hour-tie-order] reordered ${updates.length} stop(s) on ${day} (reason=${reason}, saved=${result.totalSavedMiles}mi)`);
  return { date: day, technicianId, updates, savedMiles: result.totalSavedMiles, flips: result.flips };
}

/** Savepoint-confined, best-effort same-hour tie reconciliation when a stop leaves a tech-day (0..14d ET). */
async function reconcileSameHourTiesAfterLeave(conn, {
  date, technicianId, reason = 'stop_left_day', now = new Date(), minSavingMiles = DEFAULT_MIN_SAVING_MILES,
} = {}) {
  const day = dateOnlyString(date);
  if (!conn?.isTransaction || typeof conn.transaction !== 'function' || !validDateOnly(day) || !technicianId) return null;
  if (day < etDateString(now) || isBeyondRouteOrderHorizon(day, now)) return null;
  try {
    return await conn.transaction((sp) => reconcileInSavepoint(sp, { day, technicianId, reason, minSavingMiles }));
  } catch (err) {
    logger.warn(`[same-hour-tie-order] reconcile skipped on ${day}: ${err.message}`);
    return null;
  }
}

async function reconcileSameHourTiesOnStatusTransition(conn, { toStatus, payloads } = {}) {
  if (!NOT_A_ROUTE_STOP_STATUSES.includes(String(toStatus || ''))) return null;
  return reconcileSameHourTiesAfterLeave(conn, {
    date: payloads?.adminPayload?.scheduled_date,
    technicianId: payloads?.adminPayload?.tech_id,
    reason: `status_${toStatus}`,
  });
}

async function reconcileSameHourTiesAfterReassign(conn, { dayRow, fromTechId, newTechId } = {}) {
  if (!fromTechId || !dayRow?.day || String(fromTechId) === String(newTechId || '')) return null;
  return reconcileSameHourTiesAfterLeave(conn, {
    date: dayRow.day, technicianId: fromTechId, reason: 'reassigned_off_tech',
  });
}

async function reconcileSameHourTiesAfterReschedule(conn, {
  routeOrderInvalidated, placementWindowChanged, originalDate, originalTechId, newDateStr, committedTechId,
} = {}) {
  if (routeOrderInvalidated && originalTechId) {
    return reconcileSameHourTiesAfterLeave(conn, {
      date: originalDate, technicianId: originalTechId, reason: 'rescheduled_off_day',
    });
  }
  if (placementWindowChanged && committedTechId) {
    return reconcileSameHourTiesAfterLeave(conn, {
      date: newDateStr, technicianId: committedTechId, reason: 'rescheduled_hour',
    });
  }
  return null;
}

function seriesMoveTieEntry(move) {
  const before = move && move.before;
  const after = move && move.after;
  if (!before || !before.technician_id) return null;
  const sameDate = before.scheduled_date === (after && after.scheduled_date);
  const sameTech = before.technician_id === ((after && after.technician_id) || null);
  if (!sameDate || !sameTech) {
    return { date: before.scheduled_date, technicianId: before.technician_id, reason: 'series_rescheduled_off_day', priority: 2 };
  }
  const prevWin = String(before.window_start || '').slice(0, 5);
  const nextWin = String((after && after.window_start) || '').slice(0, 5);
  if (prevWin !== nextWin) {
    return { date: before.scheduled_date, technicianId: before.technician_id, reason: 'series_rescheduled_hour', priority: 1 };
  }
  return null;
}

async function reconcileSameHourTiesAfterSeriesMove(conn, moveRows) {
  const checks = new Map();
  for (const move of moveRows || []) {
    const entry = seriesMoveTieEntry(move);
    if (!entry) continue;
    const key = `${entry.date}|${entry.technicianId}`;
    const existing = checks.get(key);
    if (!existing || entry.priority > existing.priority) checks.set(key, entry);
  }
  for (const item of checks.values()) await reconcileSameHourTiesAfterLeave(conn, item);
}

async function reconcileSameHourTiesAfterStaffEdit(conn, {
  scheduleMoveForNotice, assignmentNeedsChange, routeNumberTyped, commsPeek,
} = {}) {
  if ((!scheduleMoveForNotice && !assignmentNeedsChange) || routeNumberTyped) return null;
  return reconcileSameHourTiesAfterLeave(conn, {
    date: scheduleMoveForNotice?.previousDate || commsPeek?.scheduled_date,
    technicianId: commsPeek?.technician_id,
    reason: 'staff_edit_move',
  });
}

module.exports = {
  optimizeSameHourTies,
  reconcileSameHourTiesAfterLeave,
  reconcileSameHourTiesOnStatusTransition,
  reconcileSameHourTiesAfterReassign,
  reconcileSameHourTiesAfterReschedule,
  reconcileSameHourTiesAfterSeriesMove,
  reconcileSameHourTiesAfterStaffEdit,
  DEFAULT_MIN_SAVING_MILES,
  MAX_TIE_GROUP_SIZE,
  ARRIVAL_MARGIN_MIN,
};
