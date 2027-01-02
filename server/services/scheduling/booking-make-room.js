/**
 * Make room at booking (GATE_BOOKING_MAKE_ROOM, owner 2026-11-06 "build this first").
 *
 * A new customer on the estimate page may take the best hour on a route even when a regular stop holds it. That
 * stop moves later by the new visit's length in whole hours (1 hour for a visit up to 60 minutes: the owner's
 * 2026-11-03 rule), and so does each later stop it would then overlap, until a free hour takes the last one. When the
 * 1-hour move fails a rule (most often the travel gap: no time to drive from the new visit to the moved stop), the
 * same chain is tried 2 hours later instead (owner 2026-11-07 "B": a moved visit may shift up to 2 hours, not 1).
 * A visit longer than 60 minutes already moves its own length in whole hours, so it has that one shift. This
 * module FINDS such hours for one customer's list. It never writes a visit and never changes the list.
 *
 * An hour counts only when every rule holds:
 *   1. The estimate page could offer it (the caller's `admit`: the customer grid and close, the request's dates,
 *      weekends, zone days, time of day, notice and season) and it starts where a stop starts, on a day the free-slot
 *      finder would use: an assignable technician, no absent or off tech-day, no blackout date (find-time's rules),
 *      and a technician whose capability for this estimate's services is not off (the page's filterCollidingSlots).
 *      The page's own placement rules then judge the new visit on the day as it would be, with the moved stops at
 *      their new times (the caller's `placement`: filterCollidingSlots with this estimate's arguments, so overlaps,
 *      live holds, zone limits, the day fit and the travel gap with its expected minutes; then the service-line
 *      rule). The module does not re-code them.
 *   2. Every stop in the chain may move under the 4:40 re-plan's own rules: day-replan fixedReason, read again with
 *      the day's full facts (status, hold, staff lock, office review, group, same customer twice, the 24-hour lock,
 *      the 24-hour text, confirmed, first or one-time, person-placed and told visits; also (owner 2026-11-22) a stop with a set time (it may not be promised as a day only), or whose answer could not be read, whatever the
 *      customer was told). Its
 *      customer also has both reminder tiers on and sent BY TEXT (the plan: "the customer gets reminder texts"), read with the sender's own channel and app routing rules. The lock is the re-plan's 24 hours (owner
 *      2026-11-03): the 24-hour text always carries the new time; a new time inside 72 hours gets no new 72-hour
 *      text, and a stop whose time was already told never moves at all. Its time
 *      preference (the re-plan's loadPref) allows the new hour, and it still ends by the night tools' day close.
 *   3. Nothing else holds the new minutes of the new visit or of a moved stop: no unassigned visit, no other
 *      technician's visit while the occupancy check is technician-blind (the re-plan's blockedHoursFor rule), no
 *      schedule block.
 *   4. The route keeps every arrival window with the new visit in it: arrival-route.js evaluateArrivalPlacement on
 *      the moved day, the check the estimate page runs today. In capacity mode its added drive also stays under the
 *      picker's self-serve cap (find-time findCapacitySlots: customerMaxDetourMinutes, with the zone route-day lift).
 *   5. The new visit adds at least MIN_SAVING_MIN fewer drive minutes than the best free time in the list. This is
 *      the approved offer rule.
 * Drive minutes on both sides use the re-plan's straight-line leg (legMin) from the technician's start point: the
 * drive the new visit adds between the stop before it and the stop after it. The moved stops keep their order, so
 * they add no drive. $0: no Google, no AI.
 *
 * The report also carries a log-only measurement of the rule the owner is being asked about (owner 2026-11-09, "get it
 * live"): a "sooner day" pass (report.sooner). It looks only at days before the first day in the customer's list, and
 * swaps rule 5 for a drive cap: the self-serve cap (customerMaxDetourMinutes, with the zone route-day lift, read
 * whatever the capacity mode is). Every other rule above holds. It runs after the saving pass, so it never takes that
 * pass's time, with its own MAX_SOONER_CHECKS full checks under what is left of the same budget and the same caches.
 * When the travel-gap gate is on and capacity mode is off (the page's own travel rule runs only then), a screen
 * predicts for each sooner candidate whether that rule passes on the moved day. The screen only
 * puts the likely passes first; it never drops a candidate, and the full check still decides. Nothing in the sooner
 * pass reaches a customer or changes the offer rule.
 *
 * Modes (bookingMakeRoomMode, read at CALL time):
 *   off     unset or any other value. Callers never reach this module.
 *   shadow  find and record one booking_make_room_checks row per checked list. The customer's list does not change.
 *   on      GATE_BOOKING_MAKE_ROOM=true (owner 2026-11-09 "YES"): the sooner rule is THE offer rule. The page awaits
 *           findMakeRoomOffers (budget OFFER_BUDGET_MS, sooner pass only) and offers the earliest passing hour; the
 *           hold re-proves that one hour with verifyMakeRoomHour. Nothing here moves a visit. In capacity mode the page
 *           offers nothing and the hold path is never taken (hour mode only), so `on` records like shadow there.
 *
 * A stop moves at most once by make-room (owner 2026-11-09): one that already has a reschedule_log row with
 * initiated_by 'booking_make_room' is fixed (fixed_make_room_moved), read with one query per day.
 *
 * The empty-hour move (owner 2026-11-12 "C", GATE_MAKE_ROOM_EMPTY_HOUR, read at call time; needs mode on to reach a
 * customer): the sooner rule also looks at an EMPTY hour that ends where a stop starts. The page refuses such an hour
 * when the drive to that next stop does not fit before it starts (its travel rule). Here the next stop, and each later
 * stop it would then overlap, moves later by the same whole hours as a taken hour's chain, so the drive fits. Every
 * rule above holds for it unchanged. Two more apply: the new visit is at most EMPTY_HOUR_MAX_VISIT_MIN long, and the
 * hour must be refused by the page as it is (free_as_is: when the page's own placement rules already allow the hour
 * with nothing moved, no stop moves for it and make-room does not offer it). The hold's proof and the accept rebuild
 * the chain through the same tryHour, so with the gate off a held empty hour proves nothing and answers slot-taken.
 * Gate off: byte-identical candidates, checks and report.
 *
 * Later days (owner 2026-11-12 "lets do this as well", GATE_MAKE_ROOM_LATER_DAYS, read at call time; needs mode on to
 * reach a customer): the sooner rule also scans each day AFTER the first day of the customer's list that has no free
 * hour in the list. Days before the first free day are still scanned, and the walk is still earliest first, so an hour
 * on an earlier day wins whenever one passes; a later day is offered only when no earlier one passes. Every other rule
 * holds unchanged. The wider scan may check up to MAX_LATER_DAY_CHECKS hours (MAX_SOONER_CHECKS without it) inside the
 * same time budget. The hold's proof never read the day rule, so the hold and the accept are unchanged. Gate off:
 * byte-identical days, checks and report.
 *
 * The told window (owner 2026-12-28, GATE_BOOKING_ROUTE_OFFERS, read at call time): rule 2's 24-hour lock and 24-hour text
 * no longer fix a stop on a later day. A stop told an hour may start up to 2 hours after the first told hour, never
 * earlier, and the route must reach it inside the window it was told; a stop not told an hour may also move EARLIER
 * (buildEarlierChain). A text already sent stays sent (booking-make-room-accept.js); one still due carries the new hour.
 * Gate off: byte-identical candidates, checks and report.
 *
 * Technician shift hours (GATE_TECH_SHIFT_HOURS, D4, read at call time): the new visit starts and ends inside its
 * technician's shift that day (outside_shift), and every moved stop, at the longer of its window and its service
 * length, still ends by the shift end (past_shift_end). The
 * finder, the page's offer and the hold's proof read the shifts once (loadCheckFacts). A technician with no set hours
 * is held to the day close only. A failed read offers nothing and fails the proof. Gate off: no read, same answers.
 *
 * Never throws, spends nothing, sends nothing, and writes only its own log row. The estimate page starts it through
 * startBackgroundCheck: at most MAX_IN_FLIGHT checks at once and one per estimate per DEDUPE_MS, extra requests dropped.
 * A check has DEFAULT_BUDGET_MS. Once that runs out it sends no further read, and it keeps its slot until the reads it
 * already sent answer, for at most LINGER_MS (makeBudget).
 */
const logger = require('../logger');
const { addETDays, etDateString } = require('../../utils/datetime-et');
const { dateOnlyString } = require('../../utils/date-only');
const { runBoundedPool, effectivePoolConcurrency } = require('../../utils/bounded-pool');

const MIN_SAVING_MIN = 10;
const DEFAULT_BUDGET_MS = 4000;
const MAX_DATES = 21;
const DAY_READERS = 4;
const MAX_FULL_CHECKS = 6;
// The sooner pass is log-only, so it may look at more hours than the offer rule's six.
const MAX_SOONER_CHECKS = 24;
// With GATE_MAKE_ROOM_LATER_DAYS the scan covers more days, so more hours may get a full check (same time budget).
const MAX_LATER_DAY_CHECKS = 48;
// The page waits for the offer pass (mode on), so it gets less time than the background check; the hold's proof of one
// hour runs inside the reserve transaction, so it is bounded too.
const OFFER_BUDGET_MS = 1500;
const VERIFY_BUDGET_MS = 3000;
// reschedule_log.initiated_by of a make-room move (written by the later accept change). One move per stop.
const MOVED_BY = 'booking_make_room';
const TABLE = 'booking_make_room_checks';
const TIMED_OUT = Symbol('timed_out');
// A budget that never runs out, for a direct call of one step (tests).
const NO_LIMIT = { spent: () => false };
// Backpressure (startBackgroundCheck): the page never waits for a check, and a lost race never cancels a read
// already sent, so the number of checks is bounded here instead. A check that ran out of time keeps its slot until
// the reads it already sent answer, for at most LINGER_MS (makeBudget).
const MAX_IN_FLIGHT = 2;
// The inline offer passes the page waits for (mode on): a link holder asking for many lists in a row cannot hold more
// than this many; past it the page serves the free list.
const MAX_OFFERS_IN_FLIGHT = 4;
const DEDUPE_MS = 10 * 60 * 1000;
const LINGER_MS = 30 * 1000;

