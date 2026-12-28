/**
 * Day re-plan planner (owner ruling 2026-11-03, PR 1 of 3): pure, deterministic, no database.
 *
 * Given one technician-day's stops it asks: if every movable stop could take a new arrival hour,
 * what order and hours drive the least? It simulates an order the same way the owner's 25-day
 * replay did (see simulate rules below), searches orders, and reports the best plan against the
 * day as it stands.
 *
 * Stop: { id, lat, lng, slotStartMin, slotWidthMin, workMin, movable, pref: null | {startMin, endMin} }
 *   slotStartMin  the stop's arrival hour today, in minutes from midnight (the promise is that hour
 *                 plus options.promiseMin).
 *   slotWidthMin  the booked window width. A fixed stop holds every hour its window covers
 *                 (floor(start/60) through ceil((start+width)/60) - 1, at least one); a movable stop
 *                 needs ceil(width/60) free hours from its new hour and holds them all, keeping its width.
 *   workMin       planned minutes on site.
 *   movable       false = FIXED: keeps slotStartMin and its arrival bound.
 *   pref          explicit customer time window (hard filter), or null.
 *
 * Simulation of an order (t = clock, prev = last point, drive = minutes driven):
 *   for each stop: d = legMin(prev, stop); drive += d; t += d.
 *   FIXED: slot = slotStartMin; infeasible when t > slot + promiseMin - marginMin.
 *   MOVABLE: h0 = floor(t / 60). Try hours h0-1 and h0: inside [firstHour, last start hour for closeMin], not held by
 *     another stop (all the hours its window covers), pref ok, t at or after the hour, and t - hour <= promiseMin - marginMin; take the
 *     first that passes. Else the first later hour (from max(firstHour, h0+1)) that is free and pref ok
 *     (the van waits). None = infeasible.
 *   Then t = max(t, slot); t += workMin; infeasible when t > dayEndMin. The drive back to the origin
 *   is added at the end. Hours held by FIXED stops are taken before the first stop (fixed stops may
 *   share an hour as booked); each movable stop takes one hour of its own.
 *
 * THE ROUTE READS IN HOUR ORDER (owner 2026-11-22, "build": auto-dispatch audit, finding 2). In a route the app
 * reads as a real plan, no stop is numbered ahead of a stop with an earlier arrival hour
 * (route-reorder-window-fit.js staleOrderReasons, 'inversion'). The writer refuses a plan that breaks this
 * (apply.js finalRoute, 'route_order_not_coherent'). The rule above let a movable stop take the hour BEFORE the
 * van's arrival hour, so a stop reached at 09:45, after a fixed 09:00 stop, took 08:00: the plan was accepted and
 * refused on three nights in a row. So an order is feasible only when its hours never go down: a movable stop takes
 * no hour earlier than the hour of the stop before it, and a fixed stop may not follow a stop with a later hour.
 * Two stops share an hour only as booked, or when both are the same customer's (maySharePartnerHour, owner 2026-12-24).
 *
 * The current plan is every stop at its current slot (all treated fixed), in slot order, with
 * lateness allowed and reported. The search never ends later than the current plan.
 *
 * options.baselines ([{ name, order: [ids] }]): the orders the app reads the day in (stored route order, clock
 * order). Each is simulated as the current plan and the one that drives LEAST is used; the result's
 * current.baseline names it and current.baselineDrives lists all.
 *
 * options.blocks ([{ startMin, endMin }], the technician's unavailable intervals): a stop's service interval
 * [start, start + workMin) may not overlap one. A movable stop moves to a later legal hour; a fixed stop that
 * already overlapped a block as booked keeps its hour (listed in `grandfathered`) but the plan adds no new
 * overlap. options.closeMin: a movable stop's window (start + slotWidthMin) must end by it; firstHour is the
 * earliest start hour.
 *
 * options.blockedHours (array of hours 0..23) are held by rows that are not route stops; no movable stop takes
 * them, and they add no drive.
 *
 * Search: up to exactLimit stops, every order (depth-first, pruning prefixes that cannot win);
 * above it, local search (move one stop, reverse a segment) from the current order and from a
 * nearest-neighbour order. Tie-break: less drive, earlier end, fewer changed hours, then ids.
 *
 * options.joinAllowanceMin (owner 2026-12-28, "build the same-day bunching"): the join objective. Stops with the same
 * `homeKey` (one customer's visits at one home) should be visited one after the other. The best plan has the fewest
 * homes visited in more than one stay, then moves the fewest households, then drives least. It is accepted only when
 * it has fewer split stays than today, drives and ends at most this many minutes more, and moves at most
 * JOIN_MAX_HOUSEHOLDS_PER_STAY households per stay removed. Unset: no stop is read for its home.
 */

const { hasBlockCoords, LOCATED_BLOCK_ARRIVAL_GRACE_MIN } = require('../scheduling/day-blocks');
const {
  MAX_SHARED_PAIR_STRAIGHT_MILES,
  MAX_CONSECUTIVE_SHARED_HOURS,
  sharedPairWithinDistance,
} = require('../scheduling/shared-arrival-windows');

const OVERLAP_CLEAR_MAX_EXTRA_DRIVE_MIN = 15;
const OVERLAP_CLEAR_MAX_EXTRA_END_MIN = 30;
const OVERLAP_CLEAR_MAX_HOUSEHOLDS_PER_OVERLAP = 2;
const JOIN_MAX_EXTRA_MIN = 10;
const JOIN_MAX_HOUSEHOLDS_PER_STAY = 3;

const DEFAULT_OPTIONS = Object.freeze({
  promiseMin: 120,
  marginMin: 15,
  firstHour: 8,
  // The day closes here (minutes): a movable stop's window must end by it. The runner passes the night pass's
  // own DAY_CLOSE (candidate-slots.js after_hours); this is only the fallback for a bare call.
  closeMin: 17 * 60,
  minSavingMin: 10,
  exactLimit: 9,
  // The close-gaps P1 measurement's pack objective (owner 2026-11-18 *tune*). Set, the best plan is the one that ENDS
  // earliest among plans driving at most this many minutes more than the current route (then less drive, fewer
  // changes). Unset (the live plan): least drive first.
  packAllowanceMin: null,
  // The join objective (see the header): most extra drive, and most extra time at the day's end. Unset = off.
  joinAllowanceMin: null,
  // GATE_SHARED_ARRIVAL_WINDOWS (owner 2026-11-29): max standard <=60-min stops allowed to start in the same clock
  // hour (1 = legacy exclusive hours; 2 = a pair already there is legal). The plan never makes a pair (maySharePartnerHour).
  maxPerHour: 1,
  // Owner 2026-12-19: single 4.0-mile cap + max 2 consecutive automatic shared hours.
  maxPairMiles: MAX_SHARED_PAIR_STRAIGHT_MILES,
  maxConsecutiveSharedHours: MAX_CONSECUTIVE_SHARED_HOURS,
  // `home 6` cutoff (owner 2026-11-29): when set, the simulated return to origin (last service end + return drive)
  // must be <= returnByMin. Null = no return-to-origin cap (legacy / admin flexible).
  returnByMin: null,
  overlapClearAllowanceMin: null,
  overlapClearMaxExtraEndMin: null,
  maxMovedHouseholdsPerOverlap: OVERLAP_CLEAR_MAX_HOUSEHOLDS_PER_OVERLAP,
  // Hard cap on search iterations so a pathological day falls through cleanly to no plan (#6358).
  maxSearchIterations: 50000,
});

const MAX_LOCAL_PASSES = 500;
const SHARED_MAX_WIDTH_MIN = 60;
const EXCLUDED_OVERLAP_STATUSES = new Set(['cancelled', 'completed', 'skipped', 'rescheduled', 'no_show']);

