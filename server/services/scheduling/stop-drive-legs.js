// Drive minutes into and out of each stop on a technician's day, for the
// admin schedule's "~N min from last stop / ~N min to next" labels (owner ask
// 2026-10-03). DISPLAY ONLY: the straight-line estimate (driveMin, no paid
// routing call), nothing written, no stop reordered.
//
// Order is the one the day list shows: the tie-proximity displayOrder when
// stamped, else window start, then route_order. Rows of one physical stop (a
// visit group, or two services at the same coordinates) share their legs and
// never get a leg between each other. A cancelled, skipped or no-show row is
// not a stop. A missing coordinate yields null on its legs — never a 0 that would
// read as "next door".

const { driveMin } = require('../auto-dispatch/geo');
const { etParts } = require('../../utils/datetime-et');
const { premiseStampConflicts } = require('../stamped-address');
const RouteOptimizer = require('../route-optimizer');
const {
  simulateArrivalRoute, effectiveWindowRange, baseWorkDuration, workDuration, startCoVisitChain, advanceCoVisit,
} = require('../route-reorder-window-fit');
const { normalizeRampMinutes } = require('./tech-ramp');
const { LOCATED_BLOCK_ARRIVAL_GRACE_MIN, DEFAULT_REMINDER_DURATION_MIN } = require('./day-blocks');

// Visits the tech will not drive to.
const NOT_A_STOP = new Set(['cancelled', 'skipped', 'no_show']);

function minutesOf(hhmm) {
  const m = /^(\d{1,2}):(\d{2})/.exec(String(hhmm || ''));
  return m ? Number(m[1]) * 60 + Number(m[2]) : Infinity;
}

function hhmmOf(min) {
  return `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`;
}

// The tie-proximity rule (schedule-tie-proximity.js hasCoords): a 0/0 pin
// is a failed geocode, never a place.
function hasGeo(s) {
  const lat = Number(s?.lat);
  const lng = Number(s?.lng);
  return s?.lat != null && s?.lng != null && Number.isFinite(lat) && Number.isFinite(lng) && lat !== 0 && lng !== 0;
}

// One day-feed row as the route simulator reads a scheduled_services row,
// so its work comes from the same workDuration (owner planning minutes
// under GATE_SCHEDULING_CAPACITY, else window span or stored estimate).
function simRow(s) {
  return {
    id: s.id,
    window_start: s.windowStart,
    window_end: s.windowEnd,
    estimated_duration_minutes: 'rawEstimateMinutes' in s ? s.rawEstimateMinutes : s.estimatedDuration,
    service_type: s.serviceTypeRaw || s.serviceType,
    is_recurring: s.isRecurring === true,
    is_callback: s.isCallback === true,
    followup_included: s.followupIncluded === true || s.followup_included === true,
    notes: s.notes ?? null,
    status: s.status,
    ...(s.planning_exempt === true ? { planning_exempt: true } : {}),
    ramp_extra_minutes: normalizeRampMinutes(s.ramp_extra_minutes ?? s.rampExtraMinutes),
    ...(s.propertySizing || s.property_sizing ? { property_sizing: s.propertySizing || s.property_sizing } : {}),
    ...(s.isNewVisit === true || s.is_new_visit === true ? { is_new_visit: true } : {}),
  };
}

function premiseOf(s) {
  const p = s.premise || {};
  return { service_address_line1: p.line1, service_address_line2: p.line2, service_address_city: p.city, service_address_zip: p.zip };
}

// isCoVisitPair's rule on day-feed rows: no visit group on either side, the
// same customer, the same promised window, the same pin and the same
// premise by the canonical rule (premiseStampConflicts: "St." = "Street",
// ZIP = ZIP+4). A row without a street line is unknown, not a pair.
function coVisitPair(a, b) {
  if (a.visitId || b.visitId) return false;
  if (a.customerId == null || String(a.customerId) !== String(b.customerId)) return false;
  if (minutesOf(a.windowStart) !== minutesOf(b.windowStart)) return false;
  if (!samePlace(a, b)) return false;
  if (!a.premise?.line1 || !b.premise?.line1) return false;
  return !premiseStampConflicts(premiseOf(a), premiseOf(b));
}

