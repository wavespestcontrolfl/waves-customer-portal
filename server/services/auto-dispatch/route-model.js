/**
 * Shared placement route-cost model — PURE (no DB/I/O), unit-testable.
 *
 * GATE_AUTO_DISPATCH_SHARED_MODEL (owner-approved 2026-09-26, dispatch
 * backlog item 3): the CURRENT placement and every CANDIDATE placement score
 * on ONE model — the calibrated drive-time estimator auto-dispatch/geo.js's
 * driveMin wraps (route-optimizer's model — no Google/Distance Matrix calls)
 * plus the owner planning-minutes table
 * (scheduling/planning-minutes.js), applied to EVERY stop in the day's chain
 * — including the moving visit itself.
 *
 * That last point is the one deliberate difference from the general
 * arrival-route placement contract (scheduling/arrival-route.js
 * buildPlacementTarget): a fresh booking/reschedule exempts the stop BEING
 * PLACED from planning minutes because its duration is already the caller-
 * resolved allowance. Auto-dispatch moves an EXISTING recurring visit with a
 * known planning-minutes category, and the 2026-09-26 incident traced part
 * of its false "improvement" scores to exactly this asymmetry: candidates
 * (via the capacity-mode arrival-route simulation) planned every OTHER stop
 * at its owner minutes but charged the mover its full estimate/default
 * (60 min), while the CURRENT placement used plain haversine and charged
 * nothing at all. This module gives both sides the same arithmetic.
 */
const {
  workDuration, currentOrder, effectiveWindowRange, isCoVisitPair, startCoVisitChain, advanceCoVisit,
} = require('../route-reorder-window-fit');
const { normalizeRampMinutes } = require('../scheduling/tech-ramp');
const { hasBlockCoords } = require('../scheduling/day-blocks');
const { driveMin, haversine, HQ } = require('./geo');

const DEFAULT_DURATION_MINUTES = 60;

// "Same area" for the day-clustering term (owner directive 2026-09-26): a
// short local hop, not a cross-town drive. Kept as a plain mile radius (not
// minutes) so the term never depends on the drive-time model.
const CLUSTER_RADIUS_MILES = 3;

/**
 * Minutes a stop keeps a technician on site for THIS model: the canonical
 * route work duration (route-reorder-window-fit.js workDuration — the owner
 * planning table when it names the service, else the legacy rule: the larger
 * of the stored window span and the estimate, else 60; Codex r2: reuse it,
 * never re-derive it). Charged to EVERY stop passed in, including the moving
 * visit — see the module doc for why that is a deliberate departure from
 * planning-minutes.js's general `planning_exempt` convention.
 */
function stopPlanningMinutes(stop) {
  if (!stop) return DEFAULT_DURATION_MINUTES;
  return workDuration({ ...stop, planning_exempt: false }, DEFAULT_DURATION_MINUTES);
}

/** Total drive minutes for home -> ordered stops -> home, using the calibrated
 *  chain model (geo.js's driveMin) — a plain point-to-point sum, never a
 *  Google/traffic call. `home` is where the technician's day starts and ends
 *  (GATE_TECH_START_POINTS: the tech's start point); omitted, the office. */
function chainDriveMinutes(orderedGeos, home = HQ) {
  const points = [home, ...(orderedGeos || []).filter(Boolean), home];
  let total = 0;
  for (let i = 0; i < points.length - 1; i += 1) total += driveMin(points[i], points[i + 1]);
  return total;
}

/** Whole minutes of driving one more stop adds to a day, at a FIXED start time: the stops run in start order, with
 *  and without it. `dayStops` and `stop` are { startMin, point }. Never negative. */
function addedDriveAtStart(dayStops, stop, home = HQ) {
  const drive = (stops) => chainDriveMinutes([...stops].sort((a, b) => a.startMin - b.startMin).map((s) => s.point), home);
  return Math.max(0, Math.round(drive([...dayStops, stop]) - drive(dayStops)));
}

function sumPlanningMinutes(stops) {
  return (stops || []).reduce((sum, s) => sum + stopPlanningMinutes(s), 0);
}

function hhmmFromMin(min) {
  return `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`;
}

function hhmmToMin(t) {
  if (!t) return null;
  const [h, m] = String(t).split(':').map(Number);
  return Number.isNaN(h) ? null : h * 60 + (m || 0);
}