// Hours held by stops are two bitmasks (hour h = bit h); hours are 0..23:
//   used1: at least one stop holds hour h;
//   used2: hour h is full (reached maxPerHour, or held exclusively by a >60m/unshareable stop or blockedHours).
// Lawn-morning priority on mixed days (owner 2026-12-14 'lawn morning'):
// when movable 4h+ lawn sprays ('long') and movable 1-3h exterior pest/T&S
// stops ('short') fall on the same day, each hour a movable long stop starts
// past its earliest feasible slot adds LAWN_MORNING_PENALTY_MIN (capped at
// MAX_LAWN_MORNING_PENALTY_MIN) to effectivePlanCost. Strictly monotone in
// each lawn stop's start hour and always >= 0, so branch-and-bound pruning
// stays exact and leaving 8 AM idle can never reduce the penalty.
const LAWN_MORNING_PENALTY_MIN = 3;
const MAX_LAWN_MORNING_PENALTY_MIN = 6;

function hourBit(hour) {
  return 1 << hour;
}

/** Mask of `count` hours starting at `startHour`. */
function hoursMask(startHour, count) {
  let mask = 0;
  for (let h = startHour; h < startHour + count; h += 1) mask |= hourBit(h);
  return mask;
}

/** Whole hours a booked window of this width covers when it starts on the hour (at least 1). */
function widthHours(stop) {
  return Math.max(1, Math.ceil((Number(stop.slotWidthMin) || 60) / 60));
}

/** True when a stop is eligible to share its clock hour (standard <=60-min ungrouped work). */
function isShareableStop(stop) {
  if (!stop || stop.shareable === false) return false;
  const width = Number(stop.slotWidthMin) || 60;
  const work = Number(stop.workMin) || 0;
  return widthHours(stop) === 1 && width <= SHARED_MAX_WIDTH_MIN && work <= SHARED_MAX_WIDTH_MIN;
}

function isShareableAtSlot(stop, startMin) {
  if (!isShareableStop(stop) || !Number.isFinite(startMin) || startMin % 60 !== 0) return false;
  return Math.floor(startMin / 60) === Math.ceil((startMin + (Number(stop.slotWidthMin) || 60)) / 60) - 1;
}

/** Advance (used1, used2, sharedMask) bitmasks when placing a stop covering `mask`. */
function markHourOccupancy(used1, used2, mask, shareable, maxPerHour, sharedMask = 0) {
  if (maxPerHour <= 1 || !shareable) return { used1: used1 | mask, used2: used2 | mask, sharedMask };
  if ((used1 & mask) !== 0) return { used1, used2: used2 | mask, sharedMask: sharedMask | mask };
  return { used1: used1 | mask, used2, sharedMask };
}

function createsConsecutiveSharedRun(sharedMask, hour, maxConsecutive) {
  if (!(maxConsecutive > 0)) return false;
  const next = sharedMask | hourBit(hour);
  let run = 1;
  for (let h = hour - 1; h >= 0 && (next & hourBit(h)) !== 0; h -= 1) run += 1;
  for (let h = hour + 1; h < 24 && (next & hourBit(h)) !== 0; h += 1) run += 1;
  return run > maxConsecutive;
}

function setHourFirst(hourFirst, hour, stopIdx) {
  if (hour < 0 || hour >= 24 || hourFirst[hour] !== -1) return hourFirst;
  const copy = hourFirst.slice();
  copy[hour] = stopIdx;
  return copy;
}

/** The hours a FIXED stop's booked window covers: floor(start/60) through ceil((start+width)/60) - 1, at least 1. */
function fixedHoursMask(stop) {
  const first = Math.floor(stop.slotStartMin / 60);
  const last = Math.ceil((stop.slotStartMin + (Number(stop.slotWidthMin) || 60)) / 60) - 1;
  return hoursMask(first, Math.max(1, last - first + 1));
}

function recordStopHours(byHour, stop, startMin) {
  const first = Math.floor(startMin / 60);
  const last = Math.max(first, Math.ceil((startMin + (Number(stop.slotWidthMin) || 60)) / 60) - 1);
  const shareable = isShareableAtSlot(stop, startMin);
  for (let h = first; h <= last; h += 1) {
    const b = byHour.get(h) || { total: 0, exclusive: 0, stops: [] };
    b.total += 1;
    if (!shareable) b.exclusive += 1;
    b.stops.push(stop);
    byHour.set(h, b);
  }
}

function hasValidSharedPair(stops, maxPairMiles) {
  if (maxPairMiles == null) return stops.length >= 2;
  for (let i = 0; i < stops.length; i += 1) {
    for (let j = i + 1; j < stops.length; j += 1) {
      if (sharedPairWithinDistance(stops[i], stops[j], maxPairMiles)) return true;
    }
  }
  return false;
}

function hourOverlapExcess(bucket, isBlocked, cap, maxPairMiles = MAX_SHARED_PAIR_STRAIGHT_MILES) {
  if (isBlocked) return bucket.total;
  if (bucket.total <= 1) return 0;
  if (cap <= 1 || bucket.exclusive > 0) return bucket.total - 1;
  const maxValid = hasValidSharedPair(bucket.stops, maxPairMiles) ? Math.min(cap, 2) : 1;
  return Math.max(0, bucket.total - maxValid);
}

/** Order-independent count of illegal same-tech hour overlaps matching occupancy and shared-window rules. */
function countIllegalOverlaps(stops, slotsByIdOrArr, maxPerHour = 1, blockedHours = [], maxPairMiles = MAX_SHARED_PAIR_STRAIGHT_MILES) {
  const cap = Math.max(1, Math.min(2, Math.floor(maxPerHour || 1)));
  const blocked = new Set((blockedHours || []).filter((h) => Number.isInteger(h) && h >= 0 && h < 24));
  const byHour = new Map();
  const isArr = Array.isArray(slotsByIdOrArr);
  for (let i = 0; i < stops.length; i += 1) {
    const s = stops[i];
    if (!s || EXCLUDED_OVERLAP_STATUSES.has(s.status)) continue;
    const startMin = isArr ? slotsByIdOrArr[i] : slotsByIdOrArr?.[s.id];
    if (Number.isFinite(startMin)) recordStopHours(byHour, s, startMin);
  }
  let overlaps = 0;
  for (const [hour, bucket] of byHour.entries()) overlaps += hourOverlapExcess(bucket, blocked.has(hour), cap, maxPairMiles);
  return overlaps;
}

const householdKeyOf = (stop) => stop.householdKey || stop.customerId || String(stop.id);

/** Distinct households whose assigned slot changed from its current slotStartMin. */
function countMovedHouseholds(stops, slotsByIdOrArr) {
  const moved = new Set();
  const isArr = Array.isArray(slotsByIdOrArr);
  for (let i = 0; i < stops.length; i += 1) {
    const startMin = isArr ? slotsByIdOrArr[i] : slotsByIdOrArr?.[stops[i].id];
    if (Number.isFinite(startMin) && startMin !== stops[i].slotStartMin) moved.add(householdKeyOf(stops[i]));
  }
  return moved.size;
}

/** Extra stays at homes visited more than once in `order` (stop indexes): 0 when every home's stops are back to back. */
function countSplitStays(stops, order) {
  const seen = new Set();
  let splits = 0;
  let prevHome = null;
  for (const idx of order) {
    const home = stops[idx].homeKey ?? null;
    if (home != null && home !== prevHome) {
      if (seen.has(home)) splits += 1;
      seen.add(home);
    }
    prevHome = home;
  }
  return splits;
}

function resolveOptions(options) {
  const merged = { ...DEFAULT_OPTIONS };
  for (const key of Object.keys(DEFAULT_OPTIONS)) {
    if (options && options[key] != null && Number.isFinite(Number(options[key]))) merged[key] = Number(options[key]);
  }
  merged.maxPerHour = Math.max(1, Math.min(2, Math.floor(merged.maxPerHour || 1)));
  merged.maxSearchIterations = Math.max(1, Math.floor(merged.maxSearchIterations || DEFAULT_OPTIONS.maxSearchIterations));
  // Not a number: set by the runner for a day a technician's shift closes (lastStartHour).
  merged.closeByWork = options?.closeByWork === true;
  return merged;
}