// When a loose row can start. A job shown beside the first one it is linked with at this home (schedule-tie-proximity.js
// linkedBeside) is worked in the same stay: from that one's start, and still late only past its own window.
function besideRange(m, row, members) {
  const first = m.linkedBeside && members.find((other) => other.id === m.linkedBeside);
  if (!first) return { start: minutesOf(m.windowStart) };
  const start = minutesOf(first.windowStart);
  return { start, range: { startMin: start, endMin: effectiveWindowRange(row).endMin } };
}

// A stop's work as the simulator's pieces, in day order, each keeping its
// own promised window (a 13:00 visit at the same pin as a 09:00 one still
// waits for 13:00): a visit group is one piece that sums its rows
// (arrival-route.js groupRouteStops); a run of co-visit rows is one piece
// (startCoVisitChain/advanceCoVisit, so two span-only rows sharing an hour
// stay one hour); every other row is its own piece.
function stopPieces(members) {
  const pieces = [];
  const byVisit = new Map();
  let chain = null;
  let prevLoose = null;
  for (const m of members) {
    const row = simRow(m);
    if (m.visitId) {
      chain = null;
      prevLoose = null;
      if (!byVisit.has(m.visitId)) {
        const piece = { id: m.id, rows: [], open: false, ids: [], all: [] };
        byVisit.set(m.visitId, piece);
        pieces.push(piece);
      }
      byVisit.get(m.visitId).rows.push(row);
      byVisit.get(m.visitId).all.push(m.id);
      if (NOT_REACHED.has(m.status)) { byVisit.get(m.visitId).open = true; byVisit.get(m.visitId).ids.push(m.id); }
      continue;
    }
    if (chain && coVisitPair(prevLoose, m)) {
      chain.state = advanceCoVisit(chain.state, row);
      chain.work = chain.state.coMerged;
      if (NOT_REACHED.has(m.status)) { chain.open = true; chain.ids.push(m.id); }
      chain.all.push(m.id);
    } else {
      const state = { ...startCoVisitChain(row), arrivalMin: 0 };
      state.clock = state.coMerged;
      const open = NOT_REACHED.has(m.status);
      chain = { id: m.id, ...besideRange(m, row, members), work: state.coMerged, state, open, ids: open ? [m.id] : [], all: [m.id] };
      pieces.push(chain);
    }
    prevLoose = m;
  }
  // A visit group runs its rows in turn and must keep every member's
  // promise: groupRouteStops' arrival range (each member's window, shifted
  // by the work before it; one shared range when all share an arrival).
  for (const piece of pieces) {
    if (!piece.rows) continue;
    const rows = [...piece.rows].sort((x, y) => minutesOf(x.window_start) - minutesOf(y.window_start));
    const shared = rows.every((r) => String(r.window_start) === String(rows[0].window_start));
    let work = 0;
    let ramp = 0;
    let startMin = -Infinity;
    let endMin = Infinity;
    for (const r of rows) {
      const range = effectiveWindowRange(r);
      const offset = shared ? 0 : work;
      startMin = Math.max(startMin, range.startMin - offset);
      endMin = Math.min(endMin, range.endMin - offset);
      const base = baseWorkDuration(r);
      work += base;
      ramp = Math.max(ramp, normalizeRampMinutes(r.ramp_extra_minutes));
    }
    piece.start = minutesOf(rows[0].window_start);
    piece.work = work + ramp;
    piece.range = endMin >= startMin ? { startMin, endMin } : null;
    // No single arrival keeps every promise (09:00 and 13:00 members): run
    // each member as its own zero-drive piece, so the tech waits for 13:00.
    if (!piece.range) {
      piece.split = rows.map((r) => ({
        id: r.id, start: minutesOf(r.window_start), work: workDuration(r), range: null,
        open: NOT_REACHED.has(r.status), ids: NOT_REACHED.has(r.status) ? [r.id] : [], all: [r.id],
      }));
    }
  }
  // Day order across every piece at the pin: a loose 10:00 visit between a
  // split group's 09:00 and 13:00 members is worked in between, not after.
  return pieces.flatMap((p) => p.split || [p])
    .map((p, i) => ({ p, i }))
    .sort((x, y) => (x.p.start - y.p.start) || (x.i - y.i))
    .map(({ p }) => p);
}