// Insert a moved standalone candidate at the exact route position chosen by
// arrival-route.js (slot.route_order_ids from findCapacitySlots) so overlapping
// 2-hour arrival windows price the exact same neighbours that placeMovedVisit
// will write. Falls back to chronological arrival-window insertion when the
// stop set doesn't match every stop in `sequence`.
function stopRankIn(stop, rank) {
  if (stop.id != null && rank.has(String(stop.id))) return rank.get(String(stop.id));
  for (const id of stop.memberIds || []) if (rank.has(String(id))) return rank.get(String(id));
  for (const id of stop.coIds || []) if (rank.has(String(id))) return rank.get(String(id));
  return null;
}

function physicalStopIndexById(phys) {
  const map = new Map();
  phys.forEach((s, idx) => {
    if (s.id != null) map.set(String(s.id), idx);
    for (const id of s.memberIds || []) map.set(String(id), idx);
    for (const id of s.coIds || []) map.set(String(id), idx);
  });
  return map;
}

// Verify a 1-to-1 contiguous physical-stop correspondence between `stops` and
// the solver's `routeOrderIds` (which flattens multi-row groups to every member ID),
// keeping existing stops in their relative order so the 3 neighboring legs around
// the candidate are the only legs changed for road confirmation.
function routeOrderCovers(stops, routeOrderIds) {
  if (!Array.isArray(routeOrderIds) || !routeOrderIds.length) return false;
  const phys = physicalStops(stops);
  const byId = physicalStopIndexById(phys);
  const seenIds = new Set();
  let lastIdx = -1;
  let nextExpected = 0;
  let candCount = 0;
  for (const raw of routeOrderIds) {
    const id = String(raw);
    if (id === '__candidate__') {
      candCount += 1;
      lastIdx = -1;
      continue;
    }
    const idx = byId.get(id);
    if (idx == null || seenIds.has(id)) return false;
    if (idx !== lastIdx) {
      if (idx !== nextExpected) return false;
      lastIdx = idx;
      nextExpected += 1;
    }
    seenIds.add(id);
  }
  return candCount === 1 && nextExpected === phys.length && seenIds.size === byId.size;
}

function insertByRouteOrder(sequence, unit, routeOrderIds) {
  if (!Array.isArray(routeOrderIds) || !routeOrderIds.length) return insertByWindow(sequence, unit);
  const rank = new Map(routeOrderIds.map((id, i) => [String(id), i]));
  const candRank = rank.get('__candidate__');
  if (candRank == null) return insertByWindow(sequence, unit);
  const tagged = [];
  for (let i = 0; i < sequence.length; i += 1) {
    const r = stopRankIn(sequence[i], rank);
    if (r == null) return insertByWindow(sequence, unit);
    tagged.push({ stop: sequence[i], r, idx: i });
  }
  tagged.push({ stop: unit, r: candRank, idx: sequence.length });
  tagged.sort((a, b) => a.r - b.r || a.idx - b.idx);
  return tagged.map((t) => t.stop);
}

// Insert a moved standalone candidate at its arrival-window position in
// `sequence` (before the first stop whose window starts strictly later,
// matching arrival-route.js placeMovedVisit / timeFallbackOrder), instead of
// appending an unsequenced stop at COALESCE(route_order, 999) behind every
// numbered stop on the destination day.
function insertByWindow(sequence, unit) {
  const unitStart = Number.isFinite(unit.startMin) ? unit.startMin : hhmmToMin(unit.window_start);
  if (!Number.isFinite(unitStart)) return [...sequence, unit];
  const idx = sequence.findIndex((s) => {
    const sStart = Number.isFinite(s.startMin) ? s.startMin : hhmmToMin(s.window_start);
    return Number.isFinite(sStart) && sStart > unitStart;
  });
  if (idx < 0) return [...sequence, unit];
  return [...sequence.slice(0, idx), unit, ...sequence.slice(idx)];
}

// The keys the canonical sequence reads (route_order, window_start,
// created_at, id): a stop given only a `startMin` reads it as its start.
function withSequenceKeys(stop) {
  if (stop.window_start || !Number.isFinite(stop.startMin)) return stop;
  return { ...stop, window_start: hhmmFromMin(stop.startMin) };
}

