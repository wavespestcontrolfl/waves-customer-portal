/**
 * Shared 2-hour arrival windows + `home 6` nightly packing policy
 * (owner ruling 2026-11-29: "ok do your reccomendations", Phase 1).
 *
 * Single source of truth for all Phase 1 nightly seams behind
 * GATE_SHARED_ARRIVAL_WINDOWS ('off' | 'shadow' | 'true'):
 *   - Up to MAX_STOPS_PER_SHARED_HOUR (2) nearby physical stops may start in
 *     the same clock hour (sharing that 2-hour customer arrival window) when
 *     route simulation on the free GPS-fitted drive clock proves every stop
 *     arrives inside its 2-hour window with at least ARRIVAL_MARGIN_MIN (15)
 *     minutes of cushion.
 *   - Since 2026-12-24 ("ok do it") no automatic mover puts two CUSTOMERS in one hour (allSameCustomer); these rules
 *     decide whether a pair that is already there is legal.
 *   - Only standard <=60-min ungrouped stops may share an hour; longer jobs
 *     (>60 min booked span or planned work), grouped visits (visit_id),
 *     v2 combined allocations, live holds, unassigned rows, and booked
 *     interviews remain strictly exclusive.
 *   - Automatic nightly end-of-day cutoff (`home 6`):
 *       * Hired technicians (role !== 'admin', or any explicit shift) pack up
 *         to 6:00 PM ET (or shift end if earlier) AND must return to their
 *         start point / Bradenton office by that cutoff (returnAtMin <= returnByMin).
 *       * Admin (role === 'admin' with no explicit shift) packs up to 6:00 PM
 *         ET with no forced return-to-office cutoff (flexible late finish).
 *   - Zero Google API calls ($0/mo): uses RouteOptimizer.fallbackLegMetrics
 *     through route-reorder-window-fit.js simulateArrivalRoute only.
 *   - Fail closed: missing coordinates, missing times, or failed verification
 *     never authorize a shared arrival window.
 */
const RouteOptimizer = require('../route-optimizer');
const {
  currentOrder,
  effectiveWindowRange,
  simulateArrivalRoute,
  workDuration,
  isCoVisitPair,
  startCoVisitChain,
  advanceCoVisit,
} = require('../route-reorder-window-fit');
const { allocationKey } = require('./visit-capacity');
const { isHoldStop } = require('./travel-gap');
const { parseHHMM } = require('./window-rules');

const MAX_STOPS_PER_SHARED_HOUR = 2;
const ARRIVAL_MARGIN_MIN = 15;
const SHARED_WINDOW_MAX_WIDTH_MIN = 60;
// Owner 2026-12-19 ('build 4mi'): single nearby-pair limit for every shared
// arrival hour (~12-13 min road on 120d Bouncie GPS; blocks 5-18 mi cross-town pairs).
const MAX_SHARED_PAIR_STRAIGHT_MILES = 4.0;
// Owner 2026-12-19: automatic nightly packing allows at most 2 consecutive
// shared hours before requiring a solo or open breather hour. (Stop times
// follow the size of the home for every technician, owner 2026-12-25.)
const MAX_CONSECUTIVE_SHARED_HOURS = 2;
const PACK_CLOSE_MIN = 18 * 60;
const HOME_BY_SIX_MIN = 18 * 60;
const MAX_SHARED_PERMUTATIONS = 64;

/** Call-time gate mode reader; resilient to partial feature-gates mocks in unit tests. */
function sharedArrivalWindowsMode() {
  try {
    const gates = require('../../config/feature-gates');
    const mode = typeof gates.sharedArrivalWindowsMode === 'function' ? gates.sharedArrivalWindowsMode() : 'off';
    return mode === 'true' || mode === 'shadow' ? mode : 'off';
  } catch {
    return 'off';
  }
}

function sharedArrivalWindowsLive() {
  return sharedArrivalWindowsMode() === 'true';
}

function sharedArrivalWindowsShadow() {
  return sharedArrivalWindowsMode() === 'shadow';
}

/** Valid non-zero coordinate check (same guard as day-replan and day-quality). */
function hasUsableCoords(row) {
  if (!row || row.lat == null || row.lng == null) return false;
  const lat = Number(row.lat);
  const lng = Number(row.lng);
  return Number.isFinite(lat) && Number.isFinite(lng) && lat !== 0 && lng !== 0;
}

/** Unrounded straight-line miles between two stops, or null when either lacks usable coordinates. */
function sharedPairStraightMiles(stopA, stopB) {
  if (!hasUsableCoords(stopA) || !hasUsableCoords(stopB)) return null;
  return RouteOptimizer.haversine(Number(stopA.lat), Number(stopA.lng), Number(stopB.lat), Number(stopB.lng));
}

/** True when two stops have usable coordinates and lie within `maxMiles` straight-line miles (fail closed). */
function sharedPairWithinDistance(stopA, stopB, maxMiles = MAX_SHARED_PAIR_STRAIGHT_MILES) {
  if (maxMiles == null) return true;
  const miles = sharedPairStraightMiles(stopA, stopB);
  return miles != null && miles <= maxMiles;
}

/**
 * Single pure shared-arrival-window verifier shared by day-replan commit
 * (`verifyPostWriteSharedRoute`) and full-day-repack pre-check (`verifyPlannedDestRoute`).
 */
function verifyPlannedSharedDay({
  stops,
  origin,
  departureMin = 8 * 60,
  blockedIntervals = [],
  returnByMin = null,
  touchedHours = [],
} = {}) {
  const check = routeFitsSharedHour({
    stops,
    origin,
    departureMin,
    blockedIntervals,
    returnByMin,
    allowEqualHourPermutations: false,
  });
  if (!check.fits) return { ok: false, reason: check.reason || 'shared_route_failed', sharedHours: [] };
  const shared = check.sharedHours || [];
  const capBreached = shared.length > 0 && (touchedHours || []).some(
    (h) => shared.includes(h) && exceedsConsecutiveSharedHours(shared, MAX_CONSECUTIVE_SHARED_HOURS, h),
  );
  if (capBreached) return { ok: false, reason: 'consecutive_shared_hours_exceeded', sharedHours: shared };
  return { ok: true, reason: null, sharedHours: shared };
}