// One simulator row per piece of work, at its stop's pin.
function seqRow(id, p, st) {
  return {
    id,
    arrivalRange: p.range || st.anchor?.arrivalRange || null,
    window_start: hhmmOf(p.start),
    estimated_duration_minutes: p.work,
    memberIds: [p.id],
    lat: st.anchor.lat,
    lng: st.anchor.lng,
  };
}

// The booked plan (any day but today): the day starts at the first stop at
// its booked time and every piece, reached or not, takes its planned work.
// The legs are the ones the lines show (0 between pieces of one stop).
// After a leg that cannot be measured, arrivals are unknown: no lateness
// from there on.
function planRoute(stops, legs) {
  const unknown = legs.findIndex((l) => l == null);
  const upTo = unknown === -1 ? stops.length : unknown + 1;
  if (upTo < 1) return null;
  const seq = [];
  const legIn = new Map();
  // Every piece of a stop answers for its card: a later piece that misses
  // its own promise (a split visit's 13:00 member) still makes it late.
  const piecesOf = new Map();
  // Every row of each piece (reached or not), for the planned-blocks view.
  const membersOf = new Map();
  const pieceOf = new Map();
  stops.slice(0, upTo).forEach((st, i) => {
    piecesOf.set(st.legs[0].id, []);
    stopPieces(st.members).forEach((p, j) => {
      const id = `${i}:${j}`;
      // Only work the tech has not reached can still run late.
      if (p.open) piecesOf.get(st.legs[0].id).push({ id, ids: p.ids });
      membersOf.set(id, p.all);
      pieceOf.set(id, p);
      if (j === 0 && i > 0) legIn.set(id, legs[i - 1]);
      seq.push(seqRow(id, p, st));
    });
  });
  return { seq, legIn, piecesOf, membersOf, pieceOf, startMin: minutesOf(seq[0].window_start) };
}

// Today (owner 2026-12-23): a stop is late when the tech, leaving now, would
// land past its 2-hour window: the clock plus the drive its line shows. Work
// still open at earlier stops is not added. A stop the tech is driving to or
// working, a stop whose drive cannot be measured and an elapsed reminder are
// not flagged.
function lateFromNow(stops, legs, now) {
  const { hour, minute } = etParts(now);
  const nowMin = hour * 60 + minute;
  const late = new Map();
  stops.forEach((st, i) => {
    const leg = legs[i - 1];
    if (leg == null || st.members.some((m) => UNDER_WAY.has(m.status))) return;
    const missed = stopPieces(st.members.filter((m) => (
      NOT_REACHED.has(m.status) && (!m._reminderRef || minutesOf(m.windowEnd) > nowMin)
    ))).map((p) => ({ ids: p.ids, range: arrivalRangeOf(seqRow(p.id, p, st)) }))
      .filter((p) => nowMin + leg > p.range.endMin)
      .sort((a, b) => a.range.endMin - b.range.endMin);
    if (!missed.length) return;
    const [{ range }] = missed;
    late.set(st.legs[0].id, {
      min: nowMin + leg - range.endMin,
      windowStart: hhmmOf(range.startMin),
      windowEnd: hhmmOf(range.endMin),
      ids: missed.flatMap((p) => p.ids),
    });
  });
  return late;
}

function arrivalRangeOf(row) {
  return row.arrivalRange || effectiveWindowRange(row);
}

// Minutes past each stop's 2-hour arrival window. Today reads the clock
// (lateFromNow). Any other day runs the booked plan through the shared route
// simulator (simulateArrivalRoute, reportLate), which carries every earlier
// delay forward and waits for each window to open.
function lateByStop(stops, legs, now, unlocatedBlocks = []) {
  if (now) return lateFromNow(stops, legs, now);
  const route = planRoute(stops, legs);
  if (!route) return new Map();
  const { seq, legIn, piecesOf } = route;
  const sim = simulateArrivalRoute(RouteOptimizer, arrivalRangeOf, seq, {
    startMin: route.startMin,
    origin: { lat: Number(seq[0].lat), lng: Number(seq[0].lng) },
    reportLate: true,
    blockedIntervals: unlocatedBlocks,
    legMinutes: (_prev, stop) => legIn.get(stop.id) ?? 0,
  });
  const lateById = new Map((sim?.arrivals || []).map((a) => [a.id, a.lateMinutes]));
  const rangeById = new Map(seq.map((row) => [row.id, arrivalRangeOf(row)]));
  // Per card: the largest lateness, the window it misses (the line names
  // it: a split visit's 13:00 member, or a visit group's shared range, is
  // not the card's own start + 2 h), and the unreached visits that carry it
  // (the phone drops the red once all of them are on the way).
  return new Map([...piecesOf].map(([cardId, pieces]) => {
    const late = pieces.filter((p) => (lateById.get(p.id) || 0) > 0);
    const worst = late.reduce((w, p) => (!w || lateById.get(p.id) > lateById.get(w.id) ? p : w), null);
    const missed = worst ? rangeById.get(worst.id) : null;
    return [cardId, {
      min: worst ? lateById.get(worst.id) : 0,
      windowStart: missed ? hhmmOf(missed.startMin) : null,
      windowEnd: missed ? hhmmOf(missed.endMin) : null,
      ids: late.flatMap((p) => p.ids),
    }];
  }));
}