/**
 * One visit_id group as ONE stop in the dispatch sequence — the rule both
 * the day's stationary groups and the moving unit use (Codex r5): the member
 * with the earliest canonical key (currentOrder: COALESCE(route_order, 999),
 * window_start, created_at, id) places the group, the first member with a
 * location locates it, and its members' work is SUMMED (arrival-route.js
 * groupRouteStops' contract).
 */
function groupUnit(members) {
  const ordered = currentOrder(members.map(withSequenceKeys));
  const located = ordered.find((m) => m.geo);
  return {
    ...ordered[0],
    geo: located ? located.geo : null,
    minutes: sumPlanningMinutes(ordered),
    memberIds: ordered.map((m) => m.id),
  };
}

/**
 * The day's PHYSICAL stops, in the sequence dispatch runs them
 * (route-reorder-window-fit.js currentOrder — Codex r4). Each carries
 * `minutes`, its on-site time. Rows collapse into one physical stop two
 * ways, each with the canonical duration rule:
 *   - a visit_id group (combo lawn+pest, etc.) — groupUnit;
 *   - a legacy null-visit_id co-visit — a row adjacent to the previous row
 *     that isCoVisitPair accepts (same customer, promised window, premise and
 *     coordinates) — merged with the co-visit duration rule
 *     (startCoVisitChain / advanceCoVisit: real estimates summed, floored by
 *     the longest window-derived duration — never a phantom extra hour).
 * Codex r1 / r3 / r4 / r5.
 */