/**
 * True when `sharedHours` contains a contiguous run exceeding `maxConsecutive`.
 * When `targetHour` is provided, checks only the contiguous run containing `targetHour`
 * so a pre-existing manual stack elsewhere on the day does not block an unrelated clean pair.
 */
function exceedsConsecutiveSharedHours(sharedHours, maxConsecutive = MAX_CONSECUTIVE_SHARED_HOURS, targetHour = null) {
  if (!(maxConsecutive > 0) || !Array.isArray(sharedHours) || sharedHours.length <= maxConsecutive) return false;
  const set = new Set(sharedHours.filter((h) => Number.isInteger(h)));
  if (targetHour != null) {
    if (!set.has(targetHour)) return false;
    let run = 1;
    for (let h = targetHour - 1; set.has(h); h -= 1) run += 1;
    for (let h = targetHour + 1; set.has(h); h += 1) run += 1;
    return run > maxConsecutive;
  }
  const sorted = [...set].sort((a, b) => a - b);
  let run = 1;
  for (let i = 1; i < sorted.length; i += 1) {
    run = sorted[i] === sorted[i - 1] + 1 ? run + 1 : 1;
    if (run > maxConsecutive) return true;
  }
  return false;
}

/** Booked span in minutes for a stop/row: window_end - window_start, else estimate, else 60. */
function rowSlotWidthMin(row) {
  if (!row) return 60;
  if (Number.isFinite(Number(row.slotWidthMin)) && Number(row.slotWidthMin) > 0) {
    return Number(row.slotWidthMin);
  }
  const start = parseHHMM(row.window_start);
  const end = parseHHMM(row.window_end);
  if (start != null && end != null && end > start) return end - start;
  const est = Number(row.estimated_duration_minutes);
  return Number.isFinite(est) && est > 0 ? est : 60;
}

/** Whole clock hours a stop/row covers from startMin through startMin + widthMin. */
function coveredHours(startMin, widthMin) {
  const first = Math.floor(startMin / 60);
  const last = Math.max(first, Math.ceil(Math.max(startMin + widthMin, startMin + 1) / 60) - 1);
  const out = [];
  for (let h = first; h <= last; h += 1) out.push(h);
  return out;
}

/**
 * True when a stop or row is eligible to share its clock hour with one other
 * nearby stop (standard <=60 min ungrouped work). Long jobs (>60m), grouped
 * visits, v2 allocations, live holds, and interviews stay strictly exclusive.
 */
function canShareHour(stopOrRow) {
  if (!stopOrRow || stopOrRow.shareable === false) return false;
  if (stopOrRow._interview === true || stopOrRow.kind === 'interview') return false;
  if (stopOrRow.visit_id != null) return false;
  if (allocationKey(stopOrRow)) return false;
  if (isHoldStop(stopOrRow)) return false;
  const width = rowSlotWidthMin(stopOrRow);
  if (!Number.isFinite(width) || width <= 0 || width > SHARED_WINDOW_MAX_WIDTH_MIN) return false;
  const work = stopOrRow.workMin != null ? Number(stopOrRow.workMin) : workDuration(stopOrRow);
  if (!Number.isFinite(work) || work <= 0 || work > SHARED_WINDOW_MAX_WIDTH_MIN) return false;
  return true;
}

/**
 * Nightly automatic packing cutoff policy (`home 6`, owner 2026-11-29).
 * Distinguishes admin (role === 'admin' with no explicit shift -> flexible
 * late finish, no return-to-office cap) from hired technicians (role !== 'admin'
 * or any explicit shift -> back at office/start point by 6:00 PM or shift end).
 * Unknown role fails closed to hired-tech safety.
 */
function packingPolicyForTech({ role = null, shift = null } = {}) {
  if (shift && Number.isFinite(shift.endMin)) {
    const closeMin = Math.min(PACK_CLOSE_MIN, shift.endMin);
    return {
      maxPerHour: MAX_STOPS_PER_SHARED_HOUR,
      closeMin,
      returnByMin: closeMin,
      homeBySixEnforced: true,
    };
  }
  const isAdmin = String(role || '').trim().toLowerCase() === 'admin';
  if (isAdmin) {
    return {
      maxPerHour: MAX_STOPS_PER_SHARED_HOUR,
      closeMin: PACK_CLOSE_MIN,
      returnByMin: null,
      homeBySixEnforced: false,
    };
  }
  return {
    maxPerHour: MAX_STOPS_PER_SHARED_HOUR,
    closeMin: PACK_CLOSE_MIN,
    returnByMin: HOME_BY_SIX_MIN,
    homeBySixEnforced: true,
  };
}

/**
 * True when an overlapping row is a HARD conflict that can NEVER be cleared as
 * a same-tech shared arrival window (booked interview, unassigned visit, other
 * technician's visit, unbooked live hold, or grouped/combined visit).
 */
function isHardConflictRow(row, techId) {
  if (!row || techId == null) return true;
  if (row._interview === true || row.kind === 'interview') return true;
  if (row.technician_id == null || String(row.technician_id) !== String(techId)) return true;
  if (isHoldStop(row)) return true;
  if (row.visit_id != null || allocationKey(row)) return true;
  return false;
}

/**
 * ONE CUSTOMER PER HOUR (owner 2026-12-24, "ok do it": "the night scheduler goes back to one customer per hour"). An
 * automatic mover may put a visit in an hour other visits hold only when they are the SAME customer's (two homes close
 * together). A pair already in one hour stays legal: the rules above still judge it, so no day is forced to change.
 */
function allSameCustomer(rows, customerId) {
  return customerId != null && rows.every((r) => r.customer_id != null && String(r.customer_id) === String(customerId));
}

/**
 * True when `row` is an active same-technician, same-customer, same-premise,
 * ungrouped co-visit partner starting at the exact same arrival start minute
 * as `candidateStop` (owner ruling 2026-12-01: same-start-hour co-visit
 * pairing, including >60m combinations like Rodent Exclusion + Lawn Care).
 */