// Visits the tech has not reached yet: only these can still run late.
const NOT_REACHED = new Set(['pending', 'confirmed', 'rescheduled']);

// Visits the tech is driving to or working now.
const UNDER_WAY = new Set(['en_route', 'on_site', 'in_progress']);

function samePlace(a, b) {
  return hasGeo(a) && hasGeo(b) && a.lat === b.lat && a.lng === b.lng;
}

// The drive between two stops, or null when either has no pin. Distinct
// pins are never "0 min" apart: the estimator rounds a very short hop to 0,
// so it floors at one minute.
function legBetween(a, b) {
  return hasGeo(a.anchor) && hasGeo(b.anchor) ? Math.max(1, driveMin(a.anchor, b.anchor)) : null;
}

function stopOrder(a, b) {
  // The tie-proximity order is the tech's whole displayed route (a 09:30
  // stop can run before a 09:00 one), so it wins outright when stamped.
  if (a.displayOrder != null && b.displayOrder != null) return a.displayOrder - b.displayOrder;
  return (minutesOf(a.windowStart) - minutesOf(b.windowStart))
    || ((a.routeOrder ?? Infinity) - (b.routeOrder ?? Infinity));
}

// A stop whose first card has no pin takes the first member's that has one.
function adoptPin(unit, s) {
  if (!hasGeo(unit.anchor) && hasGeo(s)) unit.anchor = s;
}

// The physical stops of a day, in the order the list shows. A visit group is
// one stop wherever its rows sort (route-model.js physicalStops groups every
// visit_id the same way): placed at its earliest member, located by its first
// member with a pin (groupUnit's rule). Its legs show on that earliest card
// only (`legs`): the list renders each member at its own time, so a later
// member's card would otherwise claim legs that point backwards. Then
// back-to-back stops at the same pin merge too (two services at one address
// without a group).
function buildStopUnits(rows, reminderMins = []) {
  const units = [];
  const groups = new Map();
  for (const s of [...rows].sort(stopOrder)) {
    const linked = units.find((unit) => unit.members[0].id === s.linkedBeside);
    if (linked) { linked.members.push(s); linked.legs.push(s); adoptPin(linked, s); continue; }
    if (!s.visitId) { units.push({ anchor: s, members: [s], legs: [s] }); continue; }
    const prev = groups.get(s.visitId);
    const prevMin = prev ? minutesOf(prev.members[prev.members.length - 1].windowStart) : Infinity;
    const split = prev && reminderMins.some((rm) => rm > prevMin && rm <= minutesOf(s.windowStart));
    if (!prev || split) {
      const anchor = prev && !hasGeo(s) && hasGeo(prev.anchor) ? { ...s, lat: prev.anchor.lat, lng: prev.anchor.lng } : s;
      const unit = { anchor, members: [], legs: [s] };
      groups.set(s.visitId, unit);
      units.push(unit);
    }
    const unit = groups.get(s.visitId);
    unit.members.push(s);
    adoptPin(unit, s);
  }
  return units;
}

function collapseSamePinStops(units) {
  const stops = [];
  for (const unit of units) {
    const last = stops[stops.length - 1];
    const canMerge = last && !last.anchor._reminderRef && !unit.anchor._reminderRef && samePlace(last.anchor, unit.anchor);
    if (canMerge) {
      last.members.push(...unit.members);
      last.legs.push(...unit.legs);
    } else stops.push(unit);
  }
  return stops;
}