function bookingMakeRoomMode() {
  try {
    const gates = require('../../config/feature-gates');
    const mode = typeof gates.bookingMakeRoomMode === 'function' ? gates.bookingMakeRoomMode() : 'off';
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

function pointOf(row) {
  const lat = Number(row?.lat);
  const lng = Number(row?.lng);
  return Number.isFinite(lat) && Number.isFinite(lng) && lat !== 0 && lng !== 0 ? { lat, lng } : null;
}

// A stop's booked minutes, the re-plan's plannerStop rule: its window, else its estimate, else 60 minutes.
function bookedRange(row) {
  const startMin = minutesOf(row?.window_start);
  if (startMin == null) return null;
  const endMin = row.window_end ? minutesOf(row.window_end) : null;
  const width = endMin != null && endMin > startMin ? endMin - startMin : (Number(row.estimated_duration_minutes) || 60);
  return { startMin, endMin: startMin + width };
}

function overlaps(a, b) {
  return a.startMin < b.endMin && b.startMin < a.endMin;
}

function hitsAny(ranges, taken) {
  return ranges.some((a) => taken.some((b) => overlaps(a, b)));
}

// Whole hours a stop moves: enough to clear the new visit (1 hour for a visit up to 60 minutes, the owner's rule).
function shiftMinutesFor(durationMin) {
  return 60 * Math.max(1, Math.ceil(durationMin / 60));
}

// The most a moved stop may shift when its first shift is 1 hour (owner 2026-11-07 "B": up to 2 hours, not 1).
const MAX_SHIFT_MIN = 120;

// The empty-hour move (owner 2026-11-12 "C"): only a new visit up to this long, and the stop that moves for it starts
// within this many minutes after the new visit's booked end.
const EMPTY_HOUR_MAX_VISIT_MIN = 60;
const EMPTY_HOUR_REACH_MIN = 60;

// The shifts to try for one hour, in order: the owner's 1-hour move first, then 2 hours. A longer visit's own shift
// (2 hours or more) is the only one.
function shiftsFor(durationMin) {
  const first = shiftMinutesFor(durationMin);
  return first < MAX_SHIFT_MIN ? [first, MAX_SHIFT_MIN] : [first];
}

const sameTech = (row, techId) => techId != null && row.technician_id != null && String(row.technician_id) === String(techId);

// One technician's timed stops with a pin, in start order: the order the chain walks.
function ownStops(rows, techId) {
  return rows.filter((row) => sameTech(row, techId) && bookedRange(row) && pointOf(row))
    .sort((a, b) => bookedRange(a).startMin - bookedRange(b).startMin || String(a.id).localeCompare(String(b.id)));
}

/**
 * The stops a new visit at [startMin, startMin + durationMin) pushes later, in order. `own` is the technician's timed
 * stops in start order. Each moved stop keeps its length and moves the same whole hours (`shiftMin`, by default the
 * new visit's length in whole hours); the chain ends at the first stop the moved ones no longer overlap. Stops that
 * already overlap each other would still overlap after the move, and the writer refuses that (day-replan apply.js
 * assertNoClash), so such a chain is refused here too.
 * Returns { moves: [{ row, fromMin, toMin, widthMin }] } or { reason }. Pure.
 */
function buildChain(own, { startMin, durationMin, closeMin, shiftMin = shiftMinutesFor(durationMin), shiftEndMin = null }) {
  const shift = shiftMin;
  const moves = [];
  let busyUntil = startMin + durationMin;
  for (const row of own) {
    const range = bookedRange(row);
    if (range.startMin < startMin) {
      if (range.endMin > startMin) return { reason: 'earlier_stop_overlaps' };
      continue;
    }
    if (range.startMin >= busyUntil) break;
    const widthMin = range.endMin - range.startMin;
    const toMin = range.startMin + shift;
    if (toMin + widthMin > closeMin) return { reason: 'past_day_close' };
    // GATE_TECH_SHIFT_HOURS: a moved stop still ends by its technician's shift end (`shiftEndMin`; null: no shift).
    // Its block is the longer of its window and its service length (window-rules.js rowBlockMinutes).
    if (shiftEndMin != null && toMin + Math.max(widthMin, Number(row.estimated_duration_minutes) || 0) > shiftEndMin) return { reason: 'past_shift_end' };
    if (moves.length && toMin < Math.max(...moves.map((m) => m.toMin + m.widthMin))) return { reason: 'moved_stops_overlap' };
    moves.push({ row, fromMin: range.startMin, toMin, widthMin });
    busyUntil = Math.max(busyUntil, toMin + widthMin);
  }
  return moves.length ? { moves } : { reason: 'hour_free' };
}

/**
 * The mirror of buildChain (GATE_BOOKING_ROUTE_OFFERS): the stop that holds the new visit's hour, and each earlier stop it
 * then overlaps, moves EARLIER by the same whole hours. Only a stop not yet told an hour may (fixedReason decides that).
 */
function buildEarlierChain(own, { startMin, durationMin, openMin, shiftMin }) {
  const moves = [];
  let busyFrom = startMin;
  for (const row of [...own].reverse()) {
    const range = bookedRange(row);
    if (range.startMin >= startMin + durationMin) continue;
    if (range.endMin <= busyFrom) break;
    const toMin = range.startMin - shiftMin;
    if (toMin < openMin) return { reason: 'before_day_open' };
    if (toMin + range.endMin - range.startMin > busyFrom) return { reason: 'moved_stops_overlap' };
    moves.push({ row, fromMin: range.startMin, toMin, widthMin: range.endMin - range.startMin });
    busyFrom = toMin;
  }
  return moves.length ? { moves } : { reason: 'hour_free' };
}

// Drive minutes a new visit adds between `prev` and `next` (stops or the start point).
function addedDrive(legMin, prev, point, next) {
  return legMin(prev, point) + legMin(point, next) - legMin(prev, next);
}

// The stop (or start point) before and after `startMin` on one technician's day.
function neighbours(own, startMin, home) {
  let prev = home;
  for (const row of own) {
    if (bookedRange(row).startMin >= startMin) return { prev, next: pointOf(row) };
    prev = pointOf(row);
  }
  return { prev, next: home };
}

// The free time in the customer's list that adds the least drive, or null for an empty list.
function bestFreeTime(pool, { dayRows, homeOf, point, legMin }) {
  let best = null;
  for (const slot of pool) {
    const startMin = minutesOf(slot?.windowStart);
    if (startMin == null || !slot.date) continue;
    const techId = slot.techId || null;
    const { prev, next } = neighbours(ownStops(dayRows.get(slot.date) || [], techId), startMin, homeOf(techId));
    const detourMin = addedDrive(legMin, prev, point, next);
    if (!best || detourMin < best.detourMin) best = { detourMin, date: slot.date, start: hhmm(startMin), techId };
  }
  return best;
}

function countBy(rows, key) {
  const counts = new Map();
  for (const row of rows) {
    if (row[key] != null) counts.set(row[key], (counts.get(row[key]) || 0) + 1);
  }
  return counts;
}

// The re-plan's day facts that need no extra read, for a first pass. The full facts are read later (fullCheck).
function quickDayContext(dateStr, rows, now, toldWindow) {
  return { dateStr, now, allRows: rows, visitCounts: countBy(rows, 'visit_id'), customerCounts: countBy(rows, 'customer_id'), sent24: new Set(), toldLock: false, ...(toldWindow ? { makeRoomToldWindow: true, textsUnread: true } : {}) };
}

// Minutes the new visit and the moved stops may not use: unassigned visits, and other technicians' visits while the
// occupancy check is technician-blind (the re-plan's blockedHoursFor rule, by the minute).
function takenByOthers(rows, techId, techBlind) {
  return rows.filter((row) => !sameTech(row, techId) && (row.technician_id == null || techBlind))
    .map(bookedRange).filter(Boolean);
}

function chainRanges(candidate) {
  return [{ startMin: candidate.startMin, endMin: candidate.startMin + candidate.durationMin },
    ...candidate.moves.map((m) => ({ startMin: m.toMin, endMin: m.toMin + m.widthMin }))];
}

// The stops one shift moves. A negative shift moves the stop that holds the hour earlier. An empty hour's chain starts at
// the stop after it: the walk treats the hour after the new visit as taken too.
function chainFor({ day, startMin, durationMin, env, shiftMin, emptyHour }) {
  if (shiftMin < 0) return buildEarlierChain(day.own, { startMin, durationMin, openMin: Math.max(env.openMin, day.shift?.startMin ?? 0), shiftMin: -shiftMin });
  return buildChain(day.own, { startMin, durationMin: emptyHour ? durationMin + EMPTY_HOUR_REACH_MIN : durationMin, closeMin: env.closeMin, shiftMin, shiftEndMin: day.shift ? day.shift.endMin : null });
}

// The drive the new visit adds. After an earlier move it follows the moved stop; after a later one it comes before it.
function chainDetour(day, { startMin, durationMin, shiftMin, moves }, env, point) {
  if (shiftMin < 0) {
    const { prev, next } = neighbours(day.own, startMin + durationMin, day.home);
    return addedDrive(env.legMin, prev, point, next);
  }
  return addedDrive(env.legMin, neighbours(day.own, startMin, day.home).prev, point, pointOf(moves[0].row));
}

// One shift of one hour, with the checks that need no read. Returns { candidate } or { reason }.
function chainCandidate({ day, startMin, env, request, slot, shiftMin, emptyHour = false }) {
  const { durationMin } = request;
  const chain = chainFor({ day, startMin, durationMin, env, shiftMin, emptyHour });
  if (chain.reason) return { reason: chain.reason };
  const fixed = chain.moves.map((m) => env.fixedReason(m.row, day.quick)).find(Boolean);
  if (fixed) return { reason: `fixed_${fixed}` };
  const candidate = { dateStr: day.dateStr, techId: day.techId, startMin, durationMin, shiftMin, moves: chain.moves, slot, ...(emptyHour ? { emptyHour: true } : {}), ...(day.shift ? { shiftEndMin: day.shift.endMin } : {}) };
  if (hitsAny(chainRanges(candidate), day.taken)) return { reason: 'taken_by_other' };
  candidate.detourMin = chainDetour(day, candidate, env, request.point);
  candidate.savingMin = request.bestFree ? request.bestFree.detourMin - candidate.detourMin : null;
  // The sooner pass (request.soonerCap) swaps the saving bar for the self-serve drive cap; the saving-pass offer
  // enforces both so any offered swap also passes verifyMakeRoomHour's soonerCap proof.
  if (request.soonerCap && candidate.detourMin > request.soonerCap(day.dateStr, day.techId)) {
    return { reason: 'over_drive_cap' };
  }
  if ((!request.soonerCap || request.enforceSavingBar) && candidate.savingMin != null && candidate.savingMin < MIN_SAVING_MIN) {
    return { reason: 'saving_below_bar' };
  }
  return { candidate };
}

// One hour on one technician-day, with the checks that need no read. Returns { candidate } or { reason }. The
// candidate is the first shift that passes them; `later` is the next shift that also passed (the 2-hour one, then the
// earlier ones), for the full check to try when it fails there. When no shift passes, the reason is the first shift's.
// With the empty-hour move on, an hour no stop holds is tried once more with the chain that starts at the stop after it.
// `emptyOnly` (the finder's extra starts): only that second kind counts; an hour a stop holds is left to its own start.
function tryHour({ day, startMin, env, request, emptyOnly = false }) {
  const { durationMin } = request;
  // routeMode: every hour that passes is checked on the arrival-window route (routeKeepsWindows), like the page's own
  // capacity-mode slots, which is what filterCollidingSlots asks of a slot in capacity mode.
  const slot = { date: day.dateStr, windowStart: hhmm(startMin), windowEnd: hhmm(startMin + durationMin), durationMinutes: durationMin, techId: day.techId, routeMode: 'arrival_windows' };
  if (!request.admit(slot)) return { reason: 'not_offerable' };
  // GATE_TECH_SHIFT_HOURS: the new visit itself is inside the technician's shift that day (day.shift; null: no shift).
  if (day.shift && (startMin < day.shift.startMin || startMin + durationMin > day.shift.endMin)) return { reason: 'outside_shift' };
  const shifts = (emptyHour) => shiftsFor(durationMin).map((shiftMin) => chainCandidate({ day, startMin, env, request, slot, shiftMin, emptyHour }));
  let tries = shifts(false);
  const hourFree = tries[0].reason === 'hour_free';
  if (emptyOnly && !hourFree) return { reason: tries[0].reason || 'hour_taken' };
  if (hourFree && emptyHourAllowed(env, request)) tries = shifts(true);
  else if (!hourFree && toldWindowOn(env)) tries.push(...shiftsFor(durationMin).map((shiftMin) => chainCandidate({ day, startMin, env, request, slot, shiftMin: -shiftMin })));
  const candidate = tries.map((t) => t.candidate).filter(Boolean).reduceRight((later, one) => (later ? { ...one, later } : one), null);
  return candidate ? { candidate } : { reason: tries[0].reason };
}

// GATE_BOOKING_ROUTE_OFFERS (owner 2026-12-28): a told customer keeps a 2-hour window and may slide later inside it even
// when the 24-hour text is due or sent; a customer not told an hour may also move earlier. This path only.
const toldWindowOn = (env) => typeof env.toldWindowOn === 'function' && env.toldWindowOn() === true;

// The empty-hour move applies to the sooner rule only (request.soonerCap: the sooner pass, the page's offer and the
// hold's proof), to a visit of up to EMPTY_HOUR_MAX_VISIT_MIN, and only while GATE_MAKE_ROOM_EMPTY_HOUR is on.
function emptyHourAllowed(env, request) {
  return !!request.soonerCap && request.durationMin <= EMPTY_HOUR_MAX_VISIT_MIN
    && typeof env.emptyHourOn === 'function' && env.emptyHourOn() === true;
}

// The starts of the empty hours worth a try on one technician-day: one whole hour before each stop, where no stop starts.
function emptyHourStarts(day, { env, request }) {
  if (!emptyHourAllowed(env, request)) return [];
  const starts = new Set(day.own.map((row) => bookedRange(row).startMin));
  return [...starts].map((next) => next - EMPTY_HOUR_REACH_MIN).filter((startMin) => startMin >= 0 && !starts.has(startMin));
}

function tally(report, reason) {
  report.byReason[reason] = (report.byReason[reason] || 0) + 1;
}

// One technician-day's facts for the chain walk: { day }, or { reason } when the day is left alone.
function dayFacts({ dateStr, rows, techId, env, request }) {
  const skip = env.skipReason(rows.filter((row) => sameTech(row, techId)));
  // One stop is enough to make room before; any other reason (untimed, no pin, under way) leaves the day alone.
  if (skip && skip !== 'FEWER_THAN_2_STOPS') return { reason: `day_${String(skip).toLowerCase()}` };
  const own = ownStops(rows, techId);
  // GATE_TECH_SHIFT_HOURS: the technician's shift that day (loadCheckFacts), or null (gate off, or no set hours).
  const shift = typeof env.shiftOf === 'function' ? env.shiftOf(techId, dateStr) || null : null;
  return { day: { dateStr, techId, own, home: env.homeOf(techId), quick: quickDayContext(dateStr, rows, request.now, toldWindowOn(env)), taken: takenByOthers(rows, techId, env.techBlind), shift } };
}

// Every hour a stop starts on one technician-day.
function dayCandidates({ dateStr, rows, techId, env, request, report }) {
  const { day, reason: dayReason } = dayFacts({ dateStr, rows, techId, env, request });
  if (!day) {
    tally(report, dayReason);
    return [];
  }
  const found = [];
  for (const startMin of new Set(day.own.map((row) => bookedRange(row).startMin))) {
    report.tried += 1;
    const { candidate, reason } = tryHour({ day, startMin, env, request });
    if (candidate) found.push(candidate);
    else tally(report, reason);
  }
  for (const startMin of emptyHourStarts(day, { env, request })) {
    report.emptyTried = (report.emptyTried || 0) + 1;
    const { candidate, reason } = tryHour({ day, startMin, env, request, emptyOnly: true });
    if (candidate) found.push(candidate);
    else tally(report, `empty_${reason}`);
  }
  return found;
}

function techIdsOf(rows) {
  return [...new Set(rows.map((row) => row.technician_id).filter((id) => id != null).map(String))];
}

// Most drive saved first (no free time at all sorts first), then the earliest hour.
function bySaving(a, b) {
  const saving = (c) => (c.savingMin == null ? Infinity : c.savingMin);
  return saving(b) - saving(a) || a.dateStr.localeCompare(b.dateStr) || a.startMin - b.startMin;
}

// The sooner pass: hours the travel-gap screen expects to pass first (no screen counts as a pass), then the earliest
// date, the earliest hour and the technician.
function bySooner(a, b) {
  return (a.screen ? 1 : 0) - (b.screen ? 1 : 0) || a.dateStr.localeCompare(b.dateStr) || a.startMin - b.startMin
    || String(a.techId ?? '').localeCompare(String(b.techId ?? ''));
}

// The estimate page's own entity for one day row (filterCollidingSlots' `busy`), `shiftMin` minutes later.
function screenStop(row, env, shiftMin = 0) {
  const start = minutesOf(row.window_start);
  const explicitEnd = minutesOf(row.window_end);
  const length = Number(row.estimated_duration_minutes) > 0 ? Number(row.estimated_duration_minutes) : 60;
  const end = explicitEnd ?? (start != null ? start + length : null);
  const known = start != null && end != null;
  return {
    startMin: start == null ? null : start + shiftMin,
    endMin: end == null ? null : end + shiftMin,
    technicianId: row.technician_id,
    lat: row.lat ?? null,
    lng: row.lng ?? null,
    hold: row.reservation_expires_at != null && row.customer_id == null,
    ...(known ? { windowMinutes: end - start, expectedMinutes: env.stopExpectedMinutesSync(row, end - start) } : {}),
  };
}

// The page's travel rule for one shift of one candidate on the moved day: null for a predicted pass, else the first
// conflict as overlap, gap_before or gap_after.
function screenShift(candidate, rows, { env, request }) {
  const moved = new Map(candidate.moves.map((m) => [String(m.row.id), m.toMin - m.fromMin]));
  // filterCollidingSlots' scopeToTechnician: one technician's rows and the unassigned ones with multi-tech confirm on.
  const scoped = candidate.techId && env.multiTechConfirmLive()
    ? rows.filter((row) => row.technician_id == null || String(row.technician_id) === String(candidate.techId))
    : rows;
  const stops = scoped.map((row) => screenStop(row, env, moved.get(String(row.id)) || 0));
  const { durationMin } = candidate;
  const expected = request.candidateExpectedMinutes;
  const entity = {
    startMin: candidate.startMin, endMin: candidate.startMin + durationMin, lat: request.point.lat, lng: request.point.lng,
    windowMinutes: durationMin,
    expectedMinutes: Number.isFinite(expected) ? Math.min(expected, durationMin) : durationMin,
  };
  const [first] = env.travelGapConflicts(entity, stops, {
    technicianId: candidate.techId || null,
    requireAssignedTech: true,
  });
  if (!first) return null;
  if (first.reason === 'overlap') return 'overlap';
  return first.stop.endMin <= entity.startMin ? 'gap_before' : 'gap_after';
}

// The hour passes when any of its shifts is expected to; otherwise the first shift's first conflict.
function screenCandidate(candidate, rows, ctx) {
  let firstReason;
  for (let shift = candidate; shift; shift = shift.later) {
    const reason = screenShift(shift, rows, ctx);
    if (reason === null) return null;
    if (firstReason === undefined) firstReason = reason;
  }
  return firstReason;
}

async function cached(map, key, load) {
  if (!map.has(key)) map.set(key, Promise.resolve().then(load));
  return map.get(key);
}

function shiftRow(row, move) {
  if (!move) return row;
  return { ...row, window_start: hhmm(move.toMin), ...(row.window_end ? { window_end: hhmm(move.toMin + move.widthMin) } : {}) };
}

// The estimate page's own route check on the moved day: true, or why the route does not keep every window.
async function routeKeepsWindows(candidate, { conn, env, request, caches }) {
  if (!env.arrivalWindowsOn()) return 'arrival_windows_off';
  const context = await cached(caches.routes, `${candidate.dateStr}|${candidate.techId}`, () => env.loadArrivalRouteContext({
    conn, date: candidate.dateStr, technicianId: candidate.techId, now: request.now,
    prospective: {
      lat: request.point.lat, lng: request.point.lng, estimated_duration_minutes: candidate.durationMin,
      ...(request.prospectiveService || {}),
    },
    ...(request.excludeServiceIds?.length ? { excludeServiceIds: request.excludeServiceIds } : {}),
    ...(request.estimateId ? { excludeEstimateId: request.estimateId } : {}),
  }));
  if (!context) return 'route_unverified';
  const moved = new Map(candidate.moves.map((m) => [String(m.row.id), m]));
  const shifted = { ...context, rows: context.rows.map((row) => shiftRow(row, moved.get(String(row.id)))) };
  // A stop told an earlier hour is driven to inside the window its customer was told, not the moved one.
  const result = env.evaluateArrivalPlacement(toldWindowOn(env) ? await env.withToldWindows(conn, shifted, request.now) : shifted, {
    windowStart: hhmm(candidate.startMin), windowEnd: hhmm(candidate.startMin + candidate.durationMin), durationMinutes: candidate.durationMin,
    // GATE_TECH_SHIFT_HOURS: the route with the new visit keeps the technician's shift end too (route_shift_end): the
    // visit ends by it when the route reaches it late, and it moves no stop to end after it.
    ...(candidate.shiftEndMin != null ? { shiftEndMin: candidate.shiftEndMin } : {}),
    // The slack every route-proven hour keeps (booking-route-offers.js), the stops this booking moves included.
    ...(toldWindowOn(env) ? {
      everyStopMargin: require('./shared-arrival-windows').ARRIVAL_MARGIN_MIN,
      rowsBefore: new Map(context.rows.filter((row) => moved.has(String(row.id))).map((row) => [row.id, row])),
    } : {}),
  });
  if (result?.feasible !== true) return `route_${result?.reason || 'unknown'}`;
  // The engine compares the route with and without the new visit, and both have the moved stops at their new hours.
  // So the move's own effect is read here: no stop of the modeled route, moved or after a moved one, may end after
  // the shift end. A day that already runs past its shift end gets no make-room hour.
  if (candidate.shiftEndMin != null && (result.arrivals || []).some((arrival) => minutesOf(arrival.departure) > candidate.shiftEndMin)) return 'route_shift_end';
  // find-time's own test: `fit.detourMinutes > capFor(date, tech.id)`.
  if (request.detourCap && result.detourMinutes > request.detourCap(candidate.dateStr, candidate.techId)) return 'detour_cap';
  return true;
}

// The picker's self-serve drive cap (find-time findCapacitySlots), with the zone route-day lift for the request's zone.
// `detourCap` is null while capacity mode is off: the page's free times have no cap then either. `soonerCap` is the
// same cap whatever the mode is, for the sooner pass. The zone route days are read once for both.
async function loadDetourCaps(conn, env, zoneSlug) {
  const zoneRouteDays = zoneSlug && env.zoneRouteDaysLive() ? await env.readZoneRouteDays(conn) : null;
  const soonerCap = (date, technicianId) => env.customerMaxDetourMinutes(zoneRouteDays ? { date, technicianId, zoneSlug, zoneRouteDays } : undefined);
  return { detourCap: env.capacityOn() ? soonerCap : null, soonerCap };
}

// The moved customer hears the new time only from the 72-hour and 24-hour texts, so both must be on and readable.
function remindersOn(prefs) {
  return !!prefs && prefs.unavailable !== true && prefs.smsEnabled !== false
    && prefs.serviceReminder72h !== false && prefs.serviceReminder24h !== false;
}

const TEXT_CHANNELS = new Set(['sms', 'both']);

// ...and both go out by text: the channels the reminder sender itself uses (resolve72hChannel for the 72-hour leg,
// which can promote a one-time visit to email; the stored 24-hour channel).
// TIMED_OUT when the budget ran out before one of its reads.
async function remindersByText(prefs, row, env, conn, budget = NO_LIMIT) {
  if (budget.spent()) return TIMED_OUT;
  const channel72 = await env.resolve72hChannel(prefs.reminder72hChannel, row.id, {
    prefsUnavailable: prefs.unavailable,
    explicitChoice: prefs.reminder72hChannelExplicit,
    emailEnabled: prefs.emailEnabled,
    conn,
  });
  if (!TEXT_CHANNELS.has(channel72) || !TEXT_CHANNELS.has(prefs.reminder24hChannel)) return false;
  return true;
}

// Why one moved stop may not move after all, from the day's full facts, or null. TIMED_OUT when the budget ran out
// before one of its reads.
async function moveBlockedReason(move, { conn, env, day, techId, budget = NO_LIMIT }) {
  const row = (day?.allRows || []).find((r) => String(r.id) === String(move.row.id));
  if (!row || !sameTech(row, techId) || bookedRange(row)?.startMin !== move.fromMin) return 'changed';
  // Checked at the new hour too, as the re-plan's writer does: a stop told an hour may start only up to 2 hours later
  // than the told slot (day-replan TOLD_SHIFT_MIN, owner 2026-11-24), so the offer, the hold and the write agree.
  const why = env.fixedReason(row, day) || env.fixedReason(shiftRow(row, move), day);
  if (why) return `fixed_${why}`;
  let prefs;
  let pref;
  try {
    const { savepointRead } = require('./savepoint-read');
    const loaded = await savepointRead(conn, async (dbh) => {
      if (budget.spent()) return { blocked: TIMED_OUT };
      // On the caller's connection: inside a reserve or extend that is the hold's transaction, never a second pool read.
      const p = await env.getReminderPrefs(row.customer_id, { scheduledServiceId: row.id, conn: dbh });
      // getReminderPrefs catches its own SQL errors and returns { unavailable: true }:
      // throw inside the savepoint so Knex rolls back an aborted subtransaction instead
      // of trying to RELEASE SAVEPOINT on a 25P02-aborted transaction.
      if (p?.unavailable === true) throw Object.assign(new Error('reminder prefs unavailable'), { code: 'PREFS_UNAVAILABLE' });
      if (!remindersOn(p)) return { blocked: 'reminders_off' };
      // true, false, or TIMED_OUT (passed on as it is).
      const byText = await remindersByText(p, row, env, dbh, budget);
      if (byText !== true) return { blocked: byText || 'reminders_not_text' };
      if (budget.spent()) return { blocked: TIMED_OUT };
      return { prefs: p, pref: await env.loadPref(dbh, row) };
    });
    if (loaded.blocked) return loaded.blocked;
    prefs = loaded.prefs;
    pref = loaded.pref;
  } catch {
    return 'prefs_unreadable';
  }
  void prefs;
  return pref && !(move.toMin >= pref.startMin && move.toMin < pref.endMin) ? 'preference' : null;
}

// The checks that read the database, for one candidate: schedule blocks, the page's placement rules on the moved
// day, the route, then each moved stop's facts. Once the budget is spent it sends no further read and returns
// TIMED_OUT: the race in checkOne has already ended the check, and a lost race never cancels the read in progress.
async function fullCheck(candidate, ctx) {
  const { conn, env, request, caches, budget } = ctx;
  const blocks = await cached(caches.blocks, `${candidate.dateStr}|${candidate.techId}`, () => env.loadBlocks(conn, candidate.dateStr, candidate.techId));
  if (hitsAny(chainRanges(candidate), blocks || [])) return 'schedule_block';
  if (budget.spent()) return TIMED_OUT;
  if (candidate.emptyHour) {
    // The hour as it is, with nothing moved: when the page's own rules already allow it, no stop moves for it.
    if (await request.placement(candidate.slot, new Map()) === true) return 'free_as_is';
    if (budget.spent()) return TIMED_OUT;
  }
  const placed = await request.placement(candidate.slot, new Map(candidate.moves.map((m) => [String(m.row.id), m.toMin - m.fromMin])));
  if (placed !== true) return placed || 'page_rules';
  if (budget.spent()) return TIMED_OUT;
  const route = await routeKeepsWindows(candidate, ctx);
  if (route !== true) return route;
  if (budget.spent()) return TIMED_OUT;
  const day = await cached(caches.days, candidate.dateStr, () => env.loadDayContext(conn, candidate.dateStr, request.now));
  // One read per day, not per stop.
  const movedIds = await cached(caches.moved, candidate.dateStr, () => (env.makeRoomMovedIds ? env.makeRoomMovedIds(conn, (day?.allRows || []).map((r) => r.id)) : new Set()));
  for (const move of candidate.moves) {
    // One move per stop (owner 2026-11-09): a stop make-room already moved stays where it is.
    if (movedIds.has(String(move.row.id))) return 'fixed_make_room_moved';
    const why = await moveBlockedReason(move, { conn, env, day, techId: candidate.techId, budget });
    if (why) return why;
  }
  return otherHoldTakesChain(candidate, ctx);
}

// The page's offer only (request.otherChains): another customer's live make-room hold already moves one of this chain's
// stops, or holds a moved stop's new hour (slot-reservation makeRoomChainClash, this estimate's own holds left out).
// The reserve would refuse that hour, so the page does not offer it. The proof never asks: the reserve and the extend
// run the same check under their locks.
async function otherHoldTakesChain(candidate, { conn, env, request, budget }) {
  if (!request.otherChains || typeof env.otherChainClash !== 'function') return null;
  if (budget.spent()) return TIMED_OUT;
  const moves = candidate.moves.map((m) => ({ id: m.row.id, to: hhmm(m.toMin), widthMin: m.widthMin }));
  const taken = await env.otherChainClash(conn, { date: candidate.dateStr, techId: candidate.techId, moves, estimateId: request.estimateId });
  return taken ? 'other_hold_chain' : null;
}

function raceBudget(promise, deadline) {
  const remaining = deadline - Date.now();
  if (remaining <= 0) return Promise.resolve(TIMED_OUT);
  let timer;
  const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve(TIMED_OUT), remaining); });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