function isSamePremiseSameHourPartner(candidateStop, row, techId) {
  if (!candidateStop || !row || techId == null) return false;
  if (isHardConflictRow(row, techId)) return false;
  if (candidateStop.visit_id != null || allocationKey(candidateStop) || isHoldStop(candidateStop)) return false;
  if (!candidateStop.customer_id || String(row.customer_id || '') !== String(candidateStop.customer_id)) return false;
  const candStart = parseHHMM(candidateStop.window_start);
  const rowStart = parseHHMM(row.window_start);
  if (candStart == null || rowStart == null || candStart !== rowStart || candStart % 60 !== 0) return false;
  const { samePlace } = require('../auto-dispatch/current-conflict');
  if (!samePlace(row, candidateStop)) return false;
  return isCoVisitPair(effectiveWindowRange, row, candidateStop);
}

/** Group ordered rows into physical stops (visit_id, allocationKey, or adjacent co-visit chain). */
function collapsePhysicalStops(orderedRows) {
  const groups = [];
  const byKey = new Map();
  for (const row of orderedRows) {
    const key = row.visit_id != null ? `visit:${row.visit_id}` : (allocationKey(row) ? `alloc:${allocationKey(row)}` : null);
    if (key) {
      if (byKey.has(key)) {
        byKey.get(key).rows.push(row);
      } else {
        const g = { rows: [row], grouped: true };
        byKey.set(key, g);
        groups.push(g);
      }
      continue;
    }
    const prev = groups.at(-1);
    if (prev && !prev.grouped && isCoVisitPair(effectiveWindowRange, prev.rows.at(-1), row)) {
      prev.rows.push(row);
    } else {
      groups.push({ rows: [row], grouped: false });
    }
  }
  return groups.map(summarizePhysicalStop);
}

function groupOccupiedHours(rows, startMin, grouped) {
  const hourSet = new Set();
  let summedSpan = 0;
  for (const r of rows) {
    const start = parseHHMM(r.window_start);
    const width = rowSlotWidthMin(r);
    summedSpan += width;
    if (start == null) continue;
    for (const h of coveredHours(start, width)) hourSet.add(h);
  }
  // A grouped/combined visit (visit_id or v2 allocation) also occupies the summed
  // span of its members from its anchor, so stacked-start groups stay exclusive too.
  if (grouped && startMin != null && summedSpan > 0) {
    for (const h of coveredHours(startMin, summedSpan)) hourSet.add(h);
  }
  return [...hourSet].sort((a, b) => a - b);
}

function summarizePhysicalStop(group) {
  const lead = group.rows[0];
  const starts = group.rows.map((r) => parseHHMM(r.window_start)).filter((v) => v != null);
  const startMin = starts.length ? Math.min(...starts) : null;
  const widthMin = Math.max(...group.rows.map((r) => rowSlotWidthMin(r)));
  let workMin;
  if (group.rows.length === 1) {
    workMin = workDuration(lead);
  } else {
    let chain = { clock: 0, arrivalMin: 0, ...startCoVisitChain(group.rows[0]) };
    for (const r of group.rows.slice(1)) chain = advanceCoVisit(chain, r);
    workMin = chain.coMerged;
  }
  const shareable = !group.grouped
    && startMin != null
    && startMin % 60 === 0
    && widthMin <= SHARED_WINDOW_MAX_WIDTH_MIN
    && workMin <= SHARED_WINDOW_MAX_WIDTH_MIN
    && group.rows.every((r) => !isHoldStop(r) && !r._interview && r.kind !== 'interview');
  return {
    lead,
    rows: group.rows,
    startMin,
    widthMin,
    workMin,
    hours: groupOccupiedHours(group.rows, startMin, group.grouped),
    shareable,
  };
}

function allStopsWithinPairDistance(list, maxPairMiles) {
  if (maxPairMiles == null) return true;
  for (let i = 0; i < list.length; i += 1) {
    for (let j = i + 1; j < list.length; j += 1) {
      if (!sharedPairWithinDistance(list[i].lead, list[j].lead, maxPairMiles)) return false;
    }
  }
  return true;
}

/** Validate per-hour physical stop caps, exclusive-stop rules, and pairwise distance across a day. */
function checkSharedHourOccupancy(physicalStops, {
  maxPerHour = MAX_STOPS_PER_SHARED_HOUR,
  maxPairMiles = MAX_SHARED_PAIR_STRAIGHT_MILES,
} = {}) {
  const byHour = new Map();
  for (const ps of physicalStops) {
    for (const h of ps.hours) {
      if (!byHour.has(h)) byHour.set(h, []);
      byHour.get(h).push(ps);
    }
  }
  const sharedHours = [];
  const invalidHours = new Map();
  for (const [hour, list] of byHour.entries()) {
    if (list.length <= 1) continue;
    const reason = hourViolationReason(list, maxPerHour, maxPairMiles);
    if (reason) invalidHours.set(hour, reason);
    else sharedHours.push(hour);
  }
  sharedHours.sort((a, b) => a - b);
  if (invalidHours.size > 0) {
    const firstEntry = [...invalidHours.entries()].sort((a, b) => a[0] - b[0])[0];
    return { ok: false, reason: firstEntry[1], hour: firstEntry[0], sharedHours, invalidHours };
  }
  return { ok: true, reason: null, hour: null, sharedHours, invalidHours };
}

function hourViolationReason(list, maxPerHour, maxPairMiles = MAX_SHARED_PAIR_STRAIGHT_MILES) {
  if (list.length > maxPerHour) return 'shared_hour_cap_exceeded';
  if (list.some((ps) => !ps.shareable)) return 'exclusive_stop_overlap';
  const firstStart = list[0].startMin;
  if (list.some((ps) => ps.startMin !== firstStart)) return 'non_aligned_overlap';
  if (maxPairMiles != null && list.some((ps) => !hasUsableCoords(ps.lead))) return 'missing_coordinates';
  if (!allStopsWithinPairDistance(list, maxPairMiles)) return 'shared_pair_too_far';
  return null;
}