/** Leg matrix: leg[i][j] for stops 0..n-1, origin as index n, and locatedBlocks as n+1.. */
function buildLegs(stops, origin, locatedBlocks, legMin) {
  const points = [...stops, origin, ...(locatedBlocks || [])];
  return points.map((a, i) => points.map((b, j) => (i === j ? 0 : Number(legMin(a, b)) || 0)));
}

/** Sorted, valid { startMin, endMin } intervals the technician is unavailable. */
function cleanBlocks(blocks) {
  return (blocks || [])
    .filter((b) => b && Number.isFinite(b.startMin) && Number.isFinite(b.endMin) && b.endMin > b.startMin)
    .sort((a, b) => a.startMin - b.startMin);
}

/** True when a service interval [start, start + work) overlaps any block. */
function hitsBlock(blocks, start, work) {
  return blocks.some((b) => start < b.endMin && start + work > b.startMin);
}

/** Minutes of [start, start + work) inside each block, in block order. */
function blockOverlaps(blocks, start, work) {
  return blocks.map((b) => Math.max(0, Math.min(start + work, b.endMin) - Math.max(start, b.startMin)));
}

/** A fixed stop's service may not overlap a block; a grandfathered one may overlap each block only as much as
 *  its booked interval already did (never a new block, never more minutes). */
function fixedBlockOk(ctx, idx, start, work) {
  if (!ctx.grandfathered.has(idx)) return !hitsBlock(ctx.blocks, start, work);
  const booked = ctx.bookedOverlaps.get(idx);
  return blockOverlaps(ctx.blocks, start, work).every((m, j) => m <= booked[j]);
}

function buildContext(stops, origin, departureMin, legMin, options) {
  const opts = resolveOptions(options);
  const blocks = cleanBlocks(options && options.blocks);
  // A fixed stop that already overlaps a block as booked keeps its hour (grandfathered); a plan may not add overlaps.
  const grandfathered = new Set();
  const bookedOverlaps = new Map();
  stops.forEach((s, i) => {
    if (!s.movable && hitsBlock(blocks, s.slotStartMin, s.workMin)) {
      grandfathered.add(i);
      bookedOverlaps.set(i, blockOverlaps(blocks, s.slotStartMin, s.workMin));
    }
  });
  let fixedUsed1 = 0;
  let fixedUsed2 = 0;
  let fixedSharedMask = 0;
  const fixedHourFirst = new Array(24).fill(-1);
  const blockedHours = [];
  // Hours held by rows that are NOT this day's route stops (unassigned visits, other technicians' visits):
  // always exclusive — no movable stop may take or share them, and they add no drive.
  for (const hour of (options && options.blockedHours) || []) {
    if (Number.isInteger(hour) && hour >= 0 && hour < 31) {
      const bit = hourBit(hour);
      fixedUsed1 |= bit;
      fixedUsed2 |= bit;
      if (hour < 24) blockedHours.push(hour);
    }
  }
  stops.forEach((s, i) => {
    if (s.movable) return;
    const mask = fixedHoursMask(s);
    const next = markHourOccupancy(fixedUsed1, fixedUsed2, mask, isShareableAtSlot(s, s.slotStartMin), opts.maxPerHour, fixedSharedMask);
    fixedUsed1 = next.used1;
    fixedUsed2 = next.used2;
    fixedSharedMask = next.sharedMask;
    const fh = Math.floor(s.slotStartMin / 60);
    if (fh >= 0 && fh < 24 && fixedHourFirst[fh] === -1) fixedHourFirst[fh] = i;
  });
  const pairNear = stops.map((a, i) => stops.map((b, j) => (i === j ? true : sharedPairWithinDistance(a, b, opts.maxPairMiles))));
  const hhMap = new Map();
  const stopHouseholdIdx = stops.map((s) => {
    const key = householdKeyOf(s);
    if (!hhMap.has(key)) hhMap.set(key, hhMap.size);
    return hhMap.get(key);
  });
  const longIndices = [];
  const shortIndices = [];
  stops.forEach((s, i) => {
    if (!s.movable) return;
    if (s.dryMorningClass === 'long') longIndices.push(i);
    else if (s.dryMorningClass === 'short') shortIndices.push(i);
  });
  const locatedBlocks = blocks.filter((b) => hasBlockCoords(b) && b.endMin > departureMin)
    .map((b, i) => ({ ...b, lat: Number(b.lat), lng: Number(b.lng), legIdx: stops.length + 1 + i }));
  const unlocatedBlocks = blocks.filter((b) => !hasBlockCoords(b));
  return {
    stops, n: stops.length, locatedBlocks, unlocatedBlocks, leg: buildLegs(stops, origin, locatedBlocks, legMin),
    departureMin, opts, bound: opts.promiseMin - opts.marginMin,
    fixedMask: fixedUsed2, fixedUsed1, fixedUsed2, fixedSharedMask, fixedHourFirst, pairNear,
    blocks, grandfathered, bookedOverlaps, dayEndMin: Infinity,
    longIndices, shortIndices, hasMixedMorning: longIndices.length > 0 && shortIndices.length > 0,
    blockedHours, stopHouseholdIdx, householdCount: hhMap.size,
    maxReturnAtMin: opts.returnByMin, iterations: 0, spentIterations: 0, maxIterations: opts.maxSearchIterations, iterationLimitExceeded: false, cutShort: false,
  };
}

function prefAllows(pref, hour) {
  if (!pref) return true;
  return hour * 60 >= pref.startMin && hour * 60 < pref.endMin;
}

/**
 * Last start hour whose window still ends by the day's close (the night pass's after_hours rule). options.closeByWork
 * (a technician's shift set the close): the stop's work and its stored length (storedMin) must end by it too.
 */
function lastStartHour(ctx, stop) {
  const width = Number(stop.slotWidthMin) || 60;
  const block = ctx.opts.closeByWork === true ? Math.max(width, Number(stop.workMin) || 0, Number(stop.storedMin) || 0) : width;
  return Math.floor((ctx.opts.closeMin - block) / 60);
}

/**
 * One customer per hour (owner 2026-12-24): a stop joins an hour another stop holds only when both are the same
 * customer's, or both are booked in that hour today (a pair that exists may stay; the plan never makes one).
 */
function maySharePartnerHour(stop, partner, hour) {
  if (!partner) return false;
  if (stop.customerId != null && String(stop.customerId) === String(partner.customerId)) return true;
  return Math.floor(stop.slotStartMin / 60) === hour && Math.floor(partner.slotStartMin / 60) === hour;
}

function hourUsable(ctx, stop, stopIdx, hour, used1, used2, sharedMask, hourFirst) {
  if (hour < ctx.opts.firstHour || hour > lastStartHour(ctx, stop)) return false;
  if (!prefAllows(stop.pref, hour)) return false;
  const mask = hoursMask(hour, widthHours(stop));
  // Standard <=60-min stop under maxPerHour=2 may share an hour with at most one other nearby shareable stop it may share with
  // (<= maxPairMiles) and without creating > maxConsecutiveSharedHours back-to-back shared hours.
  if (ctx.opts.maxPerHour > 1 && isShareableStop(stop)) {
    if ((used2 & mask) !== 0) return false;
    if ((used1 & mask) !== 0) {
      const partnerIdx = hourFirst && hour >= 0 && hour < 24 ? hourFirst[hour] : -1;
      if (!maySharePartnerHour(stop, ctx.stops[partnerIdx], hour)) return false;
      if (ctx.pairNear && !ctx.pairNear[stopIdx][partnerIdx]) return false;
      if (createsConsecutiveSharedRun(sharedMask, hour, ctx.opts.maxConsecutiveSharedHours)) return false;
    }
    return true;
  }
  return (used1 & mask) === 0;
}