function physicalStops(stops) {
  const units = [];
  const groups = new Map();
  for (const row of (stops || []).filter(Boolean).map(withSequenceKeys)) {
    if (row.visit_id == null) { units.push(row); continue; }
    const key = String(row.visit_id);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  for (const members of groups.values()) units.push(groupUnit(members));
  const out = [];
  let prevRow = null;
  for (const unit of currentOrder(units)) {
    const last = out[out.length - 1];
    if (!unit.memberIds && prevRow && last.coChain && isCoVisitPair(effectiveWindowRange, prevRow, unit)) {
      last.coChain = advanceCoVisit({ clock: 0, ...last.coChain }, unit);
      last.minutes = last.coChain.coMerged;
      last.geo = last.geo || unit.geo;
      last.coIds.push(unit.id);
    } else {
      // coIds: every row this stop stands for when it is a co-visit chain, so a
      // caller never has to guess which rows were folded in.
      out.push(unit.memberIds ? { ...unit, coChain: null } : { ...unit, minutes: stopPlanningMinutes(unit), coChain: startCoVisitChain(unit), coIds: [unit.id] });
    }
    prevRow = unit.memberIds ? null : unit;
  }
  return out;
}

// The day's chain WITH the moving visit: the whole chain sorted by the
// canonical dispatch comparator (currentOrder), exactly as dispatch will run
// it (Codex r4 + pre-push P1: an unsequenced visit runs after every
// sequenced stop, not by its time). The visit sits at its scored start (the
// candidate's, or its current one) and carries the route_order it will
// actually have; a grouped visit's `unitMembers` carry theirs, and the unit
// takes its place in the sequence by groupUnit — the same rule as any
// stationary group (Codex r5: a sibling with a lower route_order places it).
function chainWithVisit(sequence, visit) {
  const own = Number.isFinite(visit.startMin) ? { ...visit, window_start: hhmmFromMin(visit.startMin) } : withSequenceKeys(visit);
  const unit = visit.unitMembers && visit.unitMembers.length ? groupUnit([own, ...visit.unitMembers]) : own;
  if (visit.insertByTime === true) {
    return Array.isArray(visit.routeOrderIds) ? insertByRouteOrder(sequence, unit, visit.routeOrderIds) : insertByWindow(sequence, unit);
  }
  return currentOrder([...sequence, unit]);
}

/**
 * Route cost of a technician-day's stop chain WITH and WITHOUT one visit —
 * the shared measure the current placement and every candidate score
 * against. `otherStops` is the day's OTHER stops (never the visit itself),
 * each `{ geo, startMin }`; `visit` is `{ geo, startMin }` for the position
 * being scored (the visit's CURRENT window for the current placement, or a
 * candidate's window for a candidate). Stops are chained in window-start
 * order (the day's real/promised sequence) — this measures the visit's
 * marginal drive contribution, never a re-optimized stop order.
 *
 * Returns the SAME `detourMinutes` quantity for a current placement (its
 * removal savings) and a candidate (its insertion cost), so the two are
 * finally comparable on one scale (root cause b of the 2026-09-26 incident).
 *
 * `routeTimeWithMinutes` / `routeTimeWithoutMinutes` are the day's route
 * time: the drive chain plus stopPlanningMinutes for EVERY stop — the
 * existing stops and, in the "with" figure, the moving visit and any
 * `visit.unitMembers` (group members at the same stop, moving with it; they
 * add service minutes but no drive) (Codex r1: the model documented drive +
 * service minutes but charged drive only).
 * scoring.js reads `routeTimeWithMinutes` (as `route_minutes`) for its
 * workload term, so a heavier day by the owner planning table scores worse.
 * `detourMinutes` stays pure drive: scoring.js's route-efficiency cap
 * (DETOUR_CAP_MIN, 45 min) is calibrated on drive, and the mover's own
 * service minutes are identical for the current placement and every
 * candidate, so adding them there would only saturate that cap.
 *
 * `home` (default the office) is where the technician's day starts and ends:
 * both ends of every chain, and the first/last neighbour of an end stop.
 */
function physicalChainStopCount(chain) {
  let count = 0;
  let prev = null;
  for (const stop of chain) {
    const sameCoVisit = prev && !stop.memberIds && !prev.memberIds
      && isCoVisitPair(effectiveWindowRange, prev, stop);
    if (!sameCoVisit) count += 1;
    prev = stop;
  }
  return count;
}

function stopStartMinutes(stop) {
  if (Number.isFinite(stop?.startMin)) return stop.startMin;
  return hhmmToMin(stop?.window_start);
}

function mergeLocatedBlocksIntoChain(chain, locatedBlocks) {
  const valid = (locatedBlocks || []).filter(hasBlockCoords)
    .sort((a, b) => a.startMin - b.startMin || a.endMin - b.endMin);
  if (!valid.length) return chain;
  const out = [...chain];
  for (const b of valid) {
    const entry = {
      id: `block:${b.id ?? b.startMin}`,
      isLocatedBlock: true,
      startMin: b.startMin,
      minutes: Math.max(0, b.endMin - b.startMin),
      geo: { lat: Number(b.lat), lng: Number(b.lng), isLocatedBlock: true },
    };
    let insertAt = 0;
    for (let i = 0; i < out.length; i += 1) {
      const sMin = stopStartMinutes(out[i]);
      if (Number.isFinite(sMin) && sMin < b.startMin) insertAt = i + 1;
    }
    out.splice(insertAt, 0, entry);
  }
  return out;
}

function locatedBlockMinutes(locatedBlocks) {
  return (locatedBlocks || [])
    .filter((b) => Number.isFinite(b?.startMin) && Number.isFinite(b?.endMin) && b.endMin > b.startMin)
    .reduce((sum, b) => sum + (b.endMin - b.startMin), 0);
}

function routeCost(otherStops, visit, home = HQ, options = {}) {
  const ramp = normalizeRampMinutes(options?.rampExtraMinutes);
  const locatedBlocks = (options?.locatedBlocks || []).filter(hasBlockCoords);
  const blockMinutes = locatedBlockMinutes(locatedBlocks);
  const sequence = physicalStops(otherStops);
  const seqWithBlocks = mergeLocatedBlocksIntoChain(sequence, locatedBlocks);
  const driveWithoutMinutes = chainDriveMinutes(seqWithBlocks.map((s) => s.geo), home);
  // Every other physical stop is on-site time plus one Month-1 ramp buffer.
  const otherBaseMinutes = sequence.reduce((sum, s) => sum + s.minutes, 0);
  const otherServiceMinutes = otherBaseMinutes + sequence.length * ramp;
  const routeTimeWithoutMinutes = driveWithoutMinutes + otherServiceMinutes + blockMinutes;
  if (!visit || !visit.geo) {
    return {
      driveWithoutMinutes,
      driveWithMinutes: driveWithoutMinutes,
      detourMinutes: 0,
      routeTimeWithoutMinutes,
      routeTimeWithMinutes: routeTimeWithoutMinutes,
    };
  }
  const chain = chainWithVisit(sequence, visit);
  const chainWithBlocks = mergeLocatedBlocksIntoChain(chain, locatedBlocks);
  const driveWithMinutes = chainDriveMinutes(chainWithBlocks.map((s) => s.geo), home);
  // Charge the larger of (a) marginal detour in the solver's baseline order
  // (so stale-order repairs never hide candidate detour) and (b) total added
  // drive over the original stored order (so a longer reorder never looks free).
  const baselineDrive = Array.isArray(visit.routeOrderIds)
    ? chainDriveMinutes(
      mergeLocatedBlocksIntoChain(
        chain.filter((s) => s.id !== visit.id && !(s.memberIds || []).includes(visit.id)),
        locatedBlocks,
      ).map((s) => s.geo),
      home,
    )
    : driveWithoutMinutes;
  // Charge one ramp per physical stop in the combined chain so merging into an
  // existing legacy co-visit adds only a single buffer for that physical stop.
  const visitBaseMinutes = stopPlanningMinutes(visit) + sumPlanningMinutes(visit.unitMembers);
  const routeTimeWithMinutes = driveWithMinutes + otherBaseMinutes + visitBaseMinutes + physicalChainStopCount(chain) * ramp + blockMinutes;
  const detourMinutes = Math.max(0, driveWithMinutes - baselineDrive, driveWithMinutes - driveWithoutMinutes);
  return {
    driveWithoutMinutes, driveWithMinutes, detourMinutes, routeTimeWithoutMinutes, routeTimeWithMinutes,
    neighbours: neighboursOf(chainWithBlocks, visit, home),
  };
}

// The located stops the van drives from and to around the visit in `chain`
// (the day's home at either end: the office, or the tech's start point): the three legs the detour is made of, so a
// caller can price the same detour on another estimator (road-check.js).
function neighboursOf(chain, visit, home = HQ) {
  const located = chain.filter((s) => s.geo);
  const at = located.findIndex((s) => s.id === visit.id || (s.memberIds || []).includes(visit.id));
  if (at < 0) return null;
  return { prev: (located[at - 1] || { geo: home }).geo, stop: located[at].geo, next: (located[at + 1] || { geo: home }).geo };
}

function stopIdsOf(stop) {
  if (!stop) return [];
  const raw = stop.memberIds || stop.coIds || (stop.id != null ? [stop.id] : []);
  return raw.filter((id) => id != null).map(String);
}

// Immediate prev/next stop IDs around `visit` in the placed chain (keeps
// unlocated stops in place so an unlocated stop between two co-located
// visits is never silently skipped as adjacent).
function adjacentRouteStopIds(otherStops, visit) {
  if (!visit) return { prevIds: [], nextIds: [] };
  const chain = chainWithVisit(physicalStops(otherStops), visit);
  const at = chain.findIndex((s) => s.id === visit.id || (s.memberIds || []).includes(visit.id));
  if (at < 0) return { prevIds: [], nextIds: [] };
  return {
    prevIds: stopIdsOf(chain[at - 1]),
    nextIds: stopIdsOf(chain[at + 1]),
  };
}

/**
 * "Same area already on that day" — the share (0..1) of `otherStops` within
 * CLUSTER_RADIUS_MILES of `geo`. Replaces the stop-count density term (same
 * 10-point weight in scoring.js) with a measure of whether the visit is
 * actually clustered with the day's other work, not just how BUSY the day
 * is. An empty day (no other stops) scores 0 — there is nothing to cluster
 * with, same as the legacy density term's empty-day floor. Shares are of
 * PHYSICAL stops (physicalStops: a visit group is one), and a stop with no
 * known location still counts in the denominator as not nearby (Codex r3) —
 * it is real work somewhere, and dropping it would read one located
 * neighbour on a day of coordless stops as a fully clustered day.
 */
function clusterShare(otherStops, geo) {
  if (!geo || !otherStops || !otherStops.length) return 0;
  const stops = physicalStops(otherStops);
  if (!stops.length) return 0;
  const nearby = stops.filter((s) => s.geo && haversine(s.geo.lat, s.geo.lng, geo.lat, geo.lng) <= CLUSTER_RADIUS_MILES).length;
  return Math.max(0, Math.min(1, nearby / stops.length));
}

module.exports = {
  CLUSTER_RADIUS_MILES,
  stopPlanningMinutes,
  chainDriveMinutes,
  addedDriveAtStart,
  routeCost,
  routeOrderCovers,
  adjacentRouteStopIds,
  clusterShare,
  physicalStops,
  _internals: { physicalStops, chainWithVisit, insertByWindow, insertByRouteOrder, groupUnit, sumPlanningMinutes },
};