/** True when every simulated arrival stays inside its 2-hour window with `marginMin` cushion. */
function arrivalsKeepMargin(sim, seq, marginMin = ARRIVAL_MARGIN_MIN) {
  if (!sim || !Array.isArray(sim.arrivals) || sim.arrivals.length !== seq.length) return false;
  return sim.arrivals.every((a, i) => {
    const range = effectiveWindowRange(seq[i]);
    if (!range) return true;
    return Number.isFinite(a.arrivalMin) && a.arrivalMin <= range.endMin - marginMin;
  });
}

function physicalStopHasId(ps, idKey) {
  return ps.rows.some((r) => String(r.id) === idKey);
}

/** Generate up to MAX_SHARED_PERMUTATIONS sequences by swapping pairs of equal-start physical stops. */
function candidateSequences(physicalStops, allowEqualHourPermutations, preserveExistingCandidateId = null) {
  const base = physicalStops.flatMap((ps) => ps.rows);
  if (!allowEqualHourPermutations) return [base];
  const candKey = preserveExistingCandidateId != null ? String(preserveExistingCandidateId) : null;
  const swapIndexes = [];
  for (let i = 0; i < physicalStops.length - 1; i += 1) {
    if (physicalStops[i].startMin != null && physicalStops[i].startMin === physicalStops[i + 1].startMin) {
      if (candKey == null || physicalStopHasId(physicalStops[i], candKey) || physicalStopHasId(physicalStops[i + 1], candKey)) {
        swapIndexes.push(i);
      }
      i += 1;
    }
  }
  if (!swapIndexes.length) return [base];
  const seqs = [];
  const limit = Math.min(MAX_SHARED_PERMUTATIONS, 1 << Math.min(swapIndexes.length, 6));
  for (let mask = 0; mask < limit; mask += 1) {
    const list = physicalStops.slice();
    for (let bit = 0; bit < swapIndexes.length; bit += 1) {
      if ((mask & (1 << bit)) !== 0) {
        const idx = swapIndexes[bit];
        [list[idx], list[idx + 1]] = [list[idx + 1], list[idx]];
      }
    }
    seqs.push(list.flatMap((ps) => ps.rows));
  }
  return seqs;
}

function evaluateSharedSequence(seq, { origin, departureMin, marginMin, blockedIntervals, returnByMin }) {
  const hasLocated = (blockedIntervals || []).some((b) => b && b.lat != null && b.lng != null);
  const sim = simulateArrivalRoute(RouteOptimizer, effectiveWindowRange, seq, {
    startMin: departureMin, origin, end: origin, reportLate: !hasLocated, blockedIntervals,
  });
  if (!sim) return { ok: false, reason: 'simulation_failed' };
  if (!arrivalsKeepMargin(sim, seq, marginMin)) return { ok: false, reason: 'arrival_margin_exceeded' };
  if ((sim.locatedBlockArrivals || []).some((b) => b.lateMinutes > 0)) return { ok: false, reason: 'located_block_late' };
  if (returnByMin != null && sim.returnAtMin > returnByMin) return { ok: false, reason: 'past_return_cutoff' };
  return { ok: true, sim, seq };
}

/**
 * Order stops for simulation. Already-booked routes use exact `currentOrder(stops)`.
 * When inserting a new/moved candidate (`candidateId` set, for writers that persist
 * the resulting `route_order`), keep existing stops in `currentOrder` and insert the
 * candidate at its proposed chronological hour (right after any existing stop at the
 * same or earlier hour) so it sits adjacent to its shared-hour partner rather than
 * at the end of a numbered day.
 */
function orderStopsForSharedCheck(stops, candidateId = null) {
  if (candidateId == null) return currentOrder(stops);
  const candKey = String(candidateId);
  const candidate = stops.find((s) => String(s.id) === candKey);
  if (!candidate) return currentOrder(stops);
  const existing = currentOrder(stops.filter((s) => String(s.id) !== candKey));
  const candStart = parseHHMM(candidate.window_start);
  if (candStart == null) return [...existing, candidate];
  let insertAt = 0;
  let coVisitAt = -1;
  for (let i = 0; i < existing.length; i += 1) {
    const sStart = parseHHMM(existing[i].window_start);
    if (sStart != null && sStart <= candStart) insertAt = i + 1;
    if (!allocationKey(existing[i]) && !allocationKey(candidate)
      && isCoVisitPair(effectiveWindowRange, existing[i], candidate)) {
      coVisitAt = i + 1;
    }
  }
  const at = coVisitAt >= 0 ? coVisitAt : insertAt;
  return [...existing.slice(0, at), candidate, ...existing.slice(at)];
}

/**
 * Certify that a technician-day's stops satisfy every Phase 1 shared-window
 * invariant under the free GPS-fitted drive clock (zero Google calls).
 */
function routeFitsSharedHour(opts) {
  const cfg = opts || {};
  const stops = cfg.stops;
  if (!Array.isArray(stops) || stops.length === 0) return { fits: false, reason: 'no_stops' };
  const precheck = precheckStopsForSharedRoute(stops);
  if (precheck) return { fits: false, reason: precheck };
  const physical = collapsePhysicalStops(orderStopsForSharedCheck(stops, cfg.candidateId ?? null));
  const occ = checkSharedHourOccupancy(physical, {
    maxPerHour: cfg.maxPerHour ?? MAX_STOPS_PER_SHARED_HOUR,
    maxPairMiles: cfg.maxPairMiles !== undefined ? cfg.maxPairMiles : MAX_SHARED_PAIR_STRAIGHT_MILES,
  });
  if (!occ.ok) return { fits: false, reason: occ.reason, hour: occ.hour };
  if (cfg.maxConsecutiveSharedHours != null
    && exceedsConsecutiveSharedHours(occ.sharedHours, cfg.maxConsecutiveSharedHours, cfg.targetHour ?? null)) {
    return { fits: false, reason: 'consecutive_shared_hours_exceeded', hour: cfg.targetHour ?? null };
  }
  return pickBestSharedSequence(physical, occ.sharedHours, cfg);
}