/**
 * The arrival hour (minutes) a movable stop takes when the van gets there at t, or null. `minSlot` is the hour of
 * the stop before it in the order: the stop takes no earlier hour (the route reads in hour order, see the header).
 */
function ownHourIfUsable(ctx, stop, stopIdx, t, used1, used2, sharedMask, hourFirst, minSlot, clear) {
  if (ctx.preferOwnHour !== true || stop.slotStartMin % 60 !== 0) return null;
  const own = Math.floor(stop.slotStartMin / 60);
  return own * 60 >= minSlot && hourUsable(ctx, stop, stopIdx, own, used1, used2, sharedMask, hourFirst)
    && t <= own * 60 + ctx.bound && clear(own) ? own * 60 : null;
}

function pickHour(ctx, stop, stopIdx, t, used1, used2, sharedMask, hourFirst, minSlot) {
  const h0 = Math.floor(t / 60);
  // The service itself ([start, start + work)) may not run through a block.
  const clear = (hour) => !hitsBlock(ctx.blocks, Math.max(t, hour * 60), stop.workMin);
  const kept = ownHourIfUsable(ctx, stop, stopIdx, t, used1, used2, sharedMask, hourFirst, minSlot, clear);
  if (kept != null) return kept;
  for (const hour of [h0 - 1, h0]) {
    if (hour * 60 >= minSlot && hourUsable(ctx, stop, stopIdx, hour, used1, used2, sharedMask, hourFirst)
      && t >= hour * 60 && t - hour * 60 <= ctx.bound && clear(hour)) return hour * 60;
  }
  for (let hour = Math.max(ctx.opts.firstHour, h0 + 1, Math.ceil(minSlot / 60)); hour <= lastStartHour(ctx, stop); hour += 1) {
    if (hourUsable(ctx, stop, stopIdx, hour, used1, used2, sharedMask, hourFirst) && clear(hour)) return hour * 60;
  }
  return null;
}

function drivePastUnlocatedBlocks(unlocatedBlocks, departMin, driveMin) {
  let depart = departMin;
  for (let attempt = 0; attempt <= unlocatedBlocks.length; attempt += 1) {
    const blocked = unlocatedBlocks.find((u) => depart < u.endMin && depart + driveMin > u.startMin);
    if (!blocked) break;
    depart = blocked.endMin;
  }
  return depart;
}

function advancePlannerLocatedBlock(ctx, state, block, { allowLate = false } = {}) {
  const d = ctx.leg[state.prev][block.legIdx];
  const depart = drivePastUnlocatedBlocks(ctx.unlocatedBlocks, state.t, d);
  const arrive = depart + d;
  const targetStart = Number.isFinite(block.reminderStartMin) ? block.reminderStartMin : block.startMin;
  if (!allowLate && arrive > targetStart + LOCATED_BLOCK_ARRIVAL_GRACE_MIN) return null;
  const startAt = Math.max(arrive, targetStart);
  const blockSpan = Number.isFinite(block.durationMinutes) && block.durationMinutes > 0
    ? Math.min(block.durationMinutes, Math.max(1, block.endMin - block.startMin))
    : Math.max(1, block.endMin - block.startMin);
  const departAt = Math.max(block.endMin, startAt + blockSpan);
  if (!allowLate && departAt > ctx.dayEndMin) return null;
  if (!allowLate && ctx.maxReturnAtMin != null && departAt > ctx.maxReturnAtMin) return null;
  return { ...state, t: departAt, prev: block.legIdx, drive: state.drive + d, locIdx: state.locIdx + 1 };
}

function canDrainPlannerLocated(ctx, state) {
  let cur = state;
  while (cur.locIdx < ctx.locatedBlocks.length) {
    cur = advancePlannerLocatedBlock(ctx, cur, ctx.locatedBlocks[cur.locIdx]);
    if (!cur) return false;
  }
  return true;
}

function advanceBeforeStop(ctx, state, idx, stop) {
  let cur = state;
  while (cur.locIdx < ctx.locatedBlocks.length) {
    const b = ctx.locatedBlocks[cur.locIdx];
    const dStop = ctx.leg[cur.prev][idx];
    const arriveStop = (ctx.locatedBlocks.length ? drivePastUnlocatedBlocks(ctx.unlocatedBlocks, cur.t, dStop) : cur.t) + dStop;
    const startAt = stop.movable
      ? pickHour(ctx, stop, idx, arriveStop, cur.used1, cur.used2, cur.sharedMask, cur.hourFirst, cur.lastSlot)
      : (stop.slotStartMin < b.startMin ? stop.slotStartMin : null);
    if (startAt != null) {
      const finishStop = Math.max(arriveStop, startAt) + stop.workMin;
      if (canDrainPlannerLocated(ctx, { ...cur, t: finishStop, prev: idx })) break;
    }
    cur = advancePlannerLocatedBlock(ctx, cur, b);
    if (!cur) return null;
  }
  return cur;
}

/** Place stop `idx` directly from `cur` without advancing past more located blocks. */
function stepAtState(ctx, cur, idx) {
  const stop = ctx.stops[idx];
  const d = ctx.leg[cur.prev][idx];
  const depart = ctx.locatedBlocks.length ? drivePastUnlocatedBlocks(ctx.unlocatedBlocks, cur.t, d) : cur.t;
  let t = depart + d;
  let { used1, used2, sharedMask, hourFirst } = cur;
  let slot;
  if (stop.movable) {
    slot = pickHour(ctx, stop, idx, t, used1, used2, sharedMask, hourFirst, cur.lastSlot);
    if (slot == null) return null;
    const h = slot / 60;
    const shareable = isShareableStop(stop);
    const nextUsed = markHourOccupancy(used1, used2, hoursMask(h, widthHours(stop)), shareable, ctx.opts.maxPerHour, sharedMask);
    ({ used1, used2, sharedMask } = nextUsed);
    if (shareable) hourFirst = setHourFirst(hourFirst, h, idx);
  } else {
    slot = stop.slotStartMin;
    // The route reads in hour order: a fixed stop may not follow a stop with a later hour.
    if (slot < cur.lastSlot || t > slot + ctx.bound || !fixedBlockOk(ctx, idx, Math.max(t, slot), stop.workMin)) return null;
  }
  if (t < slot) t = slot;
  t += stop.workMin;
  if (t > ctx.dayEndMin) return null;
  // `home 6` early prune: cannot return to origin by maxReturnAtMin if service itself ends after maxReturnAtMin.
  if (ctx.maxReturnAtMin != null && t > ctx.maxReturnAtMin) return null;
  // A shift closes the day (closeByWork): a movable stop's simulated work ends by the close, however late in its hour
  // the van arrives. A fixed stop keeps its hour, and the current route is measured as it is (simulateCurrent).
  if (ctx.opts.closeByWork === true && stop.movable && t > ctx.opts.closeMin) return null;
  return { t, prev: idx, drive: cur.drive + d, used1, used2, sharedMask, hourFirst, slot, lastSlot: slot, locIdx: cur.locIdx };
}

/** One stop appended to a partial plan; null when that makes the plan infeasible. */
function step(ctx, state, idx) {
  const stop = ctx.stops[idx];
  const cur = advanceBeforeStop(ctx, state, idx, stop);
  return cur ? stepAtState(ctx, cur, idx) : null;
}

/** All feasible placements of `idx` across before/after remaining located reminders. */
function stepChoices(ctx, state, idx) {
  const stop = ctx.stops[idx];
  if (!stop.movable || state.locIdx >= ctx.locatedBlocks.length) {
    const one = step(ctx, state, idx);
    return one ? [one] : [];
  }
  const choices = [];
  let cur = state;
  while (cur) {
    const nextBlock = ctx.locatedBlocks[cur.locIdx];
    const next = stepAtState(ctx, cur, idx);
    if (next && (!nextBlock || next.slot < nextBlock.startMin) && canDrainPlannerLocated(ctx, next)) {
      choices.push(next);
    }
    if (!nextBlock) break;
    cur = advancePlannerLocatedBlock(ctx, cur, nextBlock);
  }
  return choices;
}