function buildStops(rows) {
  return collapseSamePinStops(buildStopUnits(rows));
}

/**
 * Sets `driveFromPrevMin` / `driveToNextMin` (number or null) and
 * `firstStop` / `lastStop` in place on one technician's services. Each leg
 * in is also stamped once (`driveInShown`, on the stop's first card) with
 * the stop it comes from (`drivePrevName`) and `driveLateMin`: the minutes
 * past the customer's 2-hour arrival window (start + 120) the tech lands if
 * the previous stop ends as planned, else null, with that window as
 * `driveLateWindowStart` / `driveLateWindowEnd` ("HH:MM"). Pass `now` for
 * today's list: lateness is then the clock plus this drive, not the booked
 * plan. A leg that cannot be measured marks its stop's first
 * card `driveLegUnknown`.
 */
function clearDriveFields(item) {
  item.driveFromPrevMin = null;
  item.driveToNextMin = null;
  item.firstStop = false;
  item.lastStop = false;
  item.driveInShown = false;
  item.drivePrevName = null;
  item.driveLateMin = null;
  item.driveLateServiceIds = null;
  item.driveLateWindowStart = null;
  item.driveLateWindowEnd = null;
  item.driveLegUnknown = false;
}

function reminderToWaypoint(r) {
  const startMin = minutesOf(r.reminderTime);
  if (!Number.isFinite(startMin) || !hasGeo(r)) return null;
  const rawDur = Number(r.durationMinutes);
  const dur = Number.isFinite(rawDur) && rawDur >= 15 && rawDur <= 480 ? Math.round(rawDur) : DEFAULT_REMINDER_DURATION_MIN;
  const row = {
    id: `rem-waypoint:${r.id}`,
    _reminderRef: r,
    customerName: r.title || (r.kind === 'drive_by' ? 'Drive-by' : 'Reminder'),
    windowStart: hhmmOf(startMin),
    windowEnd: hhmmOf(Math.min(24 * 60, startMin + dur)),
    estimatedDuration: dur,
    rawEstimateMinutes: dur,
    planning_exempt: true,
    serviceType: r.kind === 'drive_by' ? 'Drive-by' : 'Reminder',
    lat: Number(r.lat),
    lng: Number(r.lng),
    status: r.status === 'completed' ? 'completed' : 'confirmed',
    checkOutTime: r.status === 'completed' ? (r.updatedAt || r.completedAt || null) : null,
    arrivalRange: { startMin, endMin: startMin + LOCATED_BLOCK_ARRIVAL_GRACE_MIN },
  };
  clearDriveFields(row);
  return row;
}

function stopSortAnchorMin(stop) {
  const m = stop?.members?.[0];
  if (!m) return Infinity;
  // Match the schedule list's chronological display order (`windowStart`) so
  // drive-leg arrows always follow the exact top-to-bottom sequence shown to
  // the tech and admin, even when morning visits run slightly behind schedule.
  const winMin = minutesOf(m.windowStart);
  if (Number.isFinite(winMin)) return winMin;
  if (Number.isFinite(m.plannedStopArrivalMin)) return m.plannedStopArrivalMin;
  if (Number.isFinite(m.plannedArrivalMin)) return m.plannedArrivalMin;
  return Infinity;
}

function mergeLocatedWaypoints(serviceUnits, locatedReminders) {
  const waypoints = (locatedReminders || []).map(reminderToWaypoint).filter(Boolean)
    .sort((a, b) => minutesOf(a.windowStart) - minutesOf(b.windowStart)
      || minutesOf(b.windowEnd) - minutesOf(a.windowEnd)
      || String(a._reminderRef?.id || a.id).localeCompare(String(b._reminderRef?.id || b.id)));
  if (!waypoints.length) return { stops: collapseSamePinStops(serviceUnits), waypoints: [] };
  const merged = [...serviceUnits];
  for (const wp of waypoints) {
    const wpMin = minutesOf(wp.windowStart);
    const unit = { anchor: wp, members: [wp], legs: [wp] };
    // Match simulateArrivalRoute's left-to-right insertion (`stepLocatedBeforeStop`):
    // advance past earlier stops AND earlier equal-time reminders (preserving
    // deterministic sorted order among equal-time reminders), stopping before any
    // equal-or-later service stop.
    let insertAt = 0;
    while (insertAt < merged.length) {
      const anchorMin = stopSortAnchorMin(merged[insertAt]);
      if (anchorMin < wpMin || (merged[insertAt].anchor._reminderRef && anchorMin === wpMin)) {
        insertAt += 1;
        continue;
      }
      break;
    }
    merged.splice(insertAt, 0, unit);
  }
  return { stops: collapseSamePinStops(merged), waypoints };
}