function pickBestSharedSequence(physical, sharedHours, cfg) {
  const simOpts = {
    origin: cfg.origin ?? RouteOptimizer.HQ,
    departureMin: cfg.departureMin ?? 8 * 60,
    marginMin: cfg.marginMin ?? ARRIVAL_MARGIN_MIN,
    blockedIntervals: cfg.blockedIntervals ?? [],
    returnByMin: cfg.returnByMin ?? null,
  };
  let best = null;
  let lastFail = 'arrival_margin_exceeded';
  const preserveCandId = cfg.preserveExistingOrder === true ? (cfg.candidateId ?? null) : null;
  for (const seq of candidateSequences(physical, cfg.allowEqualHourPermutations === true, preserveCandId)) {
    const verdict = evaluateSharedSequence(seq, simOpts);
    if (!verdict.ok) { lastFail = verdict.reason; continue; }
    if (!best || verdict.sim.travelMin < best.sim.travelMin) best = verdict;
  }
  if (!best) return { fits: false, reason: lastFail };
  return {
    fits: true,
    reason: null,
    sim: best.sim,
    order: best.seq.map((s) => s.id),
    sharedHours,
    returnAtMin: best.sim.returnAtMin,
  };
}

function precheckStopsForSharedRoute(stops) {
  for (const s of stops) {
    if (!s || parseHHMM(s.window_start) == null) return 'untimed_stop';
    if (!hasUsableCoords(s)) return 'missing_coordinates';
    if (s._interview === true || s.kind === 'interview') return 'interview_overlap';
    if (isHoldStop(s)) return 'live_hold_overlap';
  }
  return null;
}

/**
 * Filter day-quality.js doubleBookedPairs: suppress a pair ONLY when that
 * pair's hour is a valid nearby shared arrival window (<=2 shareable physical
 * stops, aligned on HH:00, <=4.0 mi straight-line). Late arrivals are reported
 * separately so an unrelated afternoon delay never triggers false morning
 * double-booking cards.
 */
function filterVerifiedDoubleBookedPairs({
  pairs,
  stops,
  maxPerHour = MAX_STOPS_PER_SHARED_HOUR,
  maxPairMiles = MAX_SHARED_PAIR_STRAIGHT_MILES,
} = {}) {
  if (!Array.isArray(pairs) || pairs.length === 0) return pairs || [];
  const ordered = currentOrder(stops || []);
  // Per-hour Bad Pair check (owner 2026-12-19): valid nearby shared pairs
  // (<=2 shareable stops, aligned, <=4.0 mi) are NOT double-bookings even when
  // another hour on the day is overbooked or runs late (day-quality reports late
  // arrivals separately).
  const physical = collapsePhysicalStops(ordered);
  const occ = checkSharedHourOccupancy(physical, { maxPerHour, maxPairMiles });
  const verifiedHours = new Set(occ.sharedHours);
  const stopById = new Map(ordered.map((s) => [String(s.id), s]));
  return pairs.filter((pair) => !pairIsVerifiedShared(pair, stopById, verifiedHours));
}

/**
 * Whole-day forward route pass to flag stops projected past their 2-hour customer
 * arrival window (`lateMinutes > 0`). Kept separate from per-hour Bad Pair checks
 * so nearby valid pairs never trigger false double-booking alarms while real
 * downstream lateness stays visible.
 */
function isSimulatableRouteStop(s) {
  return Boolean(s && parseHHMM(s.window_start) != null && hasUsableCoords(s)
    && s._interview !== true && s.kind !== 'interview' && !isHoldStop(s));
}

function findProjectedLateStops(stops, opts) {
  const cfg = opts || {};
  const ordered = currentOrder(stops || []).filter(isSimulatableRouteStop);
  if (!ordered.length) return [];
  const origin = cfg.origin || RouteOptimizer.HQ;
  const sim = simulateArrivalRoute(RouteOptimizer, effectiveWindowRange, ordered, {
    startMin: cfg.departureMin ?? 8 * 60, origin, end: origin, reportLate: true, blockedIntervals: cfg.blockedIntervals || [],
  });
  if (!sim || !Array.isArray(sim.arrivals) || sim.arrivals.length !== ordered.length) return [];
  return ordered.reduce((late, stop, i) => {
    const range = effectiveWindowRange(stop);
    const arr = sim.arrivals[i]?.arrivalMin;
    const lateMinutes = range && Number.isFinite(arr) ? Math.round(arr - range.endMin) : 0;
    if (lateMinutes > 0) {
      late.push({ id: stop.id, customerName: stop.customer_name || null, windowStart: stop.window_start, lateMinutes });
    }
    return late;
  }, []);
}

function pairIsVerifiedShared(pair, stopById, verifiedHours) {
  const members = (pair.ids || []).map((id) => stopById.get(String(id))).filter(Boolean);
  if (members.length < 2) return false;
  const starts = members.map((s) => parseHHMM(s.window_start));
  if (starts.some((v) => v == null || v % 60 !== 0)) return false;
  const hour = starts[0] / 60;
  if (starts.some((v) => v !== starts[0])) return false;
  if (!verifiedHours.has(hour)) return false;
  return members.every((s) => canShareHour(s));
}

async function loadLiveShiftForTechDay(conn, techId, dateStr, preloadedShift) {
  if (preloadedShift !== undefined) return preloadedShift;
  const { loadTechShifts } = require('../technician-eligibility');
  const shiftOf = await loadTechShifts(conn, { technicianIds: [techId] });
  return shiftOf(techId, dateStr);
}