function startState(ctx) {
  return {
    t: ctx.departureMin,
    prev: ctx.n,
    drive: 0,
    used1: ctx.fixedUsed1,
    used2: ctx.fixedUsed2,
    sharedMask: ctx.fixedSharedMask,
    hourFirst: ctx.fixedHourFirst,
    slot: null,
    lastSlot: -Infinity,
    locIdx: 0,
  };
}

function mergeFrontierChoice(nextByKey, item, idx, next) {
  const key = `${next.locIdx}|${next.slot}`;
  const prev = nextByKey.get(key);
  if (prev && (next.drive > prev.state.drive || (next.drive === prev.state.drive && next.t >= prev.state.t))) return;
  const slots = item.slots.slice();
  slots[idx] = next.slot;
  nextByKey.set(key, { state: next, slots });
}

function evaluateWithLocated(ctx, order) {
  let frontier = [{ state: startState(ctx), slots: new Array(ctx.n) }];
  for (const idx of order) {
    const nextByKey = new Map();
    for (const item of frontier) {
      for (const next of stepChoices(ctx, item.state, idx)) mergeFrontierChoice(nextByKey, item, idx, next);
    }
    frontier = [...nextByKey.values()];
    if (!frontier.length) return null;
  }
  let best = null;
  for (const item of frontier) {
    const plan = finish(ctx, item.state, order, item.slots);
    if (plan && betterPlan(ctx, plan, best)) best = plan;
  }
  return best;
}

/** Full simulation of one order (array of stop indexes); null when infeasible. */
function evaluate(ctx, order) {
  if (ctx.locatedBlocks.length > 0) return evaluateWithLocated(ctx, order);
  let state = startState(ctx);
  const slots = new Array(ctx.n);
  for (const idx of order) {
    state = step(ctx, state, idx);
    if (!state) return null;
    slots[idx] = state.slot;
  }
  return finish(ctx, state, order, slots);
}

/** The join objective's limits for this day, from today's route; nothing without it. */
function attachJoinLimits(ctx, current) {
  const allowance = ctx.opts.joinAllowanceMin;
  if (allowance == null) return;
  ctx.joinLimit = current.driveMin + allowance;
  ctx.currentSplits = countSplitStays(ctx.stops, ctx.baseOrder);
  ctx.dayEndMin = boundedEndCap(current.endMin, allowance, ctx.opts.closeMin);
}

/** Split stays today and in `plan`, for the join objective only. */
function joinSplits(ctx, plan) {
  if (ctx.joinLimit == null) return {};
  return { currentSplits: ctx.currentSplits, plannedSplits: plan?.splits ?? ctx.currentSplits };
}

function verdictInputForCtx(ctx, planned, plannedOverlaps, movedHouseholds, budgetExceeded = false) {
  return {
    ...ctx.opts, current: ctx.currentPlan, planned, currentOverlaps: ctx.currentOverlaps,
    plannedOverlaps, movedHouseholds, budgetExceeded,
    ...joinSplits(ctx, planned),
  };
}

function attachEarliestLongSlots(ctx) {
  if (!ctx.hasMixedMorning) return;
  const start = startState(ctx);
  ctx.earliestLongSlot = new Map(ctx.longIndices.map((i) => {
    const first = step(ctx, start, i);
    return [i, first ? first.slot : Infinity];
  }));
}

function morningOrderPenaltyMin(ctx, slots) {
  if (!ctx.hasMixedMorning) return 0;
  let lateHours = 0;
  for (const i of ctx.longIndices) {
    const earliest = ctx.earliestLongSlot ? (ctx.earliestLongSlot.get(i) ?? Infinity) : Infinity;
    if (slots[i] > earliest) lateHours += Math.floor((slots[i] - earliest) / 60);
  }
  return Math.min(MAX_LAWN_MORNING_PENALTY_MIN, lateHours * LAWN_MORNING_PENALTY_MIN);
}

function effectivePlanCost(plan) {
  return plan.driveMin + (plan.morningPenaltyMin || 0);
}

function finish(ctx, state, order, slots) {
  let cur = state;
  while (cur.locIdx < ctx.locatedBlocks.length) {
    cur = advancePlannerLocatedBlock(ctx, cur, ctx.locatedBlocks[cur.locIdx]);
    if (!cur) return null;
  }
  const returnLeg = ctx.leg[cur.prev][ctx.n];
  const retDepart = ctx.locatedBlocks.length ? drivePastUnlocatedBlocks(ctx.unlocatedBlocks, cur.t, returnLeg) : cur.t;
  const returnAtMin = retDepart + returnLeg;
  if (ctx.maxReturnAtMin != null && returnAtMin > ctx.maxReturnAtMin) return null;
  const plan = {
    driveMin: cur.drive + returnLeg,
    morningPenaltyMin: morningOrderPenaltyMin(ctx, slots),
    endMin: cur.t,
    returnAtMin,
    order: order.slice(),
    slots: slots.slice(),
  };
  if (ctx.overlapLimit != null) {
    plan.overlaps = countIllegalOverlaps(ctx.stops, plan.slots, ctx.opts.maxPerHour, ctx.blockedHours, ctx.opts.maxPairMiles);
    plan.movedHouseholds = countMovedHouseholds(ctx.stops, plan.slots);
    plan.verdict = evaluateVerdict(verdictInputForCtx(ctx, plan, plan.overlaps, plan.movedHouseholds));
  }
  if (ctx.joinLimit != null) {
    plan.splits = countSplitStays(ctx.stops, plan.order);
    plan.movedHouseholds = countMovedHouseholds(ctx.stops, plan.slots);
  }
  return plan;
}

function changedCount(ctx, plan) {
  let count = 0;
  for (let i = 0; i < ctx.n; i += 1) {
    if (plan.slots[i] !== ctx.stops[i].slotStartMin) count += 1;
  }
  return count;
}

