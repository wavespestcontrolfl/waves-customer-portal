/**
 * Route check for customer-facing time lists (GATE_CUSTOMER_ROUTE_CHECK,
 * owner 2026-10-29, "Route Check Everywhere" build 3).
 *
 * The dispatcher's 2-hour arrival-window route check (arrival-route.js) says
 * whether a visit placed at a start would make ANOTHER customer arrive after
 * their promised window. The customer pickers (/book, public reschedule and
 * re-service, the inspection link, the commercial first visit, the estimate
 * page) were built on the older gap engine, which does not run that check.
 * This module runs it over a list the picker ALREADY built, as a DROP-ONLY
 * filter: an hour is removed only if, at every placement that keeps the new
 * customer's own 2-hour window, a customer who is on time without the new
 * visit would arrive late (evaluator explain: true). Stops already late before
 * the new visit never count, and a late day end alone never removes an hour.
 * A new customer who cannot be reached in their own window anywhere, a day
 * that is only already late, a day end that is only late, and every other
 * outcome keep the slot.
 *
 * Modes (customerRouteCheckMode, read at CALL time):
 *   off     unset or any other value. Callers never reach this module.
 *   shadow  compute and log, return today's list.
 *   on      GATE_CUSTOMER_ROUTE_CHECK=true. Return the list without the
 *           slots that would make another customer late.
 *
 * Safety rules (all tested):
 *   - Each OFFERED slot is evaluated at its own date, start minute (10:45 is
 *     evaluated at 10:45, never at an hour list) and technician, for the
 *     duration the legacy engine used. One route context per (date,
 *     technician) per request.
 *   - Filter only: order and object shapes are the input's, never mutated.
 *   - Floor: if removals would leave nothing dated today..today+6 (ET), the
 *     original list is returned (report.floorKept). A caller whose list is
 *     not a customer's (the hourly route check's asks for the staffed
 *     technicians) turns it off: `floor: false`.
 *   - Budget about 1500 ms: slots not yet evaluated are kept (timedOut).
 *   - Never throws: on any error the original list comes back (report.error).
 *   - Spends nothing: the default route-optimizer estimate drives every leg
 *     (the GPS-fitted drive clock). No Google, no road
 *     check, no spender, no provider travel.
 */
const logger = require('../logger');
const { runBoundedPool, effectivePoolConcurrency } = require('../../utils/bounded-pool');
const { placementAllowsGrace, slotNeedsArrivalGrace } = require('./travel-gap');

const DEFAULT_BUDGET_MS = 1500;
const DAY_READERS = 4;
const FLOOR_DAYS = 6;
const MAX_REMOVED_LINES = 5;

function customerRouteCheckMode() {
  try {
    const gates = require('../../config/feature-gates');
    const mode = typeof gates.customerRouteCheckMode === 'function' ? gates.customerRouteCheckMode() : 'off';
    return mode === 'shadow' || mode === 'on' ? mode : 'off';
  } catch {
    return 'off';
  }
}

function minutesOf(value) {
  const match = String(value || '').match(/^(\d{1,2}):(\d{2})/);
  return match ? Number(match[1]) * 60 + Number(match[2]) : null;
}