// The check's time budget (Codex round 5 on #7736). A read already sent is never cancelled, so:
//   race(start)        starts a step only while time is left, and races it against the deadline;
//   spent()            each step asks it before its next read, and stops there with TIMED_OUT;
//   settledWithin(ms)  waits, at most ms, until every started step has settled. recordMakeRoomCheck returns only
//                      then, so startBackgroundCheck frees the slot only after the reads a timed-out check left
//                      behind answer. A read that never answers frees the slot after ms.
// One read a step already sent (a page placement pass, a settings read) still finishes.
function makeBudget(deadline) {
  const pending = new Set();
  const spent = () => Date.now() >= deadline;
  return {
    spent,
    race(start) {
      if (spent()) return Promise.resolve(TIMED_OUT);
      const step = new Promise((resolve) => resolve(start()));
      const settled = step.then(() => true, () => true);
      pending.add(settled);
      settled.then(() => pending.delete(settled));
      return raceBudget(step, deadline);
    },
    async settledWithin(ms) {
      if (!pending.size) return true;
      return (await raceBudget(Promise.all([...pending]), Date.now() + ms)) !== TIMED_OUT;
    },
  };
}

// The request's dates (at most MAX_DATES) and every date the free list uses, in order.
function datesFor({ dateFrom, dateTo, pool }) {
  const dates = new Set(pool.map((slot) => slot?.date).filter(Boolean));
  const first = new Date(`${dateFrom}T12:00:00Z`);
  for (let i = 0; i < MAX_DATES; i++) {
    const date = etDateString(addETDays(first, i));
    if (date > dateTo) break;
    dates.add(date);
  }
  return [...dates].sort();
}