function copyWaypointFieldsToReminders(waypoints) {
  for (const wp of waypoints) {
    const ref = wp._reminderRef;
    if (!ref) continue;
    ref.driveFromPrevMin = wp.driveFromPrevMin;
    ref.driveToNextMin = wp.driveToNextMin;
    ref.firstStop = wp.firstStop;
    ref.lastStop = wp.lastStop;
    ref.driveInShown = wp.driveInShown;
    ref.drivePrevName = wp.drivePrevName;
    ref.driveLateMin = wp.driveLateMin;
    ref.driveLateServiceIds = wp.driveLateServiceIds;
    ref.driveLateWindowStart = wp.driveLateWindowStart;
    ref.driveLateWindowEnd = wp.driveLateWindowEnd;
    ref.driveLegUnknown = wp.driveLegUnknown;
  }
}

function stampDriveLegsBetweenStops(stops) {
  const legs = [];
  for (let i = 1; i < stops.length; i += 1) {
    const prev = stops[i - 1];
    const cur = stops[i];
    const leg = legBetween(prev, cur);
    legs.push(leg);
    prev.legs.forEach((s) => { s.driveToNextMin = leg; });
    cur.legs.forEach((s) => { s.driveFromPrevMin = leg; });
    if (leg == null) { cur.legs[0].driveLegUnknown = true; continue; }
    cur.legs[0].driveInShown = true;
    const lastWorked = prev.members[prev.members.length - 1];
    cur.legs[0].drivePrevName = String(lastWorked.customerName || '').trim() || null;
  }
  return legs;
}

function applyLateRiskToStops(stops, legs, now, unlocatedBlocks = []) {
  if (stops.length <= 1) return;
  const late = lateByStop(stops, legs, now, unlocatedBlocks);
  for (const st of stops.slice(1)) {
    const first = st.legs[0];
    const risk = late.get(first.id);
    if (!risk || !(risk.min > 0)) continue;
    first.driveLateMin = risk.min;
    first.driveLateServiceIds = risk.ids;
    first.driveLateWindowStart = risk.windowStart;
    first.driveLateWindowEnd = risk.windowEnd;
  }
}

function summarizeDayDrive(legs) {
  const driveLegUnknown = legs.some((l) => l == null);
  const total = driveLegUnknown ? null : legs.reduce((sum, l) => sum + (Number.isFinite(l) ? l : 0), 0);
  return { dayDriveMinutes: total > 0 ? total : null, driveLegUnknown };
}

function attachDriveLegs(services, { now = null, locatedReminders = [], unlocatedBlocks = [] } = {}) {
  const rows = (services || []).filter((s) => !NOT_A_STOP.has(s.status) && Number.isFinite(minutesOf(s.windowStart)));
  (services || []).forEach(clearDriveFields);
  (locatedReminders || []).forEach(clearDriveFields);
  const reminderMins = (locatedReminders || []).filter(hasGeo).map((r) => minutesOf(r.reminderTime)).filter(Number.isFinite);
  const { stops, waypoints } = mergeLocatedWaypoints(buildStopUnits(rows, reminderMins), locatedReminders);
  if (stops.length) {
    stops[0].legs.forEach((s) => { s.firstStop = true; });
    stops[stops.length - 1].legs.forEach((s) => { s.lastStop = true; });
  }
  const legs = stampDriveLegsBetweenStops(stops);
  applyLateRiskToStops(stops, legs, now, unlocatedBlocks);
  copyWaypointFieldsToReminders(waypoints);
  return summarizeDayDrive(legs);
}

module.exports = {
  attachDriveLegs, buildStops, buildStopUnits, collapseSamePinStops, planRoute, legBetween, stopOrder, hasGeo, minutesOf, NOT_A_STOP,
};