async function loadTechDayMeta(conn, { techId, dateStr, shift, loadShift }) {
  const { loadTechStartPoints } = require('./tech-start-point');
  const { dayDepartureMinutes } = require('./departure-time');
  const { loadTechRampMinutes } = require('./tech-ramp');
  const { excludeNonBlockingScheduleBlocks, isNonBlockingScheduleBlock } = require('./day-blocks');
  const reads = [
    () => loadTechStartPoints(conn, [techId]).catch(() => new Map()),
    () => dayDepartureMinutes(conn).catch(() => 8 * 60),
    () => excludeNonBlockingScheduleBlocks(conn('tech_schedule_blocks').where({ date: dateStr }))
      .where((q) => q.where('technician_id', techId).orWhereNull('technician_id'))
      .select('start_time', 'end_time', 'block_type')
      .then((rows) => (Array.isArray(rows) ? rows.filter((r) => !isNonBlockingScheduleBlock(r)) : []))
      .catch(() => []),
    () => conn('technicians').where({ id: techId }).first('role').catch(() => null),
    () => (loadShift ? loadLiveShiftForTechDay(conn, techId, dateStr, shift) : Promise.resolve(shift ?? null)),
    () => loadTechRampMinutes(conn, techId).catch(() => 0),
  ];
  // Inside a Knex transaction, avoid overlapping queries / nested savepoints on one pg.Client.
  if (conn && conn.isTransaction) {
    const out = [];
    for (const run of reads) out.push(await run());
    return out;
  }
  return Promise.all(reads.map((run) => run()));
}

/**
 * Load one technician's live timed day stops, home point, departure time,
 * schedule blocks, role, and live shift for transactional/conflict checks.
 */
async function loadTechDayForSharedCheck(conn, { dateStr, techId, excludeStatuses, shift = undefined, loadShift = false, candidateStop = null }) {
  const { dayStopsQuery, guardedCoordSelects } = require('./day-stops');
  const { homeFromMap } = require('./tech-start-point');
  const { bookedVisitOrLiveHold } = require('./reservation-occupancy');
  const { NOT_A_ROUTE_STOP_STATUSES } = require('../stops-ahead');
  const statuses = excludeStatuses || [...NOT_A_ROUTE_STOP_STATUSES, 'completed'];
  const stops = await dayStopsQuery(conn, {
    dateStr,
    technicianId: techId,
    excludeStatuses: statuses,
    select: [
      'scheduled_services.id', 'scheduled_services.technician_id', 'scheduled_services.customer_id',
      'scheduled_services.property_id', 'scheduled_services.visit_id', 'scheduled_services.route_order',
      'scheduled_services.source_estimate_id', 'scheduled_services.recurring_parent_id', 'scheduled_services.scheduled_date',
      'scheduled_services.created_at', 'scheduled_services.status', 'scheduled_services.service_type',
      'scheduled_services.is_recurring', 'scheduled_services.is_callback', 'scheduled_services.followup_included', 'scheduled_services.notes',
      'scheduled_services.window_start', 'scheduled_services.window_end', 'scheduled_services.time_window',
      'scheduled_services.estimated_duration_minutes', 'scheduled_services.reservation_expires_at',
      'scheduled_services.reservation_service_mix', 'scheduled_services.reservation_policy_version',
      'scheduled_services.service_address_line1', 'scheduled_services.service_address_line2',
      'scheduled_services.service_address_city', 'scheduled_services.service_address_zip',
      'customers.address_line1 as customer_address_line1', 'customers.address_line2 as customer_address_line2',
      'customers.city as customer_city', 'customers.state as customer_state', 'customers.zip as customer_zip',
      ...guardedCoordSelects(conn),
    ],
  }).where(bookedVisitOrLiveHold);
  // The visit being tried is sized for the day and technician it is tried on.
  const candidate = candidateStop && { ...candidateStop, scheduled_date: dateStr, technician_id: techId };
  await require('../property-sizing-sync').attachPropertySizing(conn, [...(stops || []), candidate].filter(Boolean));

  const [techHomes, departureMin, blockRows, techRow, resolvedShift, rampExtraMinutes] = await loadTechDayMeta(
    conn,
    { techId, dateStr, shift, loadShift },
  );
  const blockedIntervals = (blockRows || [])
    .map((b) => ({ startMin: parseHHMM(b.start_time), endMin: parseHHMM(b.end_time) }))
    .filter((b) => Number.isFinite(b.startMin) && Number.isFinite(b.endMin) && b.endMin > b.startMin);
  const annotatedStops = (stops || []).map((s) => (
    rampExtraMinutes > 0 && s && s.ramp_extra_minutes == null
      ? { ...s, ramp_extra_minutes: rampExtraMinutes }
      : s
  ));
  return {
    stops: annotatedStops,
    candidate,
    origin: homeFromMap(techHomes, techId),
    departureMin,
    blockedIntervals,
    role: techRow?.role || null,
    shift: resolvedShift,
    rampExtraMinutes,
  };
}

function attachRampIfMissing(stop, rampExtraMinutes) {
  if (stop && rampExtraMinutes && stop.ramp_extra_minutes == null) {
    return { ...stop, ramp_extra_minutes: rampExtraMinutes };
  }
  return stop;
}

/**
 * Per-hour Bad Pair verification for one clock hour on a technician's day
 * (owner 2026-12-19). Isolates clean nearby shared hours (<=2 shareable stops,
 * aligned on HH:00, <=4.0 mi straight-line) from unrelated overbooked or late
 * hours elsewhere on the same day. Fails closed on missing coords or read error.
 */
async function verifyTechDaySharedHour(conn, {
  dateStr,
  techId,
  hour,
  maxPerHour = MAX_STOPS_PER_SHARED_HOUR,
  maxPairMiles = MAX_SHARED_PAIR_STRAIGHT_MILES,
  excludeStatuses = null,
} = {}) {
  if (!conn || !dateStr || !techId || !Number.isInteger(hour)) {
    return { ok: false, reason: 'missing_context' };
  }
  try {
    const day = await loadTechDayForSharedCheck(conn, { dateStr, techId, excludeStatuses });
    const ordered = currentOrder(day.stops || []);
    const physical = collapsePhysicalStops(ordered);
    const occ = checkSharedHourOccupancy(physical, { maxPerHour, maxPairMiles });
    if (occ.invalidHours.has(hour)) {
      return { ok: false, reason: occ.invalidHours.get(hour), hour };
    }
    if (!occ.sharedHours.includes(hour)) {
      const inHour = physical.filter((ps) => ps.hours.includes(hour));
      if (inHour.length <= 1) return { ok: true, reason: null, hour };
      return { ok: false, reason: 'not_shared_hour', hour };
    }
    return { ok: true, reason: null, hour };
  } catch {
    return { ok: false, reason: 'verification_error', hour };
  }
}