// The days, read together (deps.loadDaysStops) or DAY_READERS at a time, without this estimate's own hold. Null when a day cannot be read in time: a best free time judged on
// part of the list could read a saving that is not there.
async function loadDays(conn, env, { dates, holdIds, budget, report }) {
  const reads = env.loadDaysStops ? [await budget.race(() => env.loadDaysStops(conn, dates))].flatMap((days) => (days === TIMED_OUT ? [TIMED_OUT] : dates.map((date) => days.get(date))))
    : await runBoundedPool(effectivePoolConcurrency(conn, DAY_READERS), dates.map((dateStr) => () => budget.race(() => env.loadDayStops(conn, dateStr))));
  if (reads.includes(TIMED_OUT)) {
    report.timedOut = true;
    return null;
  }
  return new Map(dates.map((dateStr, i) => [dateStr, (reads[i] || []).filter((row) => !holdIds.has(String(row.id)))]));
}

// The free-slot finder's own day and technician rules (find-time loadFindTimeContext): assignable technicians only,
// no absent or off tech-day, no blackout date (strict: an unreadable list stops the check). With this estimate's
// services (capabilityRows), also the page's capability rule (filterCollidingSlots): no technician whose capability
// for a requested service is off. A stop left on such a day is never a place to book, so it is never a candidate.
// The page's placement check reads capability again for the hours that reach it; reading it here first keeps an
// incapable technician's hours from using up the MAX_FULL_CHECKS full checks. TIMED_OUT when the budget ran out
// before one of its reads.
async function loadOpenTechDays(conn, env, { dates, capabilityRows, budget }) {
  const dateFrom = dates[0];
  const dateTo = dates[dates.length - 1];
  const techIds = (await env.assignableTechIds(conn)).map(String);
  if (budget.spent()) return TIMED_OUT;
  const blackout = await env.getBlackoutDates(dateFrom, dateTo, conn, { strict: true });
  if (budget.spent()) return TIMED_OUT;
  const absent = techIds.length ? await env.absentTechDays(conn, { dateFrom, dateTo, technicianIds: techIds }) : new Set();
  if (budget.spent()) return TIMED_OUT;
  const inactive = capabilityRows?.length && techIds.length ? await env.inactiveCapabilities(conn, techIds, capabilityRows) : [];
  const off = new Set(inactive.map((row) => String(row.technician_id)));
  const open = new Set(techIds.filter((id) => !off.has(id)));
  return (dateStr, techId) => open.has(String(techId)) && !blackout.has(dateStr) && !absent.has(`${techId}:${dateStr}`);
}