function hhmm(minutes) {
  return `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
}

// The offered slot's date, start minute and technician, from either list
// shape: the booking slot (start_time, technician_id) or the estimate slot
// (windowStart, techId).
function defaultPick(slot) {
  const date = String(slot?.date || '').slice(0, 10);
  const startMin = minutesOf(slot?.start_time ?? slot?.startTime24 ?? slot?.windowStart);
  const technicianId = slot?.technician_id ?? slot?.technician?.id ?? slot?.techId ?? null;
  return /^\d{4}-\d{2}-\d{2}$/.test(date) && startMin != null ? { date, startMin, technicianId } : null;
}

function todayEtString(today) {
  if (typeof today === 'string' && /^\d{4}-\d{2}-\d{2}/.test(today)) return today.slice(0, 10);
  const { etDateString } = require('../../utils/datetime-et');
  return etDateString(today instanceof Date ? today : new Date());
}

function floorEndDate(todayEt) {
  const end = new Date(`${todayEt}T12:00:00Z`);
  end.setUTCDate(end.getUTCDate() + FLOOR_DAYS);
  return end.toISOString().slice(0, 10);
}

function newReport(surface, mode, offered) {
  return {
    surface: surface || '-', mode, offered,
    removed: 0, graceRemoved: 0, keptUnverified: 0, keptOther: 0, targetLate: 0, dayEnd: 0, baselineLate: 0, evaluated: 0, errors: 0,
    byReason: {}, floorKept: false, timedOut: false, error: null, skipped: null,
    firstStopHour: null, removedSlots: [], unverifiedDates: [],
  };
}

// Hour of the earliest timed stop on this technician's day, from the context
// already loaded (for a later day-start study).
function firstStopHourOf(context, technicianId) {
  let earliest = null;
  for (const row of context?.rows || []) {
    if (row.technician_id !== technicianId) continue;
    const start = minutesOf(row.window_start);
    if (start != null && (earliest == null || start < earliest)) earliest = start;
  }
  return earliest == null ? null : Math.floor(earliest / 60);
}

function logReport(report, startedAt) {
  const hour = report.firstStopHour == null ? '-' : String(report.firstStopHour).padStart(2, '0');
  const gracePart = report.graceRemoved > 0 ? ` grace_removed=${report.graceRemoved}` : '';
  logger.info(`[customer-route-check] surface=${report.surface} mode=${report.mode} offered=${report.offered}`
    + ` removed=${report.removed}${gracePart} kept_unverified=${report.keptUnverified} kept_other=${report.keptOther} target_late=${report.targetLate} baseline_late=${report.baselineLate} day_end=${report.dayEnd}`
    + ` floor_kept=${report.floorKept} timed_out=${report.timedOut} first_stop_hour=${hour} ms=${Date.now() - startedAt}`
    + (report.error ? ` error=${String(report.error).slice(0, 120)}` : ''));
  for (const row of report.removedSlots.slice(0, MAX_REMOVED_LINES)) {
    logger.info(`[customer-route-check] removed surface=${report.surface} date=${row.date} start=${row.start}`
      + ` tech=${row.technicianId || '-'} late=${row.lateVisitId || '-'}${row.mixed ? ` mixed=${row.mixed}` : ''}`);
  }
}

// An `arrival_window` failure alone does not say another customer would be late: the new
// visit may miss its own window, the route may run past the day end, or the day may already
// be late without it. The evaluator's `lateness` (explain: true) tells them apart. A slot is
// removed only when, at every placement that keeps the new customer's own window, a customer
// who is on time WITHOUT the visit would arrive late (newlyLateStopIds). Stops already late
// before the visit never count, and a late day end alone never removes an hour. A customer
// who is newly late is a new broken promise even on a day that is already late elsewhere or
// runs past the day end, so a mixed diagnosis still removes (the baseline_late / day_end
// counts are for KEPT slots only). No diagnosis, or none of the above, keeps the slot.
function keptReasonOf(result) {
  const lateness = result?.lateness;
  if (!lateness) return 'arrival_window_unexplained';
  if (lateness.baselineLateStopIds?.length) return 'baseline_late';
  if (lateness.targetLate) return 'target_late';
  if (lateness.dayEndExceeded) return 'day_end';
  return 'arrival_window_unexplained';
}

const KEPT_COUNTER = { baseline_late: 'baselineLate', target_late: 'targetLate', day_end: 'dayEnd' };

function tally(report, result, slotInfo) {
  report.evaluated += 1;
  let reason = result?.feasible ? 'feasible' : (result?.reason || 'unknown');
  const removes = reason === 'arrival_window' && result.lateness?.newlyLateStopIds?.length > 0;
  if (reason === 'arrival_window' && !removes) reason = keptReasonOf(result);
  report.byReason[reason] = (report.byReason[reason] || 0) + 1;
  if (removes) {
    report.removed += 1;
    // A removal on a mixed day is a removal (the stop is newly late); the other findings ride along as a note only.
    const mixed = [result.lateness.baselineLateStopIds?.length ? 'baseline_late' : null, result.lateness.dayEndExceeded ? 'day_end' : null].filter(Boolean);
    report.removedSlots.push({ date: slotInfo.date, start: hhmm(slotInfo.startMin), technicianId: slotInfo.technicianId,
      lateVisitId: result.lateness.newlyLateStopIds.join(','), mixed: mixed.join(',') });
    return true;
  }
  if (reason === 'route_unverified') { report.keptUnverified += 1; report.unverifiedDates.push(slotInfo.date); }
  else if (KEPT_COUNTER[reason]) report[KEPT_COUNTER[reason]] += 1;
  else report.keptOther += 1;
  return false;
}

// Loads the route context of one (date, technician) once per request. A
// failed load is remembered (null), so a bad day is never retried.
function contextLoader({ arrivalRoute, conn, target, now, routeDays }) {
  const cache = new Map();
  return (date, technicianId) => {
    const key = `${date}|${technicianId}`;
    if (!cache.has(key)) {
      const loading = arrivalRoute.loadArrivalRouteContext({
        conn, date, technicianId, now, cacheLocation: true,
        ...(target.prospective ? { prospective: target.prospective } : { serviceId: target.serviceId }),
        excludeServiceIds: target.excludeServiceIds || [],
        ...(target.excludeEstimateId ? { excludeEstimateId: target.excludeEstimateId } : {}),
        ...(routeDays ? { routeDays } : {}),
      }).then((context) => ({ context, firstStopHour: firstStopHourOf(context, technicianId) }),
        () => ({ context: null, failed: true, firstStopHour: null }));
      cache.set(key, loading);
    }
    return cache.get(key);
  };
}

function raceBudget(promise, deadline) {
  const remaining = deadline - Date.now();
  if (remaining <= 0) return Promise.resolve(null);
  let timer;
  const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve(null), remaining); });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function hasPin(prospective) {
  const lat = Number(prospective?.lat);
  const lng = Number(prospective?.lng);
  return Number.isFinite(lat) && Number.isFinite(lng) && lat !== 0 && lng !== 0;
}

// Why a request is not checked at all (null = check it).
function skipReason({ runMode, original, target, arrivalRoute }) {
  if (runMode === 'off') return 'off';
  if (!original.length) return 'empty';
  if (!arrivalRoute.arrivalWindowRoutingEnabled()) return 'arrival_windows_off';
  return !target || (!target.serviceId && !hasPin(target.prospective)) ? 'no_target' : null;
}

function dropUngraced(slots) {
  return slots.some(slotNeedsArrivalGrace) ? slots.filter((s) => !slotNeedsArrivalGrace(s)) : slots;
}

function withoutIndices(list, excluded, alsoExcluded = null) {
  if (!excluded.size && (!alsoExcluded || !alsoExcluded.size)) return list;
  return list.filter((_, i) => !excluded.has(i) && !(alsoExcluded && alsoExcluded.has(i)));
}

function dropRemainingGraced(slots, fromIndex, graceRemove, report) {
  for (let j = fromIndex; j < slots.length; j += 1) {
    if (slotNeedsArrivalGrace(slots[j])) {
      graceRemove.add(j);
      report.graceRemoved += 1;
    }
  }
}

// Mirrors occupancy.js routeAllowsGracedCandidate: a slot that required arrival-window
// grace commits ONLY when evaluateArrivalPlacement returns feasible === true (with
// `place: true` when the target has no stored route_order).
function gracePlacementCertified(arrivalRoute, context, baseResult, evalArgs) {
  if (placementAllowsGrace(baseResult)) return true;
  if (context?.target?.route_order != null) return false;
  const placed = arrivalRoute.evaluateArrivalPlacement(context, { ...evalArgs, place: true, explain: true });
  return placementAllowsGrace(placed);
}

async function evaluateSlot({ arrivalRoute, slot, index, load, durationMinutes, deadline, report, remove, graceRemove, pick }) {
  const needsGrace = slotNeedsArrivalGrace(slot);
  const failGrace = () => {
    if (!needsGrace) return;
    graceRemove.add(index);
    report.graceRemoved += 1;
  };
  const info = pick(slot);
  if (!info) { report.keptOther += 1; failGrace(); return { timedOut: false, firstStopHour: null }; }
  if (!info.technicianId) {
    report.evaluated += 1;
    report.byReason.route_unverified = (report.byReason.route_unverified || 0) + 1;
    report.keptUnverified += 1;
    report.unverifiedDates.push(info.date);
    failGrace();
    return { timedOut: false, firstStopHour: null };
  }
  try {
    const loaded = await raceBudget(load(info.date, info.technicianId), deadline);
    if (!loaded) { report.timedOut = true; return { timedOut: true, firstStopHour: null }; }
    if (loaded.failed) { report.errors += 1; report.keptOther += 1; failGrace(); return { timedOut: false, firstStopHour: loaded.firstStopHour }; }
    const evalArgs = { windowStart: hhmm(info.startMin), windowEnd: hhmm(info.startMin + durationMinutes), durationMinutes };
    const result = arrivalRoute.evaluateArrivalPlacement(loaded.context, { ...evalArgs, explain: true });
    if (tally(report, result, info)) remove.add(index);
    if (needsGrace && !gracePlacementCertified(arrivalRoute, loaded.context, result, evalArgs)) failGrace();
    return { timedOut: false, firstStopHour: loaded.firstStopHour };
  } catch {
    report.errors += 1;
    report.keptOther += 1;
    failGrace();
    return { timedOut: false, firstStopHour: null };
  }
}

// Starts the reads of every technician-day on the list, DAY_READERS at a time and in list order, so the slots below find
// their day read or on its way instead of waiting for one day after another. It sends no new read past the deadline.
// With `routeDays` the days are one shared read, so all are asked for at once.
// A caller's transaction has one connection, so there each day is still read when its first slot is reached.
function readDaysAhead({ load, slots, pick, conn, deadline, routeDays }) {
  const readers = effectivePoolConcurrency(conn, routeDays ? slots.length : DAY_READERS);
  if (readers < 2) return;
  const days = slots.map(pick).filter((info) => info?.technicianId);
  runBoundedPool(readers, days.map((info) => async () => {
    if (Date.now() < deadline) await load(info.date, info.technicianId);
  })).catch(() => {});
}

async function evaluateAll({ arrivalRoute, slots, target, durationMinutes, conn, pick, deadline, report, routeDays }) {
  routeDays?.want(slots.map((slot) => pick(slot)?.date));
  const load = contextLoader({ arrivalRoute, conn, target, now: routeDays?.now || new Date(), routeDays });
  readDaysAhead({ load, slots, pick, conn, deadline, routeDays });
  const remove = new Set();
  const graceRemove = new Set();
  let firstStopHour = null;
  for (let i = 0; i < slots.length; i += 1) {
    if (Date.now() >= deadline) {
      report.timedOut = true;
      dropRemainingGraced(slots, i, graceRemove, report);
      break;
    }
    const step = await evaluateSlot({
      arrivalRoute, slot: slots[i], index: i, load, durationMinutes, deadline, report, remove, graceRemove, pick,
    });
    if (firstStopHour == null && step.firstStopHour != null) firstStopHour = step.firstStopHour;
    if (step.timedOut) {
      dropRemainingGraced(slots, i, graceRemove, report);
      break;
    }
  }
  report.firstStopHour = firstStopHour;
  return { remove, graceRemove };
}

// Removals that would empty an existing today..today+6 window keep the list whole, unless the caller has no floor.
// If the input pool itself starts after today+6 (week-2 search, future move-in, funneled days), removals stand as long
// as at least one offered start remains; removing every start still trips the floor so the picker never empties.
// `graceRemove` slots are excluded first: floor protection must NEVER resurrect a graced slot that commit will 409.
function floorBlocks({ slots, remove, graceRemove = new Set(), pick, today, floor }) {
  if (floor === false || !remove.size) return false;
  const eligible = [];
  for (let i = 0; i < slots.length; i += 1) {
    if (!graceRemove.has(i)) eligible.push({ slot: slots[i], removed: remove.has(i) });
  }
  if (!eligible.some((e) => e.removed)) return false;
  const todayEt = todayEtString(today);
  const end = floorEndDate(todayEt);
  const inFloor = (slot) => {
    const date = pick(slot)?.date;
    return date != null && date >= todayEt && date <= end;
  };
  if (!eligible.some((e) => inFloor(e.slot))) return !eligible.some((e) => !e.removed);
  return !eligible.some((e) => !e.removed && inFloor(e.slot));
}

/**
 * @param {object} args
 * @param {string} args.surface   'book' | 'reschedule' | 'reservice' | 'inspection' |
 *                                'commercial_first_visit' | 'voice' | 'estimate' (route list + ASAP windows together) |
 *                                'route_check' (the hourly route check's slot-rule asks, /book's own rules)
 * @param {Array}  args.slots     the picker's offered slots (any shape pick() can read)
 * @param {object} args.target    { prospective: { lat, lng, estimated_duration_minutes },
 *                                  excludeServiceIds?, excludeEstimateId? } for a new
 *                                visit or a move that carries the customer's pin, or
 *                                { serviceId } for a stored visit (its own row excluded)
 * @param {number} args.durationMinutes  the duration the legacy engine used (fallback 60)
 * @param {Date|string} args.today
 * @param {object} [args.conn]    knex connection (default: the app db)
 * @param {string} [args.mode]    'shadow' | 'on' (default: the gate)
 * @param {Function} [args.pick]  slot -> { date, startMin, technicianId }
 * @param {number} [args.budgetMs]
 * @param {boolean} [args.floor]  false: no floor, a removal always stands (default true)
 * @param {object} [args.routeDays]  the list's shared day reads (route-days.js); without it each day is read on its own
 * @returns {Promise<{ slots: Array, report: object }>} never throws
 */
async function filterOfferedSlots({ surface, slots, target, durationMinutes, today, conn, mode, pick = defaultPick, budgetMs = DEFAULT_BUDGET_MS, floor, routeDays } = {}) {
  const startedAt = Date.now();
  const original = Array.isArray(slots) ? slots : [];
  const runMode = mode || customerRouteCheckMode();
  const report = newReport(surface, runMode, original.length);
  try {
    report.skipped = skipReason({ runMode, original, target, arrivalRoute: require('./arrival-route') });
    if (report.skipped) return { slots: dropUngraced(original), report };
    const arrivalRoute = require('./arrival-route');
    const duration = Number(durationMinutes) > 0 ? Number(durationMinutes) : 60;
    const checkTarget = target.prospective
      ? { ...target, prospective: { ...target.prospective, estimated_duration_minutes: duration } } : target;
    const { remove, graceRemove } = await evaluateAll({
      arrivalRoute, slots: original, target: checkTarget, durationMinutes: duration,
      conn: conn || require('../../models/db'), pick, deadline: startedAt + budgetMs, report, routeDays,
    });
    if (floorBlocks({ slots: original, remove, graceRemove, pick, today, floor })) {
      report.floorKept = true;
      return { slots: withoutIndices(original, graceRemove), report };
    }
    if (runMode !== 'on') return { slots: withoutIndices(original, graceRemove), report };
    return { slots: withoutIndices(original, remove, graceRemove), report };
  } catch (err) {
    report.error = err?.message || String(err);
    return { slots: dropUngraced(original), report };
  } finally {
    if (!report.skipped && runMode !== 'off') {
      try { logReport(report, startedAt); } catch { /* logging never breaks a picker */ }
    }
  }
}

/**
 * For a caller that counts openings (routes/booking.js `verifiedOnly`, the hourly route check's asks): why a check's
 * list still holds a slot that did not pass it, or null when none does. A check that filters nothing (shadow) holds the
 * picker's own list, so it is null too, as is a skipped one (no slots, arrival windows off, no target), which flags
 * nothing. Otherwise: the check's own error, its time budget, a route it could not load or score, a slot with no
 * technician, or the floor. `from` (YYYY-MM-DD): the first date the caller counts. A route that cannot be scored on an
 * earlier date (today's, while a stop is under way) says nothing about the dates it counts.
 */
function uncheckedReason(report, { from } = {}) {
  if (!report) return 'no_report';
  if (report.mode !== 'on') return null;
  if (report.error) return `error ${String(report.error).slice(0, 120)}`;
  if (report.timedOut) return 'timed_out';
  if (report.errors) return `errors=${report.errors}`;
  const unverified = from ? report.unverifiedDates.filter((date) => date >= from).length : report.keptUnverified;
  if (unverified) return `kept_unverified=${unverified}`;
  return report.floorKept ? 'floor_kept' : null;
}

module.exports = { customerRouteCheckMode, filterOfferedSlots, uncheckedReason, _internals: { defaultPick, floorEndDate, floorBlocks, DEFAULT_BUDGET_MS } };