/**
 * End-to-end DB-backed verification of one technician's day (optionally with an
 * in-memory candidate stop added or an existing stop replaced at its new slot).
 * Fails closed ({ fits: false }) on any missing coordinate, untimed stop, or
 * read error (including an unreadable shift when GATE_TECH_SHIFT_HOURS is on).
 */
async function verifyTechDaySharedHours(conn, opts) {
  const cfg = opts || {};
  if (!conn || !cfg.dateStr || !cfg.techId) return { fits: false, reason: 'missing_context' };
  try {
    const day = await loadTechDayForSharedCheck(conn, {
      dateStr: cfg.dateStr,
      techId: cfg.techId,
      excludeStatuses: cfg.excludeStatuses ?? null,
      shift: cfg.shift,
      loadShift: cfg.enforceReturnBySix === true,
      candidateStop: cfg.candidateStop,
    });
    const excluded = new Set((cfg.excludeServiceIds || []).map(String));
    if (cfg.replaceServiceId != null) excluded.add(String(cfg.replaceServiceId));
    const combined = day.stops.filter((s) => !excluded.has(String(s.id)));
    if (day.candidate) combined.push(attachRampIfMissing(day.candidate, day.rampExtraMinutes));
    const policy = cfg.enforceReturnBySix === true ? packingPolicyForTech({ role: day.role, shift: day.shift }) : null;
    return routeFitsSharedHour({
      stops: combined,
      origin: day.origin,
      departureMin: day.departureMin,
      blockedIntervals: day.blockedIntervals,
      returnByMin: policy ? policy.returnByMin : null,
      allowEqualHourPermutations: cfg.allowEqualHourPermutations === true,
      maxPairMiles: cfg.maxPairMiles !== undefined ? cfg.maxPairMiles : MAX_SHARED_PAIR_STRAIGHT_MILES,
      maxConsecutiveSharedHours: cfg.maxConsecutiveSharedHours ?? null,
      targetHour: cfg.targetHour ?? null,
      candidateId: cfg.candidateId ?? null,
    });
  } catch {
    return { fits: false, reason: 'verification_error' };
  }
}

/**
 * Transactional DB-backed verification for a same-premise, same-start-hour
 * co-visit placement (owner 2026-12-01). Unlike standard shared-arrival-window
 * pairing (<=60m across different homes), same-premise co-visits may combine
 * longer services (e.g. 120m Rodent Exclusion + 30m Lawn Care) even while
 * GATE_SHARED_ARRIVAL_WINDOWS is shadow/off, PROVIDED:
 *   1) Every clashing stop on the target span is an active same-tech,
 *      same-customer, same-premise ungrouped partner at the exact same
 *      window_start (zero unrelated overlaps, holds, interviews, or visit groups).
 *   2) Full route simulation over combined on-site work minutes keeps every
 *      stop's 2-hour arrival promise with >=15m margin, respects schedule
 *      blocks, and respects the technician's role/shift return-by cutoff.
 */
function allClashesAreCoVisitPartners(clashIds, byId, candidateStop, techId) {
  for (const id of clashIds) {
    const partner = byId.get(String(id));
    if (!partner || !isSamePremiseSameHourPartner(candidateStop, partner, techId)) return false;
  }
  return true;
}

function coVisitSpillsIntoBlock(verdict, candidateId, blockedIntervals) {
  if (!verdict?.fits || !Array.isArray(blockedIntervals) || !blockedIntervals.length) return false;
  const idx = Array.isArray(verdict.order) ? verdict.order.findIndex((id) => String(id) === String(candidateId)) : -1;
  const arr = idx >= 0 && verdict.sim?.arrivals?.[idx];
  if (!arr || !Number.isFinite(arr.arrivalMin) || !Number.isFinite(arr.departureMin)) return false;
  return blockedIntervals.some((b) => arr.arrivalMin < b.endMin && arr.departureMin > b.startMin);
}

function validateCoVisitVerifyArgs({ conn, dateStr, techId, candidateStop, clashIds }) {
  if (!conn || !dateStr || !techId || !candidateStop) return 'missing_context';
  if (!hasUsableCoords(candidateStop)) return 'missing_coordinates';
  if (!Array.isArray(clashIds) || !clashIds.length) return 'no_partner_clash';
  return null;
}

function runCoVisitRouteCheck({
  liveStops, normalizedCand, day, enforceReturnBySix, candidateId,
}) {
  const policy = enforceReturnBySix ? packingPolicyForTech({ role: day.role, shift: day.shift }) : null;
  const sharedLive = sharedArrivalWindowsLive();
  const targetId = candidateId ?? normalizedCand.id;
  const verdict = routeFitsSharedHour({
    stops: [...liveStops, normalizedCand],
    origin: day.origin,
    departureMin: day.departureMin,
    blockedIntervals: day.blockedIntervals,
    returnByMin: policy ? policy.returnByMin : null,
    maxPerHour: sharedLive ? MAX_STOPS_PER_SHARED_HOUR : 1,
    allowEqualHourPermutations: sharedLive,
    candidateId: targetId,
  });
  if (coVisitSpillsIntoBlock(verdict, targetId, day.blockedIntervals)) {
    return { fits: false, reason: 'blocked_interval_overlap' };
  }
  return verdict;
}