async function ownHoldIds(conn, estimateId, unclaimedOnly = false) {
  if (!estimateId) return new Set();
  const query = conn('scheduled_services').where({ source_estimate_id: estimateId })
    .whereNotNull('reservation_expires_at');
  if (unclaimedOnly) query.whereNull('customer_id');
  const rows = await query.select('id');
  return new Set(rows.map((row) => String(row.id)));
}

function defaultDeps({ writeProof = false } = {}) {
  const replan = require('../day-replan')._internals;
  const arrivalRoute = require('./arrival-route');
  const startPoints = require('./tech-start-point');
  const occupancy = require('./occupancy');
  const eligibility = require('../technician-eligibility');
  const reminders = require('../appointment-reminders');
  const policy = require('./policy');
  const routeOffers = require('./booking-route-offers');
  return {
    loadDayStops: (conn, dateStr) => replan.loadDayStops(conn, dateStr, writeProof),
    loadDaysStops: async (conn, dates) => {
      const rows = await replan.loadDayStops(conn, dates, writeProof);
      return new Map(dates.map((date) => [date, rows.filter((row) => dateOnlyString(row.scheduled_date) === date)]));
    },
    loadDayContext: async (conn, dateStr, now) => {
      const day = await replan.loadDayContext(conn, dateStr, now, writeProof);
      return day && routeOffers.bookingRouteOffersOn() ? { ...day, makeRoomToldWindow: true } : day;
    },
    fixedReason: replan.fixedReason,
    skipReason: replan.skipReason,
    loadBlocks: replan.loadBlocks,
    loadPref: replan.loadPref,
    legMin: replan.legMin,
    loadTechStartPoints: startPoints.loadTechStartPoints,
    homeFromMap: startPoints.homeFromMap,
    // The locked write proof uses the saved-route loader, which counts customer-linked bookings with stale hold stamps
    // as visits. Picker/background checks retain their existing read-side route loader.
    loadArrivalRouteContext: writeProof ? arrivalRoute.loadSavedRouteContext : arrivalRoute.loadArrivalRouteContext,
    evaluateArrivalPlacement: arrivalRoute.evaluateArrivalPlacement,
    arrivalWindowsOn: arrivalRoute.arrivalWindowRoutingEnabled,
    getReminderPrefs: reminders.getReminderPrefs,
    resolve72hChannel: reminders.resolve72hChannel,
    assignableTechIds: async (conn) => (await eligibility.applyAssignable(conn('technicians')).select('technicians.id')).map((row) => row.id),
    absentTechDays: eligibility.absentTechDays,
    getBlackoutDates: require('./blackout-dates').getBlackoutDates,
    capacityOn: policy.capacityEnabled,
    customerMaxDetourMinutes: policy.customerMaxDetourMinutes,
    zoneRouteDaysLive: require('../../config/feature-gates').zoneRouteDaysLive,
    readZoneRouteDays: require('./zone-route-days').readZoneRouteDays,
    inactiveCapabilities: require('../technician-capabilities').inactiveCapabilitiesForServices,
    techBlind: () => !occupancy.techScopedConfirmActive(),
    closeMin: require('../auto-dispatch/candidate-slots').DAY_CLOSE,
    openMin: require('../auto-dispatch/candidate-slots').DAY_OPEN,
    toldWindowOn: routeOffers.bookingRouteOffersOn,
    withToldWindows: require('./told-window').withToldWindows,
    ownHoldIds: (conn, estimateId) => ownHoldIds(conn, estimateId, writeProof),
    // Stops make-room already moved: a stop moves at most once.
    // The page's offer: another live make-room hold's chain takes this chain's stop or destination (see otherHoldTakesChain).
    otherChainClash: (conn, { date, techId, moves, estimateId }) => require('../slot-reservation')._internals
      .makeRoomChainClash(conn, { payload: { date, techId, moves }, excludeEstimateId: estimateId }),
    makeRoomMovedIds: async (conn, ids) => {
      const list = ids.filter(Boolean);
      if (!list.length) return new Set();
      const rows = await conn('reschedule_log').whereIn('scheduled_service_id', list).where({ initiated_by: MOVED_BY }).distinct('scheduled_service_id');
      return new Set(rows.map((row) => String(row.scheduled_service_id)));
    },
    // The sooner pass's travel-gap screen (the page's own rule and entities).
    travelGapEnabled: require('./travel-gap').travelGapEnabled,
    travelGapConflicts: (candidate, stops, opts = {}) => require('./travel-gap').travelGapConflicts(candidate, stops, {
      arrivalGraceMinutes: require('./travel-gap').travelGapArrivalGraceMinutes(),
      ...(opts || {}),
    }),
    stopExpectedMinutesSync: require('./expected-service-minutes').stopExpectedMinutesSync,
    ensureCatalogLoaded: require('./expected-service-minutes').ensureCatalogLoaded,
    multiTechConfirmLive: require('../../config/feature-gates').multiTechConfirmLive,
    // The empty-hour move's gate (GATE_MAKE_ROOM_EMPTY_HOUR), read at call time.
    emptyHourOn: require('../../config/feature-gates').makeRoomEmptyHourLive,
    // Technician shift hours (GATE_TECH_SHIFT_HOURS), read at call time, and the shifts themselves.
    shiftHoursOn: require('../../config/feature-gates').techShiftHoursLive,
    loadTechShifts: eligibility.loadTechShifts,
    // The later-days scan's gate (GATE_MAKE_ROOM_LATER_DAYS), read at call time.
    laterDaysOn: require('../../config/feature-gates').makeRoomLaterDaysLive,
  };
}