function compareIds(ctx, a, b) {
  for (let i = 0; i < a.order.length; i += 1) {
    const x = String(ctx.stops[a.order[i]].id);
    const y = String(ctx.stops[b.order[i]].id);
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

function consumeIteration(ctx) {
  ctx.iterations += 1;
  if (ctx.iterations <= ctx.maxIterations) return true;
  ctx.iterationLimitExceeded = true;
  return false;
}

function compareDriveTieBreak(ctx, a, b) {
  return (effectivePlanCost(a) - effectivePlanCost(b))
    || (a.driveMin - b.driveMin)
    || (a.endMin - b.endMin)
    || (changedCount(ctx, a) - changedCount(ctx, b))
    || compareIds(ctx, a, b);
}

function compareOverlapPlans(ctx, a, b) {
  if (a.verdict.accepted !== b.verdict.accepted) return a.verdict.accepted ? -1 : 1;
  if (!a.verdict.accepted) {
    const overHh = (p) => Math.max(0, p.movedHouseholds - ctx.opts.maxMovedHouseholdsPerOverlap * Math.max(0, ctx.currentOverlaps - p.overlaps));
    return (a.overlaps - b.overlaps)
      || (Math.max(0, a.driveMin - ctx.overlapLimit) - Math.max(0, b.driveMin - ctx.overlapLimit))
      || (overHh(a) - overHh(b)) || (a.movedHouseholds - b.movedHouseholds) || compareDriveTieBreak(ctx, a, b);
  }
  if (a.overlaps !== b.overlaps) return a.overlaps - b.overlaps;
  const driveA = a.verdict.reason === 'accepted';
  if (driveA !== (b.verdict.reason === 'accepted')) return driveA ? -1 : 1;
  if (driveA) return compareDriveTieBreak(ctx, a, b);
  return (a.movedHouseholds - b.movedHouseholds) || (changedCount(ctx, a) - changedCount(ctx, b))
    || (Math.round(a.driveMin) - Math.round(b.driveMin)) || compareDriveTieBreak(ctx, a, b);
}

/** Join objective: inside the drive limit, then fewest split stays, fewest moved households, then the usual order. */
function compareJoinPlans(ctx, a, b) {
  const overA = Math.max(0, a.driveMin - ctx.joinLimit);
  const overB = Math.max(0, b.driveMin - ctx.joinLimit);
  return (overA - overB) || (a.splits - b.splits) || (a.movedHouseholds - b.movedHouseholds)
    || (changedCount(ctx, a) - changedCount(ctx, b)) || compareDriveTieBreak(ctx, a, b);
}

/** Negative when plan a beats plan b. */
function comparePlans(ctx, a, b) {
  if (ctx.joinLimit != null) return compareJoinPlans(ctx, a, b);
  if (ctx.overlapLimit != null) return compareOverlapPlans(ctx, a, b);
  if (ctx.packLimit != null) {
    const overA = a.driveMin > ctx.packLimit;
    const overB = b.driveMin > ctx.packLimit;
    if (overA !== overB) return overA ? 1 : -1;
    if (a.endMin !== b.endMin) return a.endMin - b.endMin;
  } else if (ctx.qualifyDriveLimit != null) {
    // Never let the soft morning preference discard a route that clears the savings floor.
    const qualA = a.driveMin <= ctx.qualifyDriveLimit;
    const qualB = b.driveMin <= ctx.qualifyDriveLimit;
    if (qualA !== qualB) return qualA ? -1 : 1;
  }
  return compareDriveTieBreak(ctx, a, b);
}

function betterPlan(ctx, candidate, best) {
  return !best || comparePlans(ctx, candidate, best) < 0;
}

function searchDriveCap(ctx, best) {
  if (ctx.joinLimit != null) return ctx.joinLimit;
  if (ctx.overlapLimit != null) {
    if (best?.verdict?.reason === 'accepted' && best.overlaps <= ctx.fixedOverlaps) {
      return Math.min(ctx.currentDriveMin - ctx.opts.minSavingMin, effectivePlanCost(best));
    }
    return ctx.overlapLimit;
  }
  if (ctx.packLimit != null) return ctx.packLimit;
  if (!best) return Infinity;
  const eff = effectivePlanCost(best);
  if (ctx.qualifyDriveLimit != null && best.driveMin <= ctx.qualifyDriveLimit) {
    return Math.min(ctx.qualifyDriveLimit, eff);
  }
  return eff;
}

function shouldPruneOverlapBranch(ctx, best, nextDrive, movedHh) {
  if (ctx.overlapLimit == null || nextDrive <= ctx.currentDriveMin - ctx.opts.minSavingMin) return false;
  if (movedHh > ctx.maxOverlapClearHouseholds) return true;
  return Boolean(best?.verdict?.accepted && best.overlaps <= ctx.fixedOverlaps && movedHh > best.movedHouseholds);
}

/** Join objective: a prefix that already splits as many stays as today, or moves more households than allowed, is lost. */
function shouldPruneJoinBranch(ctx, best, order, idx, movedHh) {
  if (ctx.joinLimit == null) return false;
  const splits = countSplitStays(ctx.stops, [...order, idx]);
  if (splits >= ctx.currentSplits || movedHh > JOIN_MAX_HOUSEHOLDS_PER_STAY * (ctx.currentSplits - splits)) return true;
  return Boolean(best) && (splits > best.splits || (splits === best.splits && movedHh > best.movedHouseholds));
}

/** Every order, depth first. Prunes infeasible, over-cap, or over-iteration prefixes. */
function exhaustiveSearch(ctx) {
  let best = null;
  const order = [];
  const slots = new Array(ctx.n);
  const taken = new Array(ctx.n).fill(false);
  const hhCounts = new Array(ctx.householdCount).fill(0);
  const expand = (state, movedHh, idx, cap) => {
    for (const next of stepChoices(ctx, state, idx)) {
      if (next.drive > cap) continue;
      const moved = next.slot !== ctx.stops[idx].slotStartMin;
      const hh = ctx.stopHouseholdIdx[idx];
      const nextMovedHh = moved && hhCounts[hh] === 0 ? movedHh + 1 : movedHh;
      if (shouldPruneOverlapBranch(ctx, best, next.drive, nextMovedHh)) continue;
      if (shouldPruneJoinBranch(ctx, best, order, idx, nextMovedHh)) continue;
      if (moved) hhCounts[hh] += 1;
      taken[idx] = true;
      order.push(idx);
      slots[idx] = next.slot;
      visit(next, nextMovedHh);
      order.pop();
      taken[idx] = false;
      if (moved) hhCounts[hh] -= 1;
    }
  };
  function visit(state, movedHh) {
    if (ctx.iterationLimitExceeded || !consumeIteration(ctx)) return;
    if (order.length === ctx.n) {
      const plan = finish(ctx, state, order, slots);
      if (plan && betterPlan(ctx, plan, best)) best = plan;
      return;
    }
    const cap = searchDriveCap(ctx, best);
    for (let idx = 0; idx < ctx.n && !ctx.iterationLimitExceeded; idx += 1) {
      if (!taken[idx]) expand(state, movedHh, idx, cap);
    }
  }
  visit(startState(ctx), 0);
  return best; // stopped by the step limit or not: every plan kept here is complete and legal
}

function* neighbours(order) {
  const n = order.length;
  for (let i = 0; i < n; i += 1) {
    for (let j = 0; j < n; j += 1) {
      if (i === j) continue;
      const moved = order.filter((_, k) => k !== i);
      moved.splice(j, 0, order[i]);
      yield moved;
    }
  }
  for (let i = 0; i < n - 1; i += 1) {
    for (let j = i + 1; j < n; j += 1) {
      yield [...order.slice(0, i), ...order.slice(i, j + 1).reverse(), ...order.slice(j + 1)];
    }
  }
}

/** First-improvement descent from one starting order; null when the start is infeasible or budget runs out. */
function descend(ctx, startOrder) {
  if (ctx.iterationLimitExceeded || !consumeIteration(ctx)) return null;
  let best = evaluate(ctx, startOrder);
  if (!best) return null;
  for (let pass = 0; pass < MAX_LOCAL_PASSES; pass += 1) {
    let improved = false;
    for (const candidate of neighbours(best.order)) {
      if (ctx.iterationLimitExceeded || !consumeIteration(ctx)) return best;
      const plan = evaluate(ctx, candidate);
      if (plan && comparePlans(ctx, plan, best) < 0) {
        best = plan;
        improved = true;
        break;
      }
    }
    if (!improved) break;
  }
  return best;
}

function nearestNeighbourOrder(ctx) {
  const left = new Set(ctx.stops.map((_, i) => i));
  const order = [];
  let prev = ctx.n;
  while (left.size) {
    let pick = null;
    for (const idx of left) {
      if (pick === null || ctx.leg[prev][idx] < ctx.leg[prev][pick]) pick = idx;
    }
    order.push(pick);
    left.delete(pick);
    prev = pick;
  }
  return order;
}

function currentOrderIndexes(stops) {
  return stops.map((_, i) => i).sort((a, b) => (stops[a].slotStartMin - stops[b].slotStartMin) || (a - b));
}

/**
 * Fixed-order-preserving greedy seed for 10+ stop days under shared arrival windows:
 * anchors fixed stops in chronological order, then inserts each movable stop at the
 * cheapest feasible position so local search always starts from a valid route when one exists.
 */
function greedyFeasibleOrder(ctx) {
  const fixed = [];
  const movable = [];
  for (let i = 0; i < ctx.n; i += 1) {
    if (ctx.stops[i].movable) movable.push(i);
    else fixed.push(i);
  }
  fixed.sort((a, b) => (ctx.stops[a].slotStartMin - ctx.stops[b].slotStartMin) || (a - b));
  movable.sort((a, b) => (ctx.stops[a].slotStartMin - ctx.stops[b].slotStartMin) || (a - b));
  const order = fixed.slice();
  for (const idx of movable) {
    let bestPos = null;
    let bestDrive = Infinity;
    for (let pos = 0; pos <= order.length; pos += 1) {
      const trial = [...order.slice(0, pos), idx, ...order.slice(pos)];
      const sim = evaluatePartial(ctx, trial);
      if (sim && sim.drive < bestDrive) {
        bestDrive = sim.drive;
        bestPos = pos;
      }
    }
    if (bestPos == null) return null;
    order.splice(bestPos, 0, idx);
  }
  return order.length === ctx.n ? order : null;
}

function evaluatePartial(ctx, partialOrder) {
  if (ctx.iterationLimitExceeded || !consumeIteration(ctx)) return null;
  let state = startState(ctx);
  for (const idx of partialOrder) {
    state = step(ctx, state, idx);
    if (!state) return null;
  }
  return { drive: state.drive + ctx.leg[state.prev][ctx.n] };
}

function localSearch(ctx) {
  const starts = [ctx.baseOrder, nearestNeighbourOrder(ctx)];
  if (ctx.opts.maxPerHour > 1 || ctx.overlapLimit != null || ctx.joinLimit != null) {
    const greedy = greedyFeasibleOrder(ctx);
    if (greedy) starts.push(greedy);
  }
  let best = null;
  for (const start of starts) {
    const plan = descend(ctx, start);
    if (plan && betterPlan(ctx, plan, best)) best = plan;
  }
  return best;
}

/** The day as it stands: every stop fixed at its slot, slot order, lateness allowed and reported. */
/** The day as it stands, visited in `order` (stop indexes): every stop fixed at its slot, lateness reported. */
function simulateCurrent(ctx, order) {
  let cur = { t: ctx.departureMin, prev: ctx.n, drive: 0, locIdx: 0 };
  const late = [];
  for (const idx of order) {
    const stop = ctx.stops[idx];
    while (cur.locIdx < ctx.locatedBlocks.length) {
      const b = ctx.locatedBlocks[cur.locIdx];
      // Baseline diagnostic stays in chronological order to match simulateArrivalRoute(reportLate: true).
      if (stop.slotStartMin < b.startMin) break;
      cur = advancePlannerLocatedBlock(ctx, cur, b, { allowLate: true });
    }
    const d = ctx.leg[cur.prev][idx];
    const depart = ctx.locatedBlocks.length ? drivePastUnlocatedBlocks(ctx.unlocatedBlocks, cur.t, d) : cur.t;
    cur.drive += d;
    cur.t = depart + d;
    const over = cur.t - (stop.slotStartMin + ctx.bound);
    if (over > 0) late.push({ id: stop.id, lateMin: over });
    if (cur.t < stop.slotStartMin) cur.t = stop.slotStartMin;
    cur.t += stop.workMin;
    cur.prev = idx;
  }
  while (cur.locIdx < ctx.locatedBlocks.length) {
    cur = advancePlannerLocatedBlock(ctx, cur, ctx.locatedBlocks[cur.locIdx], { allowLate: true });
  }
  const returnLeg = ctx.leg[cur.prev][ctx.n];
  const retDepart = ctx.locatedBlocks.length ? drivePastUnlocatedBlocks(ctx.unlocatedBlocks, cur.t, returnLeg) : cur.t;
  return {
    driveMin: cur.drive + returnLeg,
    endMin: cur.t,
    returnAtMin: retDepart + returnLeg,
    order: order.map((i) => ctx.stops[i].id),
    slots: Object.fromEntries(ctx.stops.map((s) => [s.id, s.slotStartMin])),
    late,
  };
}

/**
 * The candidate current orders as stop indexes. Callers pass the orders the app itself reads (options.baselines:
 * [{ name, order: [ids] }], e.g. the stored route order and the clock order); one that does not name every stop
 * exactly once is ignored. With none left the day is read in slot order (ties by the caller's order).
 */
function baselineCandidates(ctx, baselines) {
  const byId = new Map(ctx.stops.map((s, i) => [String(s.id), i]));
  const out = [];
  for (const b of baselines || []) {
    const order = (b.order || []).map((id) => byId.get(String(id)));
    if (order.length === ctx.n && order.every((i) => i !== undefined) && new Set(order).size === ctx.n) out.push({ name: b.name, order });
  }
  return out.length ? out : [{ name: 'slot_order', order: currentOrderIndexes(ctx.stops) }];
}

/** Simulates every candidate and keeps the one that drives LEAST (never measure savings against the worse of two
 *  plausible current routes). A tie keeps the first listed, so the choice is deterministic. */
function chooseCurrent(ctx, baselines) {
  let chosen = null;
  const drives = {};
  for (const candidate of baselineCandidates(ctx, baselines)) {
    const sim = simulateCurrent(ctx, candidate.order);
    drives[candidate.name] = sim.driveMin;
    if (!chosen || sim.driveMin < chosen.sim.driveMin) chosen = { ...candidate, sim };
  }
  ctx.baseOrder = chosen.order;
  return { ...chosen.sim, baseline: chosen.name, baselineDrives: drives };
}

function describePlan(ctx, plan) {
  return {
    driveMin: plan.driveMin,
    endMin: plan.endMin,
    returnAtMin: plan.returnAtMin,
    splits: plan.splits,
    order: plan.order.map((i) => ctx.stops[i].id),
    slots: Object.fromEntries(ctx.stops.map((s, i) => [s.id, plan.slots[i]])),
  };
}

function slotChanges(ctx, plan) {
  return ctx.stops
    .map((s, i) => ({ id: s.id, fromMin: s.slotStartMin, toMin: plan.slots[i] }))
    .filter((c) => c.fromMin !== c.toMin);
}

/** Bounded end-of-day cap: at most +maxExtra later capped by limit, never stricter than current. */
function boundedEndCap(cur, maxExtra, limit) {
  if (cur == null) return limit ?? null;
  const target = limit != null ? Math.min(cur + maxExtra, limit) : cur + maxExtra;
  return Math.max(cur, target);
}

const computeOverlapMaxServiceEndMin = (cur, { overlapClearMaxExtraEndMin, closeMin } = {}) => boundedEndCap(cur, overlapClearMaxExtraEndMin ?? OVERLAP_CLEAR_MAX_EXTRA_END_MIN, closeMin);
const computeOverlapMaxReturnAtMin = (cur, { overlapClearMaxExtraEndMin, returnByMin } = {}) => boundedEndCap(cur, overlapClearMaxExtraEndMin ?? OVERLAP_CLEAR_MAX_EXTRA_END_MIN, returnByMin);

function overlapEndCapsOk(current, planned, opts) {
  if (planned.endMin > computeOverlapMaxServiceEndMin(current.endMin, opts)) return false;
  if (planned.returnAtMin != null) {
    const maxReturn = computeOverlapMaxReturnAtMin(current.returnAtMin ?? null, opts);
    return maxReturn == null || planned.returnAtMin <= maxReturn;
  }
  return opts.returnByMin == null || planned.endMin <= opts.returnByMin;
}

function clearsOverlapWithinBounds(args) {
  const { current, planned, currentOverlaps, plannedOverlaps, movedHouseholds = 0, overlapClearAllowanceMin } = args;
  const maxHh = args.maxMovedHouseholdsPerOverlap === undefined ? OVERLAP_CLEAR_MAX_HOUSEHOLDS_PER_OVERLAP : args.maxMovedHouseholdsPerOverlap;
  const removed = currentOverlaps - plannedOverlaps;
  if (overlapClearAllowanceMin == null || currentOverlaps <= 0 || removed <= 0) return false;
  if (planned.driveMin > current.driveMin + overlapClearAllowanceMin) return false;
  if (maxHh != null && movedHouseholds > maxHh * removed) return false;
  return overlapEndCapsOk(current, planned, args);
}

const returnsInTime = (planned, returnByMin) => returnByMin == null || planned.returnAtMin == null || planned.returnAtMin <= returnByMin;

/** The join objective's rule (options.joinAllowanceMin): fewer split stays inside the drive, end and churn limits. */
function joinVerdict({ current, planned, joinAllowanceMin, currentSplits = 0, plannedSplits, movedHouseholds = 0, closeMin, returnByMin = null }) {
  const removed = currentSplits - (plannedSplits ?? currentSplits);
  if (removed <= 0) return { accepted: false, reason: 'same_home_still_split' };
  if (planned.driveMin > current.driveMin + joinAllowanceMin) return { accepted: false, reason: 'join_drive_over_limit' };
  const inTime = planned.endMin <= boundedEndCap(current.endMin, joinAllowanceMin, closeMin) && returnsInTime(planned, returnByMin);
  if (!inTime) return { accepted: false, reason: 'join_ends_too_late' };
  if (movedHouseholds > JOIN_MAX_HOUSEHOLDS_PER_STAY * removed) return { accepted: false, reason: 'join_moves_too_many' };
  return { accepted: true, reason: 'same_home_joined' };
}

/** Unified acceptance rule: drop overlaps within hard caps, or keep overlaps equal with >= minSavingMin saved. */
function evaluateVerdict(args) {
  const { current, planned, minSavingMin, currentOverlaps = 0, plannedOverlaps = 0, returnByMin = null, budgetExceeded = false } = args;
  if (budgetExceeded) return { accepted: false, reason: 'search_budget_exceeded' };
  if (!planned) return { accepted: false, reason: 'no_feasible_order' };
  if (plannedOverlaps > currentOverlaps) return { accepted: false, reason: 'overlaps_increased' };
  if (args.joinAllowanceMin != null) return joinVerdict(args);
  const returnOk = returnsInTime(planned, returnByMin);
  if (current.driveMin - planned.driveMin >= minSavingMin && planned.endMin <= current.endMin && returnOk) {
    return { accepted: true, reason: 'accepted' };
  }
  if (clearsOverlapWithinBounds(args)) return { accepted: true, reason: 'overlap_cleared' };
  return { accepted: false, reason: 'saving_below_floor' };
}

// Each search gets its own step allowance. planDay reports the total, and `cutShort` when any search was stopped.
function searchWithAllowance(ctx, search) {
  ctx.spentIterations += ctx.iterations;
  ctx.iterations = 0;
  ctx.iterationLimitExceeded = false;
  const plan = search(ctx);
  ctx.cutShort = ctx.cutShort || ctx.iterationLimitExceeded;
  return plan;
}

/**
 * One search of the day. Up to exactLimit stops every order is tried; when the step limit cuts that short, the
 * quick local search plans the day as well and the better plan of the two is kept. A day is never left without
 * a plan only because the exact search was stopped (2026-12-21: Dec 30 failed five nights that way).
 */
function searchOnce(ctx) {
  if (ctx.n > ctx.opts.exactLimit) return searchWithAllowance(ctx, localSearch);
  const exact = searchWithAllowance(ctx, exhaustiveSearch);
  if (!ctx.iterationLimitExceeded) return exact;
  const quick = searchWithAllowance(ctx, localSearch);
  return !exact || (quick && betterPlan(ctx, quick, exact)) ? quick : exact;
}

function searchBestPlan(ctx) {
  if (ctx.overlapLimit == null) return searchOnce(ctx);
  ctx.preferOwnHour = true;
  const keepBest = searchOnce(ctx);
  ctx.preferOwnHour = false;
  const flexBest = searchOnce(ctx);
  return !keepBest || (flexBest && betterPlan(ctx, flexBest, keepBest)) ? flexBest : keepBest;
}

/**
 * @param {{stops: object[], origin: {lat:number,lng:number}, departureMin: number,
 *          legMin: (a: object, b: object) => number, options?: object}} input
 * @returns {{current: object, best: object|null, accepted: boolean, reason: string,
 *            savedMin: number, changes: {id: string, fromMin: number, toMin: number}[]}}
 */
function planDay({ stops, origin, departureMin, legMin, options = {} }) {
  const ctx = buildContext(stops, origin, departureMin, legMin, options);
  const current = chooseCurrent(ctx, options.baselines);
  const currentOverlaps = countIllegalOverlaps(stops, current.slots, ctx.opts.maxPerHour, ctx.blockedHours);
  const fixedOverlaps = countIllegalOverlaps(stops.filter((s) => !s.movable), current.slots, ctx.opts.maxPerHour, ctx.blockedHours);
  Object.assign(ctx, {
    currentPlan: current, currentDriveMin: current.driveMin, currentOverlaps, fixedOverlaps,
    dayEndMin: current.endMin, maxReturnAtMin: ctx.opts.returnByMin,
  });
  attachJoinLimits(ctx, current);
  if (ctx.opts.overlapClearAllowanceMin != null && currentOverlaps > fixedOverlaps) {
    ctx.overlapLimit = current.driveMin + ctx.opts.overlapClearAllowanceMin;
    ctx.maxOverlapClearHouseholds = ctx.opts.maxMovedHouseholdsPerOverlap * (currentOverlaps - fixedOverlaps);
    ctx.dayEndMin = computeOverlapMaxServiceEndMin(current.endMin, ctx.opts);
    ctx.maxReturnAtMin = computeOverlapMaxReturnAtMin(current.returnAtMin, ctx.opts);
  }
  if (ctx.opts.packAllowanceMin != null) ctx.packLimit = current.driveMin + ctx.opts.packAllowanceMin;
  else ctx.qualifyDriveLimit = current.driveMin - ctx.opts.minSavingMin;
  attachEarliestLongSlots(ctx);
  const found = searchBestPlan(ctx);
  const best = found ? describePlan(ctx, found) : null;
  const plannedOverlaps = best ? countIllegalOverlaps(stops, best.slots, ctx.opts.maxPerHour, ctx.blockedHours) : currentOverlaps;
  const movedHouseholds = best ? countMovedHouseholds(stops, best.slots) : 0;
  const verdict = evaluateVerdict(verdictInputForCtx(ctx, best, plannedOverlaps, movedHouseholds, !best && ctx.cutShort));
  return {
    current,
    best,
    ...verdict,
    currentOverlaps, plannedOverlaps, movedHouseholds, searchIterations: ctx.spentIterations + ctx.iterations, cutShort: ctx.cutShort,
    ...joinSplits(ctx, best),
    savedMin: best ? current.driveMin - best.driveMin : 0,
    grandfathered: [...ctx.grandfathered].sort((a, b) => a - b).map((i) => ctx.stops[i].id),
    changes: found && verdict.accepted ? slotChanges(ctx, found) : [],
  };
}

module.exports = {
  planDay, DEFAULT_OPTIONS, LAWN_MORNING_PENALTY_MIN, MAX_LAWN_MORNING_PENALTY_MIN,
  OVERLAP_CLEAR_MAX_EXTRA_DRIVE_MIN, OVERLAP_CLEAR_MAX_EXTRA_END_MIN,
  OVERLAP_CLEAR_MAX_HOUSEHOLDS_PER_OVERLAP, JOIN_MAX_EXTRA_MIN, JOIN_MAX_HOUSEHOLDS_PER_STAY, countSplitStays, countIllegalOverlaps, countMovedHouseholds,
  computeOverlapMaxServiceEndMin, computeOverlapMaxReturnAtMin, evaluateVerdict,
};