async function verifyTechDayCoVisitSameHour(conn, {
  dateStr,
  techId,
  candidateStop = null,
  candidateId = null,
  replaceServiceId = null,
  excludeServiceIds = [],
  clashIds = [],
  excludeStatuses = null,
  enforceReturnBySix = true,
  shift = undefined,
} = {}) {
  const badArg = validateCoVisitVerifyArgs({ conn, dateStr, techId, candidateStop, clashIds });
  if (badArg) return { fits: false, reason: badArg };
  try {
    const day = await loadTechDayForSharedCheck(conn, {
      dateStr, techId, excludeStatuses, shift, loadShift: enforceReturnBySix, candidateStop,
    });
    const excluded = new Set((excludeServiceIds || []).map(String));
    if (replaceServiceId != null) excluded.add(String(replaceServiceId));
    const liveStops = day.stops.filter((s) => !excluded.has(String(s.id)));
    const byId = new Map(liveStops.map((s) => [String(s.id), s]));
    const normalizedCand = attachRampIfMissing({
      ...day.candidate,
      visit_id: candidateStop.visit_id ?? null,
      service_address_line1: candidateStop.service_address_line1 ?? null,
    }, day.rampExtraMinutes);
    if (!allClashesAreCoVisitPartners(clashIds, byId, normalizedCand, techId)) {
      return { fits: false, reason: 'non_covisit_clash' };
    }
    return runCoVisitRouteCheck({ liveStops, normalizedCand, day, enforceReturnBySix, candidateId });
  } catch {
    return { fits: false, reason: 'verification_error' };
  }
}

/**
 * Resolve divergence-guarded coordinates AND effective premise columns for one
 * scheduled service (independent of GATE_SLOT_TRAVEL_GAP). Premise columns let
 * rebooker shared-hour checks match unstamped same-house co-visits identically
 * to candidate-slots.js. Returns { lat, lng, ...premise } or null when unusable.
 */
async function loadServiceCoordsForSharedCheck(conn, serviceId) {
  if (!conn || !serviceId) return null;
  try {
    const { guardedCoordSelects } = require('./day-stops');
    const row = await conn('scheduled_services')
      .leftJoin('customers', 'scheduled_services.customer_id', 'customers.id')
      .where('scheduled_services.id', serviceId)
      .first(
        ...guardedCoordSelects(conn),
        'scheduled_services.service_address_line1',
        'scheduled_services.service_address_line2',
        'scheduled_services.service_address_city',
        'scheduled_services.service_address_zip',
        'customers.address_line1 as customer_address_line1',
        'customers.address_line2 as customer_address_line2',
        'customers.city as customer_city',
        'customers.state as customer_state',
        'customers.zip as customer_zip',
      );
    if (!hasUsableCoords(row)) return null;
    return {
      lat: Number(row.lat),
      lng: Number(row.lng),
      service_address_line1: row.service_address_line1 ?? null,
      service_address_line2: row.service_address_line2 ?? null,
      service_address_city: row.service_address_city ?? null,
      service_address_zip: row.service_address_zip ?? null,
      customer_address_line1: row.customer_address_line1 ?? null,
      customer_address_line2: row.customer_address_line2 ?? null,
      customer_city: row.customer_city ?? null,
      customer_state: row.customer_state ?? null,
      customer_zip: row.customer_zip ?? null,
    };
  } catch {
    return null;
  }
}

/**
 * Verify a non-overlapping automatic placement obeys the technician's role/shift
 * return-by cutoff (`home 6` or earlier shift end). Admin with no explicit shift
 * has no return cutoff and passes immediately; hired technicians and shifted
 * technicians must prove simulated `returnAtMin <= returnByMin` (fail closed).
 */
async function verifyNonOverlappingReturnCutoff(conn, {
  dateStr,
  techId,
  candidateStop,
  serviceId,
  excludeServiceIds = [],
  shift = undefined,
} = {}) {
  if (!conn || !dateStr || !techId || !candidateStop) return { fits: false, reason: 'missing_context' };
  try {
    const day = await loadTechDayForSharedCheck(conn, {
      dateStr, techId, shift, loadShift: true, candidateStop,
    });
    const policy = packingPolicyForTech({ role: day.role, shift: day.shift });
    if (policy.returnByMin == null) return { fits: true, reason: null };
    const endMin = parseHHMM(candidateStop.window_end)
      ?? ((parseHHMM(candidateStop.window_start) ?? 0) + rowSlotWidthMin(candidateStop));
    // Only gate placements that enter the newly unlocked >17:00 window or the final hour of an explicit shift.
    const cutoffGateStart = day.shift ? Math.min(17 * 60, policy.returnByMin - 60) : 17 * 60;
    if (endMin <= cutoffGateStart) return { fits: true, reason: null };
    const excluded = new Set((excludeServiceIds || []).map(String));
    if (serviceId != null) excluded.add(String(serviceId));
    const combined = day.stops.filter((s) => !excluded.has(String(s.id)));
    combined.push(attachRampIfMissing(day.candidate, day.rampExtraMinutes));
    return routeFitsSharedHour({
      stops: combined,
      origin: day.origin,
      departureMin: day.departureMin,
      blockedIntervals: day.blockedIntervals,
      returnByMin: policy.returnByMin,
      allowEqualHourPermutations: true,
      candidateId: candidateStop.id,
    });
  } catch {
    return { fits: false, reason: 'verification_error' };
  }
}

module.exports = {
  MAX_STOPS_PER_SHARED_HOUR,
  ARRIVAL_MARGIN_MIN,
  SHARED_WINDOW_MAX_WIDTH_MIN,
  MAX_SHARED_PAIR_STRAIGHT_MILES,
  MAX_CONSECUTIVE_SHARED_HOURS,
  PACK_CLOSE_MIN,
  HOME_BY_SIX_MIN,
  sharedArrivalWindowsMode,
  sharedArrivalWindowsLive,
  sharedArrivalWindowsShadow,
  hasUsableCoords,
  sharedPairStraightMiles,
  sharedPairWithinDistance,
  verifyPlannedSharedDay,
  exceedsConsecutiveSharedHours,
  rowSlotWidthMin,
  coveredHours,
  canShareHour,
  packingPolicyForTech,
  isHardConflictRow,
  allSameCustomer,
  isSamePremiseSameHourPartner,
  coVisitSpillsIntoBlock,
  collapsePhysicalStops,
  checkSharedHourOccupancy,
  arrivalsKeepMargin,
  routeFitsSharedHour,
  filterVerifiedDoubleBookedPairs,
  findProjectedLateStops,
  loadTechDayForSharedCheck,
  loadServiceCoordsForSharedCheck,
  verifyTechDaySharedHour,
  verifyTechDaySharedHours,
  verifyTechDayCoVisitSameHour,
  verifyNonOverlappingReturnCutoff,
};