function summaryOf(candidate) {
  return {
    date: candidate.dateStr, start: hhmm(candidate.startMin), techId: candidate.techId, shiftMin: candidate.shiftMin,
    detourMin: candidate.detourMin, savingMin: candidate.savingMin,
    ...(candidate.emptyHour ? { emptyHour: true } : {}),
    moves: candidate.moves.map((m) => ({ id: m.row.id, from: hhmm(m.fromMin), to: hhmm(m.toMin) })),
  };
}

// Full-check reasons a 2-hour move cannot change: the moved stops' own facts (the 2-hour chain holds every stop of the
// 1-hour one, from the same first stop) and a failed check.
const SAME_FOR_ANY_SHIFT = /^(changed$|fixed_|reminders_|prefs_unreadable$|error$|free_as_is$)/;

// One full check within the budget: null when every rule holds, else why, or TIMED_OUT.
async function checkOne(candidate, ctx) {
  try {
    return await ctx.budget.race(() => fullCheck(candidate, ctx));
  } catch {
    return 'error';
  }
}

// The candidates that need reads, best first (`order`, by default the best saving), at most `limit`, within the budget.
// An hour whose 1-hour move fails is checked again with its 2-hour move (owner 2026-11-07 "B"); the hour counts once,
// with the last reason or the passing move. `onChecked` hears each hour that was fully checked.
async function checkHour(candidate, ctx, report) {
  let checkedMove = candidate;
  let why = await checkOne(candidate, ctx);
  for (let next = candidate.later; next && why && why !== TIMED_OUT; next = next.later) {
    // An earlier move is another chain, so a later chain's fixed stop does not rule it out.
    if (SAME_FOR_ANY_SHIFT.test(why) && Math.sign(next.shiftMin) === Math.sign(checkedMove.shiftMin)) continue;
    report.twoHourTried += 1;
    checkedMove = next;
    why = await checkOne(checkedMove, ctx);
  }
  return { why, checkedMove };
}

// `stopAfterPass` ends the walk at the first passing hour (the page's offer: candidates are in earliest order).
async function checkCandidates(candidates, { conn, env, request, budget, report, caches, order = bySaving, limit = MAX_FULL_CHECKS, onChecked, stopAfterPass = false }) {
  const ctx = { conn, env, request, budget, caches };
  for (const candidate of candidates.sort(order).slice(0, limit)) {
    const { why, checkedMove } = await checkHour(candidate, ctx, report);
    if (why === TIMED_OUT) {
      report.timedOut = true;
      return;
    }
    report.checked += 1;
    if (why) tally(report, why);
    else report.passed.push(summaryOf(checkedMove));
    if (onChecked) onChecked(candidate, why);
    if (stopAfterPass && !why) return;
  }
}

// Whole days from `dateStr` to `laterDateStr` (both ET dates), or null.
function daysBetween(dateStr, laterDateStr) {
  if (!dateStr || !laterDateStr) return null;
  return Math.round((Date.parse(`${laterDateStr}T12:00:00Z`) - Date.parse(`${dateStr}T12:00:00Z`)) / 86400000);
}

// Every hour a stop starts on the given days, for the technicians the finder would use.
function collectCandidates(days, { open, env, request, report }) {
  const found = [];
  for (const [dateStr, rows] of days) {
    for (const techId of techIdsOf(rows)) {
      if (open(dateStr, techId)) found.push(...dayCandidates({ dateStr, rows, techId, env, request, report }));
      else tally(report, 'tech_day_closed');
    }
  }
  return found;
}

// The sooner-day measurement (log only): the hours on days before the first day of the customer's list that the same
// rules would give, with the saving bar swapped for the drive cap. Never throws: it must not cost the saving pass its
// turn. It fills report.sooner.
// `offerOnly` (the page's offer, mode on): no travel-gap screen, the earliest hour first, and the walk ends at the first
// hour that passes, which is then the earliest one.
async function runSoonerPass(report, { dayRows, pool, open, soonerCap, request, conn, env, budget, caches, offerOnly = false }) {
  const freeDays = new Set(pool.map((slot) => slot?.date).filter(Boolean));
  const firstFreeDay = [...freeDays].sort()[0] ?? null;
  const before = [...dayRows].filter(([dateStr]) => firstFreeDay == null || dateStr < firstFreeDay);
  // GATE_MAKE_ROOM_LATER_DAYS: also the days after the first free day that have no free hour in the list.
  const laterOn = typeof env.laterDaysOn === 'function' && env.laterDaysOn() === true;
  const later = laterOn && firstFreeDay != null ? [...dayRows].filter(([dateStr]) => dateStr > firstFreeDay && !freeDays.has(dateStr)) : [];
  const days = [...before, ...later];
  const sooner = {
    firstFreeDay, daysBefore: before.length, ...(laterOn ? { laterDays: later.length } : {}), capMin: env.customerMaxDetourMinutes(), tried: 0, candidates: 0, checked: 0,
    twoHourTried: 0, passed: [], byReason: {}, screenOn: false,
    screen: { pass: 0, overlap: 0, gap_before: 0, gap_after: 0 }, screenWrong: { saidPass_failed: 0, saidFail_passed: 0 }, timedOut: false,
  };
  report.sooner = sooner;
  try {
    const soonerRequest = { ...request, soonerCap };
    const found = collectCandidates(days, { open, env, request: soonerRequest, report: sooner });
    sooner.candidates = found.length;
    // filterCollidingSlots returns before its travel rule in capacity mode, so the screen is off there too.
    sooner.screenOn = !offerOnly && typeof env.travelGapEnabled === 'function' && !!env.travelGapEnabled() && !env.capacityOn();
    if (sooner.screenOn && found.length) {
      // The page loads the catalog before its own travel-gap rule; the expected minutes of a stop read it.
      if (await budget.race(() => Promise.resolve(env.ensureCatalogLoaded?.(conn)).catch(() => {})) === TIMED_OUT) {
        sooner.timedOut = true;
        return;
      }
      for (const candidate of found) {
        candidate.screen = screenCandidate(candidate, dayRows.get(candidate.dateStr) || [], { env, request: soonerRequest });
        sooner.screen[candidate.screen === null ? 'pass' : candidate.screen] += 1;
      }
    }
    // How often the screen's guess matched the full check.
    const onChecked = (candidate, why) => {
      if (!sooner.screenOn) return;
      if (candidate.screen === null && why) sooner.screenWrong.saidPass_failed += 1;
      if (candidate.screen !== null && !why) sooner.screenWrong.saidFail_passed += 1;
    };
    await checkCandidates(found, { conn, env, request: soonerRequest, budget, report: sooner, caches, order: bySooner, limit: laterOn ? MAX_LATER_DAY_CHECKS : MAX_SOONER_CHECKS, onChecked, stopAfterPass: offerOnly });
  } catch (err) {
    sooner.error = err?.message || String(err);
  }
  sooner.passed = sooner.passed.map((hour) => ({ ...hour, daysGained: daysBetween(hour.date, firstFreeDay) }));
}

// The new visit's minutes: the caller's whole minutes, or 60 when it gives none.
function plannedMinutes(durationMinutes) {
  return Number(durationMinutes) > 0 ? Math.round(Number(durationMinutes)) : 60;
}

// The reads the finder and the hold's proof both start from, under one budget: { env, dayRows, open, caps }, or null when
// the budget ran out (report.timedOut) or a day read failed (loadDays records it).
async function loadCheckFacts(conn, deps, { dates, estimateId, excludeServiceIds = [], capabilityRows, zoneSlug, budget, report, now, writeProof = false }) {
  const base = deps || defaultDeps({ writeProof });
  const homes = await budget.race(() => base.loadTechStartPoints(conn));
  const holdIds = homes === TIMED_OUT ? TIMED_OUT : await budget.race(() => base.ownHoldIds(conn, estimateId));
  if (holdIds === TIMED_OUT) {
    report.timedOut = true;
    return null;
  }
  const excludedIds = new Set([...holdIds, ...(excludeServiceIds || []).map(String)]);
  const env = { ...base, homeOf: (techId) => base.homeFromMap(homes, techId), techBlind: base.techBlind() };
  const dayRows = await loadDays(conn, env, { dates, holdIds: excludedIds, budget, report });
  if (!dayRows) return null;
  const open = await budget.race(() => loadOpenTechDays(conn, env, { dates, capabilityRows, budget }));
  const caps = open === TIMED_OUT ? TIMED_OUT : await budget.race(() => loadDetourCaps(conn, env, zoneSlug));
  if (caps === TIMED_OUT) {
    report.timedOut = true;
    return null;
  }
  // GATE_TECH_SHIFT_HOURS (D4): the shift hours every hour and every moved stop is held to (tryHour, buildChain). Read
  // only while the gate is on; a failed read throws, so the check offers nothing and the hold's proof fails.
  if (typeof base.shiftHoursOn === 'function' && base.shiftHoursOn() === true) {
    const shiftOf = await budget.race(() => base.loadTechShifts(conn, { now }));
    if (shiftOf === TIMED_OUT) {
      report.timedOut = true;
      return null;
    }
    env.shiftOf = shiftOf;
  }
  return { env, dayRows, open, caps };
}

async function runSavingOfferPass(report, { dayRows, open, soonerCap = null, request, conn, env, budget, caches }) {
  if (!request.includeSavingPass || report.sooner.passed.length || report.timedOut || budget.spent() || !request.bestFree) return;
  const savingRequest = soonerCap ? { ...request, soonerCap, enforceSavingBar: true } : request;
  const candidates = collectCandidates(dayRows, { open, env, request: savingRequest, report });
  report.candidates = candidates.length;
  await checkCandidates(candidates, { conn, env, request: savingRequest, budget, report, caches, stopAfterPass: true });
}

function buildMakeRoomRequest({ point, durationMin, admit, placement, now, bestFree = null, estimateId = null, excludeServiceIds = [], detourCap, soonerCap, candidateExpectedMinutes, prospectiveService = null, offerOnly = false, includeSavingPass = false }) {
  return {
    point,
    durationMin,
    admit,
    placement,
    now,
    bestFree,
    estimateId,
    excludeServiceIds: Array.isArray(excludeServiceIds) ? excludeServiceIds.map(String) : [],
    detourCap,
    ...(soonerCap !== undefined ? { soonerCap } : {}),
    candidateExpectedMinutes,
    prospectiveService,
    otherChains: offerOnly,
    includeSavingPass,
  };
}

async function findMakeRoom(report, { conn, pool, point, durationMin, candidateExpectedMinutes, prospectiveService = null, estimateId, excludeServiceIds = [], capabilityRows, zoneSlug, dateFrom, dateTo, admit, placement, now, budget, deps, offerOnly = false, includeSavingPass = false }) {
  const dates = datesFor({ dateFrom, dateTo, pool });
  report.dates = dates.length;
  // The setup reads run under the same budget as every later read.
  const facts = await loadCheckFacts(conn, deps, { dates, estimateId, excludeServiceIds, capabilityRows, zoneSlug, budget, report, now });
  if (!facts) return;
  const { env, dayRows, open, caps } = facts;
  const bestFree = bestFreeTime(pool, { dayRows, homeOf: env.homeOf, point, legMin: env.legMin });
  report.free = { count: pool.length, best: bestFree };
  // otherChains: the page's offer also skips a chain another live make-room hold takes (otherHoldTakesChain).
  const request = buildMakeRoomRequest({
    point, durationMin, admit, placement, now, bestFree, estimateId, excludeServiceIds,
    detourCap: caps.detourCap, candidateExpectedMinutes, prospectiveService, offerOnly, includeSavingPass,
  });
  // Both passes share what the reads return. The saving pass (the approved offer rule) runs first and unchanged; the
  // log-only sooner pass gets what is left of the budget.
  const caches = { blocks: new Map(), routes: new Map(), days: new Map(), moved: new Map() };
  if (offerOnly) {
    // Mode on: offer the earliest passing sooner slot; when no sooner slot passes and a free baseline exists,
    // fall back to a route-tightening swap (MIN_SAVING_MIN+ drive minutes saved) bounded by soonerCap so verifyMakeRoomHour agrees.
    report.offerOnly = true;
    await runSoonerPass(report, { dayRows, pool, open, soonerCap: caps.soonerCap, request, conn, env, budget, caches, offerOnly });
    await runSavingOfferPass(report, { dayRows, open, soonerCap: caps.soonerCap, request, conn, env, budget, caches });
    report.passed = report.sooner.passed.length ? report.sooner.passed : report.passed;
    return;
  }
  const candidates = collectCandidates(dayRows, { open, env, request, report });
  report.candidates = candidates.length;
  await checkCandidates(candidates, { conn, env, request, budget, report, caches });
  await runSoonerPass(report, { dayRows, pool, open, soonerCap: caps.soonerCap, request, conn, env, budget, caches });
}

// The sooner pass's line items: its best hour is the earliest day that passed.
function soonerLog(sooner) {
  if (!sooner) return '';
  const best = [...sooner.passed].sort((a, b) => a.date.localeCompare(b.date) || a.start.localeCompare(b.start))[0];
  return ` sooner_first_free=${sooner.firstFreeDay ?? '-'} sooner_checked=${sooner.checked} sooner_passed=${sooner.passed.length}`
    + ` sooner_best=${best ? `${best.date} ${best.start} +${best.shiftMin}` : '-'} sooner_days_gained=${best ? best.daysGained ?? '-' : '-'}`
    + ` sooner_detour=${best ? best.detourMin : '-'}`;
}

function logReport(report) {
  const best = report.passed[0];
  const saving = best ? (best.savingMin == null ? 'no_free_time' : best.savingMin) : '-';
  logger.info(`[booking-make-room] mode=${report.mode} surface=${report.surface} free=${report.free ? report.free.count : '-'}`
    + ` best_free=${report.free?.best ? report.free.best.detourMin : '-'} dates=${report.dates} tried=${report.tried}`
    + ` candidates=${report.candidates} checked=${report.checked} two_hour_tried=${report.twoHourTried} passed=${report.passed.length}`
    + ` best_saving=${saving} best_shift=${best ? best.shiftMin : '-'} moved=${best ? best.moves.length : '-'} timed_out=${report.timedOut} ms=${report.ms}`
    + soonerLog(report.sooner)
    + (report.skipped ? ` skipped=${report.skipped}` : '') + (report.error ? ` error=${String(report.error).slice(0, 120)}` : ''));
}

// Ids, dates, hours and minutes only: no name, address, phone or pin.
function checkRow(report) {
  const best = report.passed[0] || null;
  return {
    mode: report.mode,
    surface: report.surface,
    estimate_id: report.estimateId,
    fired: !!best,
    best_saving_min: best && best.savingMin != null ? Math.round(best.savingMin) : null,
    moved_count: best ? best.moves.length : null,
    report: JSON.stringify(report),
  };
}

/**
 * Checks one offered list and records the result. Never throws; the caller does not wait for it.
 * @param {object} args
 * @param {'shadow'|'on'} args.mode
 * @param {string} [args.surface]       'estimate'
 * @param {string} [args.estimateId]    its own live hold is not a stop
 * @param {Array}  args.pool            the final free list ({ date, windowStart, techId })
 * @param {object} args.coords          the new customer's pin { lat, lng }
 * @param {number} args.durationMinutes the new visit's length
 * @param {number} [args.candidateExpectedMinutes] the new visit's expected service minutes (the page's travel-gap credit)
 * @param {string} args.dateFrom        the request's first and last ET dates
 * @param {string} args.dateTo
 * @param {Function} args.admit         slot -> true when the page could offer it
 * @param {Function} args.placement     async (slot, Map<stop id, minutes later>) -> true, or why the page's own
 *                                      placement rules refuse the new visit on the moved day
 * @param {Array}  [args.capabilityRows] this estimate's services as technician-capabilities rows ({ service_type })
 * @param {string} [args.zoneSlug]      the request's route-day zone (the page passes find-time the same one)
 * @param {number} [args.budgetMs]      the check's time budget
 * @param {number} [args.lingerMs]      how long a check that ran out of time waits for the reads it already sent
 * @returns {Promise<object>} the report, once the check's own reads have answered (at most lingerMs after it ended)
 */
async function recordMakeRoomCheck(args = {}) {
  const run = await runCheck(args);
  await finishCheck(run.knex, run.report, { budget: run.budget, lingerMs: args.lingerMs ?? LINGER_MS });
  return run.report;
}

// The check itself, without its log row: { report, knex, budget }.
async function runCheck({ mode, surface = 'estimate', estimateId = null, excludeServiceIds = [], pool, coords, durationMinutes, candidateExpectedMinutes, prospectiveService = null, capabilityRows, zoneSlug,
  dateFrom, dateTo, admit, placement, now = new Date(), conn, deps, budgetMs = DEFAULT_BUDGET_MS, offerOnly = false, includeSavingPass = false } = {}) {
  const startedAt = Date.now();
  const budget = makeBudget(startedAt + budgetMs);
  const report = { mode, surface, estimateId, durationMin: null, free: null, dates: 0, tried: 0, candidates: 0, checked: 0, twoHourTried: 0, passed: [], byReason: {}, timedOut: false, skipped: null, error: null, ms: 0, sooner: null };
  const knex = conn || require('../../models/db');
  try {
    const point = pointOf(coords);
    report.durationMin = plannedMinutes(durationMinutes);
    if (!point) report.skipped = 'no_pin';
    else if (typeof admit !== 'function' || typeof placement !== 'function' || !dateFrom || !dateTo) report.skipped = 'no_request';
    else {
      await findMakeRoom(report, {
        conn: knex, pool: Array.isArray(pool) ? pool : [], point, durationMin: report.durationMin, candidateExpectedMinutes, prospectiveService, estimateId, excludeServiceIds,
        capabilityRows, zoneSlug,
        dateFrom, dateTo, admit, placement, now, budget, deps, offerOnly, includeSavingPass,
      });
    }
  } catch (err) {
    report.error = err?.message || String(err);
  }
  report.ms = Date.now() - startedAt;
  return { report, knex, budget };
}

// Logs and records the report, then waits for the reads a timed-out check already sent: the caller, and so the
// in-flight slot, waits with it.
async function finishCheck(knex, report, { budget, lingerMs }) {
  try { logReport(report); } catch { /* logging never breaks a check */ }
  try {
    await knex(TABLE).insert(checkRow(report));
  } catch (err) {
    logger.warn(`[booking-make-room] could not record the check: ${err.message}`);
  }
  if (!(await budget.settledWithin(lingerMs))) {
    logger.warn(`[booking-make-room] a read was still running ${lingerMs} ms after the check ended; its slot is free again`);
  }
}

const inFlight = new Set();
const lastStarted = new Map();
const offersInFlight = new Set();

/**
 * Starts one check in the background, or drops the request: at most MAX_IN_FLIGHT checks at once, and one estimate
 * at most once per DEDUPE_MS (Codex security review: a link holder can ask for many lists in a row). A dropped
 * request records nothing. A check holds its slot until recordMakeRoomCheck returns: after its row, and after the
 * reads a timed-out check already sent (at most LINGER_MS). Always returns a promise that never rejects.
 */
function startBackgroundCheck(args, { nowMs = Date.now() } = {}) {
  const key = args?.estimateId ? String(args.estimateId) : null;
  if (inFlight.size >= MAX_IN_FLIGHT || (key && nowMs - (lastStarted.get(key) ?? -Infinity) < DEDUPE_MS)) return Promise.resolve(null);
  for (const [id, at] of lastStarted) if (nowMs - at >= DEDUPE_MS) lastStarted.delete(id);
  const token = Symbol('check');
  inFlight.add(token);
  if (key) lastStarted.set(key, nowMs);
  return recordMakeRoomCheck(args).catch(() => null).finally(() => inFlight.delete(token));
}

function resetBackgroundChecks() {
  inFlight.clear();
  lastStarted.clear();
  offersInFlight.clear();
}

/**
 * The page's offer (mode on): the sooner pass run now, within OFFER_BUDGET_MS, by the same finder and the same checks as
 * the background check (the saving pass is skipped). Takes the background check's arguments and returns
 * { hours, report }: `hours` are the passing hours, earliest first (at most one today: the walk ends at the first pass),
 * each { date, start, techId, shiftMin, detourMin, moves }. On any error, a time-out before a pass, or too many offer
 * passes at once, `hours` is [] and the page serves its free list. Records the one booking_make_room_checks row, but
 * the caller never waits for the row or for the reads a timed-out pass left behind. Never throws; writes no visit.
 */
async function findMakeRoomOffers(args = {}) {
  if (offersInFlight.size >= MAX_OFFERS_IN_FLIGHT) return { hours: [], report: null };
  const token = Symbol('offer');
  offersInFlight.add(token);
  try {
    const run = await runCheck({ ...args, mode: 'on', surface: args.surface || 'estimate', offerOnly: true, budgetMs: args.budgetMs ?? OFFER_BUDGET_MS });
    finishCheck(run.knex, run.report, { budget: run.budget, lingerMs: args.lingerMs ?? LINGER_MS })
      .catch(() => {})
      .finally(() => offersInFlight.delete(token));
    const { report } = run;
    const passed = report.error || report.skipped ? [] : (report.passed || []);
    const hours = [...passed].sort((a, b) => a.date.localeCompare(b.date) || a.start.localeCompare(b.start));
    return { hours, report };
  } catch {
    offersInFlight.delete(token);
    return { hours: [], report: null };
  }
}

/**
 * The hold's proof of one make-room hour, run inside the reserve transaction (and again at an extend) after the date and
 * technician-day locks: the same quick checks and the same full check the finder runs for that hour, on the data as it
 * is now, with the sooner rule's drive cap in place of the saving bar. The chain is rebuilt from the day's stops, so a
 * stop that moved, was locked or was taken since the offer fails it.
 * @param {object} args  conn (the reserve transaction), date, startMin, techId, durationMinutes, point, estimateId,
 *   candidateExpectedMinutes, capabilityRows, zoneSlug, admit, placement (the same two functions the offer used)
 * @returns {Promise<{ shiftMin, moves: Array<{ id, from, to, widthMin }> } | { reason }>} never throws
 */
function validateVerifyInput(opts) {
  const pin = pointOf(opts.point);
  if (!pin) return { reason: 'no_pin' };
  if (!opts.techId || !opts.date || !Number.isFinite(opts.startMin)) return { reason: 'no_hour' };
  if (typeof opts.admit !== 'function' || typeof opts.placement !== 'function') return { reason: 'no_request' };
  return { pin };
}

async function verifyMakeRoomHour(opts = {}) {
  const budget = makeBudget(Date.now() + (opts.budgetMs || VERIFY_BUDGET_MS));
  const timedOut = { reason: 'timed_out' };
  try {
    const checked = validateVerifyInput(opts);
    if (checked.reason) return { reason: checked.reason };
    const scratch = { byReason: {}, timedOut: false, twoHourTried: 0 };
    const effectiveNow = opts.now || new Date();
    // Recheck the destination under the booking locks, including stops staff booked from this estimate.
    const facts = await loadCheckFacts(opts.conn, opts.deps, {
      dates: [opts.date], estimateId: opts.estimateId || null, excludeServiceIds: opts.excludeServiceIds || [],
      capabilityRows: opts.capabilityRows, zoneSlug: opts.zoneSlug, budget, report: scratch, now: effectiveNow, writeProof: true,
    });
    if (!facts) return timedOut;
    const { env, dayRows, open, caps } = facts;
    if (!open(opts.date, opts.techId)) return { reason: 'tech_day_closed' };
    const request = buildMakeRoomRequest({
      point: checked.pin, durationMin: plannedMinutes(opts.durationMinutes), admit: opts.admit, placement: opts.placement,
      now: effectiveNow, estimateId: opts.estimateId || null, excludeServiceIds: opts.excludeServiceIds || [],
      detourCap: caps.detourCap, soonerCap: caps.soonerCap,
      candidateExpectedMinutes: opts.candidateExpectedMinutes, prospectiveService: opts.prospectiveService,
    });
    const { day, reason: dayReason } = dayFacts({ dateStr: opts.date, rows: dayRows.get(opts.date), techId: opts.techId, env, request });
    if (!day) return { reason: dayReason };
    const hour = tryHour({ day, startMin: opts.startMin, env, request });
    if (!hour.candidate) return { reason: hour.reason };
    const caches = { blocks: new Map(), routes: new Map(), days: new Map(), moved: new Map() };
    const { why, checkedMove } = await checkHour(hour.candidate, { conn: opts.conn, env, request, budget, caches }, scratch);
    if (why === TIMED_OUT) return timedOut;
    if (why) return { reason: why };
    return {
      shiftMin: checkedMove.shiftMin,
      moves: checkedMove.moves.map((m) => ({ id: m.row.id, from: hhmm(m.fromMin), to: hhmm(m.toMin), widthMin: m.widthMin })),
    };
  } catch (err) {
    logger.warn(`[booking-make-room] could not verify the hour: ${err?.message || err}`);
    return { reason: 'error' };
  }
}

module.exports = {
  bookingMakeRoomMode,
  startBackgroundCheck,
  recordMakeRoomCheck,
  findMakeRoomOffers,
  verifyMakeRoomHour,
  loadOpenTechDays,
  _internals: { buildChain, shiftsFor, MAX_SHIFT_MIN, EMPTY_HOUR_MAX_VISIT_MIN, EMPTY_HOUR_REACH_MIN, emptyHourStarts, bestFreeTime, addedDrive, neighbours, tryHour, remindersOn, remindersByText, moveBlockedReason, datesFor, bySaving, bySooner, daysBetween, defaultDeps, resetBackgroundChecks, makeBudget, TIMED_OUT, MIN_SAVING_MIN, MAX_FULL_CHECKS, MAX_SOONER_CHECKS, MAX_LATER_DAY_CHECKS, MAX_IN_FLIGHT, MAX_OFFERS_IN_FLIGHT, OFFER_BUDGET_MS, DEDUPE_MS, LINGER_MS, MOVED_BY },
};
