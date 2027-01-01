/**
 * FLEX-TIER — Flexible-tier day moves for existing visits
 * (owner-approved 2026-09-25/26, capacity-picker-scope-20260925.md §11:
 * "this is costing us the most money"). Runs INSIDE the auto-dispatch pass,
 * ACTIVE ONLY while GATE_AUTO_DISPATCH_FLEX_TIER is on (see
 * config.js/feature-gates.js) — off, none of this module runs.
 *
 * Owner rules:
 *   Fixed       = only a visit with "Customer asked for this time" (the
 *                 office box, first visit only on a series), a Waves
 *                 Assessment and a visit staff locked (eligibility.js
 *                 isPersonPlacedVisit), plus the told lock and the freeze
 *                 below. Owner 2026-11-26 ("the only visits that should not
 *                 be moved are these ... even reservices or reschedules by
 *                 customers can be moved"; "lock waves assessments, but clear
 *                 the rest") replaced the 2026-09-25 Fixed tier (a series'
 *                 first visit and every one-time visit). A plan's first visit
 *                 (the parent row) is its own series' key (seriesKeyOf); its
 *                 night move is stamped as a this-visit-only exception so the
 *                 plan keeps its dates (rebooker.js dateExceptionStamp). A
 *                 one-time visit has no series: no neighbors, the ±5 band.
 *                 A booster-month row stays out (eligibility.js).
 *   Flexible tier = everything eligibility.js lets through. May re-time SAME
 *                 DAY, or move as many days as its plan allows
 *                 (PLAN_MOVE_RULES; ±5 for a visit with no plan), SILENTLY —
 *                 no customer comms (apply.js's rebooker call is unchanged;
 *                 it already sends none) — until FLEX_TIER_FREEZE_HOURS
 *                 before the visit (25 h for the night pass, owner 2026-11-03:
 *                 the 24-hour reminder is the lock, and
 *                 the 72-hour reminder locks nothing). That freeze is
 *                 deliberately wider than route-tiers' own reminder-claimable
 *                 band (72.25 h; 24.25 h gate on) and fully covers it, so the
 *                 reminder — which reads the
 *                 scheduled_services_sync_reminder-synced row at SEND time,
 *                 not a snapshot (verified: the DB trigger keeps
 *                 appointment_reminders.appointment_time in lockstep with
 *                 every scheduled_date/window_start UPDATE, auto-dispatch's
 *                 included, and the cron's own SELECT re-reads the table
 *                 fresh each 15-minute tick) — always carries the FINAL
 *                 window.
 *   Anchor      = the band's allowance (that visit's own radius) is
 *                 measured from the visit's DURABLE original date as well as
 *                 its current one: route-tiers' cumulative drift anchor
 *                 (loadAnchorMap / resolveAnchor — the earliest
 *                 pre-auto-dispatch date on record), so successive nightly
 *                 moves can never add up past that radius from the date the
 *                 series gave the visit.
 *   Guard       = a move must never cross the series' adjacent occurrence:
 *                 series order is COALESCE(date_exception_cadence_date,
 *                 scheduled_date) among the parent row and its live children
 *                 (rebooker.js's own seriesPosition/readSiblings key, reused
 *                 here via loadSeriesNeighbors rather than re-derived) — and
 *                 never reach or cross any other live occurrence's ACTUAL
 *                 date either, since a rescheduled occurrence (a date
 *                 exception) can sit well inside its cadence slot.
 *   Gap         = nor may it land closer than the plan's gap to another visit
 *                 of the plan, the last finished one included (gapBounds).
 */
const { toDateStr, shiftDateStr } = require('./dates');
const { MIN_DESTINATION_DAYS_OUT, daysBetween } = require('./route-tiers');
const { etParts, etDateString } = require('../../utils/datetime-et');
const { isLawnCareService } = require('./mowing-days');

// Owner-ruled constants (not env-tunable — the gate is the kill switch, the
// numbers themselves are the approved policy, same convention as
// route-tiers.js's tier ladder).
const FLEX_TIER_RADIUS_DAYS = 5;
// How far one visit may move, and how close it may come to the nearest other visit of its plan, by how often the plan
// repeats (owner 2026-12-31: "monthly can be 8 days. Bi-monthly 11, quarterly 14"; the rest as proposed to him that day).
// The first row whose `everyDays` the plan reaches applies. A plan shorter than these, or one that cannot be read, keeps
// FLEX_TIER_RADIUS_DAYS and no gap of its own (the crossing guard still holds).
const PLAN_MOVE_RULES = Object.freeze([
  { everyDays: 84, radiusDays: 14, gapDays: 60 }, // quarterly, semiannual, annual
  { everyDays: 56, radiusDays: 11, gapDays: 40 }, // bimonthly
  { everyDays: 42, radiusDays: 7, gapDays: 30 }, // 6-week lawn
  { everyDays: 28, radiusDays: 8, gapDays: 21 }, // monthly
]);
// Some lawn products have a most-per-30-days label limit, so no lawn plan is moved to less than 30 days apart.
const LAWN_GAP_DAYS = 30;
const PATTERN_DAYS = Object.freeze({
  lawn_rounds_9: 42, every_6_weeks: 42, monthly_nth_weekday: 30, seasonal_feb_oct: 30,
});
const FLEX_TIER_FREEZE_HOURS = 73;
// Owner 2026-11-03: the night pass's lock is the 24-hour
// reminder. 25 = 24 plus the same 1-hour margin 73 has over 72, and it must
// keep covering route-tiers' REMINDER_SENDABLE_HOURS_24H (24.25), the band the
// 24-hour reminder can still claim. 73 above is the 09-25 rule, kept for
// callers that do not pass `lock24h`.
const FLEX_TIER_FREEZE_HOURS_24H = 25;

// Days between visits of the plan, from the visit's OWN row; 0 when the pattern is unknown, null or malformed (fail closed).
// rebooker is required lazily: it is a large module and apply.js already loads it.
function planEveryDays(service) {
  const pattern = service && service.recurring_pattern;
  if (typeof pattern !== 'string') return 0;
  if (pattern === 'custom') return Number(service.recurring_interval_days) || 0;
  const own = (table) => (Object.prototype.hasOwnProperty.call(table, pattern) ? table[pattern] : 0);
  return own(PATTERN_DAYS) || own(require('../rebooker').MONTH_RECURRENCE_INTERVALS) * 30;
}

/** { radiusDays, gapDays } for one visit. */
function planMoveRule(service) {
  const every = planEveryDays(service);
  const rule = PLAN_MOVE_RULES.find((r) => every >= r.everyDays);
  if (!rule) return { radiusDays: FLEX_TIER_RADIUS_DAYS, gapDays: 0 };
  const gapDays = isLawnCareService(service.service_type) ? Math.max(rule.gapDays, LAWN_GAP_DAYS) : rule.gapDays;
  return { radiusDays: rule.radiusDays, gapDays };
}

const APPROVED_RADII = new Set(PLAN_MOVE_RULES.map((r) => r.radiusDays));
// A caller's radius is used only when it is exactly one of the approved ones; anything else reads the default.
function approvedRadius(radiusDays) {
  return APPROVED_RADII.has(radiusDays) ? radiusDays : FLEX_TIER_RADIUS_DAYS;
}

/**
 * The dates a day move of `self` must stay inside so it never lands closer than its plan's gap to another visit of the
 * plan, by ACTUAL date: { gapFrom, gapTo }, either null when nothing bounds that side. `family` is every row of the series
 * that is or was a visit, the finished ones included. A skipped, rescheduled or no-show row is no visit and does not count.
 * Two visits already closer than the gap may not get any closer. An unreadable date pins the visit to its own day
 * (fail closed).
 */
function gapBounds(family, self) {
  let gapFrom = null;
  let gapTo = null;
  for (const o of family) {
    if (!self.gapDays || o.id === self.id || o.noVisit) continue;
    const ahead = daysBetween(self.actual, o.actual);
    if (ahead === null) return { gapFrom: self.actual, gapTo: self.actual };
    const keep = Math.min(self.gapDays, Math.abs(ahead));
    if (ahead < 0) gapFrom = latestDate(gapFrom, shiftDateStr(o.actual, keep));
    if (ahead > 0) gapTo = earliestDate(gapTo, shiftDateStr(o.actual, -keep));
  }
  return { gapFrom, gapTo };
}

/** The flex tier's freeze, in hours. The night pass passes `lock24h`
 *  true (owner 2026-11-03). */
function flexFreezeHoursFor(lock24h) {
  return lock24h === true ? FLEX_TIER_FREEZE_HOURS_24H : FLEX_TIER_FREEZE_HOURS;
}

// A series row in one of these holds its cadence slot (the crossing guard reads it) but no visit happens on it, so the
// plan's gap does not count it (candidate-slots and rebooker.js leave the same rows out).
const NO_VISIT_STATUSES = new Set(['skipped', 'rescheduled', 'no_show']);

/** One row's position in its series — mirrors rebooker.js's seriesPosition. */
function seriesPosition(row) {
  return toDateStr(row.date_exception === true && row.date_exception_cadence_date
    ? row.date_exception_cadence_date
    : row.scheduled_date);
}

// A one-time visit: no plan behind it (not recurring, no parent row). A
// booster-month row (not recurring WITH a parent) is not one: eligibility.js
// keeps it out of the run.
function isOneTimeVisit(row) {
  return !!row && row.is_recurring !== true && row.recurring_parent_id == null;
}

// The id that keys a visit's series: its parent row's, or its own when it IS
// the parent row (a plan's first visit). Null for a visit with no series.
function seriesKeyOf(row) {
  if (!row) return null;
  if (row.recurring_parent_id) return row.recurring_parent_id;
  return row.is_recurring === true ? row.id : null;
}

// Parent ids per read — keeps each whereIn well inside Postgres' bind limit
// on a large run (loadEligibleServices caps a run at 5,000 visits).
const NEIGHBOR_CHUNK = 1000;

/**
 * The bounds a move of positioned[idx] must stay strictly inside: its
 * cadence neighbors' series positions (as before) AND the nearest other
 * live occurrence's ACTUAL scheduled_date on each side (Codex #4995 P1) — an
 * occurrence rescheduled by a date exception can sit well inside its
 * cadence slot, or even past a closer cadence neighbor, and a bound on
 * cadence dates alone would let the move land on or cross it.
 */
function adjacentBounds(positioned, idx) {
  const self = positioned[idx];
  let prev = idx > 0 ? positioned[idx - 1].position : null;
  let next = idx < positioned.length - 1 ? positioned[idx + 1].position : null;
  for (const o of positioned) {
    if (o.id === self.id || !o.actual || !self.actual) continue;
    if (o.actual < self.actual && (!prev || o.actual > prev)) prev = o.actual;
    if (o.actual > self.actual && (!next || o.actual < next)) next = o.actual;
  }
  return { prev, next };
}

// A row joins each requested series it belongs to — as the parent row
// (id) and/or as a child (recurring_parent_id) — the same membership
// the per-series id-or-child predicate selects.
function joinFamilies(familyRows, rows) {
  for (const r of rows) {
    if (familyRows.has(String(r.id))) familyRows.get(String(r.id)).push(r);
    const parentKey = r.recurring_parent_id ? String(r.recurring_parent_id) : null;
    if (parentKey && familyRows.has(parentKey)) familyRows.get(parentKey).push(r);
  }
}

// One series row as the neighbor read orders it; the plan's rule and `noVisit` only when the move rule is asked for.
function positionedRow(r) {
  return { id: String(r.id), position: seriesPosition(r), actual: toDateStr(r.scheduled_date), done: r.status === 'completed',
    ...planMoveRule(r), noVisit: NO_VISIT_STATUSES.has(r.status) };
}

// The map entry for positioned[idx]: its bounds, its own radius and its plan's gap bounds in `family`.
function neighborEntry(positioned, idx, family) {
  return { ...adjacentBounds(positioned, idx), radiusDays: positioned[idx].radiusDays, ...gapBounds(family, positioned[idx]) };
}

/**
 * Bulk-load the adjacent occurrence dates for each of `services` (assumed
 * already Flexible-tier eligible — is_recurring, recurring_parent_id set): a
 * series' members are the parent row (its first visit) plus every non-
 * terminal child, ordered by seriesPosition. One query per NEIGHBOR_CHUNK
 * distinct parent ids (never one per series — a run can span thousands),
 * partitioned by series in memory. Returns Map<serviceId, {prev, next}>
 * ('YYYY-MM-DD' strings, or null when there is no occurrence on that side —
 * see adjacentBounds), or null on a query failure (fail closed — callers
 * must treat every visit as guard-unknown, i.e. no move, the same posture
 * route-tiers' loadAnchorMap takes). A service missing from its own
 * series' read gets NO entry, which callers treat the same way.
 *
 * Each entry also carries the plan's move rule. `radiusDays` is planMoveRule of the
 * visit's OWN row as this read saw it (under `lock` at apply time, so the
 * pattern the move commits against, not a pass-1 value). `gapFrom` / `gapTo`
 * are gapBounds; for them the read also returns the series' finished visits.
 *
 * `lock` (the apply-time authoritative read only): FOR SHARE NOWAIT on every
 * live row read (Codex #4995 P1). The series fence (apply.js
 * fenceFlexSeries) serializes series writers, but an ordinary single-
 * occurrence reschedule (rebooker.reschedule — reschedule-public.js, admin
 * edits) never takes it. The row lock does: a neighbor edit committed first
 * is what this read returns, and one attempted after it waits for this
 * move's commit. NOWAIT so a neighbor already being edited refuses this move
 * at once (fail closed, retried next run) rather than waiting behind the
 * move's own locks.
 */
async function loadSeriesNeighbors(db, services, { lock = false } = {}) {
  const map = new Map();
  const byParent = new Map();
  for (const s of services || []) {
    if (!s) continue;
    // A one-time visit has no series: nothing to cross, the narrow band (owner 2026-11-26: one-time = ±5).
    if (isOneTimeVisit(s)) {
      map.set(s.id, { prev: null, next: null, radiusDays: FLEX_TIER_RADIUS_DAYS, gapFrom: null, gapTo: null });
      continue;
    }
    // A plan's first visit (the parent row) is its own series' key: its family is itself and its children.
    const parentId = seriesKeyOf(s);
    if (!parentId) continue;
    const key = String(parentId);
    if (!byParent.has(key)) byParent.set(key, []);
    byParent.get(key).push(s);
  }
  if (byParent.size === 0) return map;
  try {
    const parentIds = [...byParent.keys()];
    const familyRows = new Map(parentIds.map((id) => [id, []]));
    for (let i = 0; i < parentIds.length; i += NEIGHBOR_CHUNK) {
      const chunk = parentIds.slice(i, i + NEIGHBOR_CHUNK);
      let query = db('scheduled_services')
        .where(function withParentOrChild() { this.whereIn('id', chunk).orWhereIn('recurring_parent_id', chunk); })
        .whereNotIn('status', ['cancelled']);
      if (lock) query = query.forShare().noWait();
      const rows = await query
        .select('id', 'recurring_parent_id', 'status', 'scheduled_date', 'date_exception', 'date_exception_cadence_date', 'recurring_pattern', 'recurring_interval_days', 'service_type');
      joinFamilies(familyRows, rows);
    }
    for (const [parentId, members] of byParent) {
      // Every visit of the series counts for the gap, a finished one included; only live, positioned rows bound the crossing guard.
      const family = familyRows.get(parentId).map((r) => positionedRow(r));
      // A finished visit never anchors the crossing guard (as in rebooker.js's readSiblings).
      const positioned = family
        .filter((r) => r.position && !r.done)
        .sort((a, b) => (a.position < b.position ? -1 : (a.position > b.position ? 1 : 0)));
      for (const s of members) {
        const idx = positioned.findIndex((r) => r.id === String(s.id));
        if (idx > -1) map.set(s.id, neighborEntry(positioned, idx, family));
      }
    }
    return map;
  } catch (_) {
    return null; // fail closed upstream
  }
}

/**
 * The Flexible-tier candidate-date window for one visit. A DAY move lands in
 * one band: ±radius of its current date AND of its durable
 * anchor (`anchorDate`, route-tiers' resolveAnchor — the earliest
 * pre-auto-dispatch date on record; the current date when never moved), the
 * same intersection route-tiers' tierMoveWindow takes, so the allowance is
 * never reset by a previous night's move — never below
 * MIN_DESTINATION_DAYS_OUT of today, and never reaching or crossing the
 * series' adjacent occurrence (`neighbors`). The visit's own current date is
 * the one exception (same-day re-time is owner-mandated right up to the
 * freeze, and the freeze alone already keeps the current date safely in the
 * future — see FLEX_TIER_FREEZE_HOURS vs MIN_DESTINATION_DAYS_OUT above). It
 * joins the band on its own, never the dates between (Codex #4995 r3/r5):
 * when it sits below or above the band with dates between, `dayMoveFrom` /
 * `dayMoveTo` name the band's edge, and flexWindowAdmits is the one check of
 * a destination. A neighbor strictly on the wrong side of the current date —
 * a date-exception visit sitting ahead of its previous occurrence's slot, or
 * behind its next one — leaves no legal move at all: every day move would
 * cross it (Codex #4995 r7 P1). The lookahead horizon is the caller's
 * (candidate-slots.js caps any ctx.tierWindow).
 * The band is the visit's own radius (planMoveRule; a missing or unapproved `radiusDays` reads 5), and a day move stays
 * inside the plan's gap bounds (`neighbors.gapFrom` / `gapTo`, gapBounds).
 * Returns {dateFrom, dateTo[, dayMoveFrom][, dayMoveTo]} — the span to
 * generate candidates in — or null when nothing is legal, or the anchor is
 * unknown (fail closed — never guess a budget).
 */
function flexTierMoveWindow({
  origDate, anchorDate, today, neighbors, radiusDays,
}) {
  const orig = toDateStr(origDate);
  const anchor = toDateStr(anchorDate);
  if (!orig || !anchor || !today) return null;
  const { prev, next, gapFrom, gapTo } = neighbors || {};
  if ((prev && prev > orig) || (next && next < orig)) return null;
  const radius = approvedRadius(radiusDays);
  const prevFloor = prev ? shiftDateStr(prev, 1) : null;
  const nextCeil = next ? shiftDateStr(next, -1) : null;
  const from = latestDate(shiftDateStr(orig, -radius), shiftDateStr(anchor, -radius),
    shiftDateStr(today, MIN_DESTINATION_DAYS_OUT), prevFloor, gapFrom);
  const to = earliestDate(shiftDateStr(orig, radius), shiftDateStr(anchor, radius), nextCeil, gapTo);
  if (from > to) return { dateFrom: orig, dateTo: orig };
  const window = { dateFrom: earliestDate(from, orig), dateTo: latestDate(to, orig) };
  if (from > shiftDateStr(orig, 1)) window.dayMoveFrom = from;
  if (to < shiftDateStr(orig, -1)) window.dayMoveTo = to;
  return window;
}

// The latest / earliest of some 'YYYY-MM-DD' dates, ignoring absent ones.
function latestDate(...dates) {
  return dates.filter(Boolean).reduce((a, b) => (b > a ? b : a));
}
function earliestDate(...dates) {
  return dates.filter(Boolean).reduce((a, b) => (b < a ? b : a));
}

/**
 * Whether `date` is a legal flex destination for a visit now on `origDate`,
 * under its flexTierMoveWindow: inside [dateFrom, dateTo], and either the
 * current date itself (same-day re-time) or inside the day-move band
 * (`dayMoveFrom` / `dayMoveTo`, when the window carries them). Used by
 * candidate filtering and the apply-time guards alike.
 */
function flexWindowAdmits(window, origDate, date) {
  if (!window || !date || date < window.dateFrom || date > window.dateTo) return false;
  if (date === toDateStr(origDate)) return true;
  return !(window.dayMoveFrom && date < window.dayMoveFrom) && !(window.dayMoveTo && date > window.dayMoveTo);
}

/**
 * Direct freeze check (25 h for the night pass) from the visit's OWN schedule: scheduled_date + the
 * CANONICAL arrival start — reservation-arrival.js's arrivalStartForService,
 * the same resolution the reminder subsystem uses (scheduledServiceApptTime),
 * so a member of a combined work allocation freezes on the group's shared
 * (earlier) arrival, not its own later work slot — composed into the ET
 * instant via AppointmentReminders.composeScheduledApptTime. Both reused, not
 * re-derived; required lazily, the same way apply.js already requires the
 * reminders module.
 *
 * INDEPENDENT of reminder evidence (Codex pre-push P1): route-tiers'
 * loadReminderFreeze only ever ADDS a freeze — a sent flag, or the sender's
 * own claimable band, both read off `appointment_reminders` ROWS. A visit
 * with NO reminder row at all (not yet generated, a data gap, a race before
 * registration) is invisible to that check, and the Flexible tier's own
 * eligibility ctx (`ctx.flexTier`) skips eligibility.js's days-out lock
 * entirely — so this direct computation is the ONLY thing standing between
 * "no reminder row yet" and moving a visit that is due inside the freeze (25 hours for the night pass).
 * Fails closed: an uncomposable instant (missing/malformed scheduled_date
 * or window_start) freezes the visit; an unreadable arrival throws (below).
 */
async function ownScheduleFrozen(conn, service, now = new Date(), lock24h = false) {
  const { arrivalStartForService } = require('../reservation-arrival');
  // An unreadable arrival THROWS (Codex #4995 r5 P2): read as "frozen" it
  // would pass as an ordinary 73h skip, so a persistent fault could stop
  // every flex move while the run reported green. Thrown, the caller still
  // makes no move and the run records the failure (completed_with_errors).
  const arrivalStart = await arrivalStartForService(conn, service);
  return insideFreeze(service.scheduled_date, arrivalStart, now, lock24h);
}

// `date` + `start` composed into the ET instant (the reminders module's own
// composer) is within the flex freeze (flexFreezeHoursFor(lock24h): 73 h, or
// 25 h for the night pass) of `now` — or cannot be composed at all
// (fail closed).
function insideFreeze(date, start, now, lock24h = false) {
  const { composeScheduledApptTime } = require('../appointment-reminders');
  const apptTime = composeScheduledApptTime({ scheduled_date: date, window_start: start });
  if (!apptTime || Number.isNaN(apptTime.getTime())) return true;
  return apptTime.getTime() - now.getTime() <= flexFreezeHoursFor(lock24h) * 3600000;
}

// The whole-hour arrival shape reservation_arrival_start accepts from a stamp.
const STAMP_ARRIVAL = /^([01][0-9]|2[0-3]):00$/;

/**
 * The arrival reservation_arrival_start would report for this row once it
 * lands on `date` at `start` — the same rule as that SQL function
 * (migrations/20260906000020_reservation_arrival.js): a combined-allocation
 * stamp's shared arrival applies only on the stamp's own date, and only while
 * the row sits in its booked slot (arrival + allocation index × 60 minutes,
 * wrapping at midnight as `time + interval` does); anything else — including
 * a stale stamp on a row moved out of its slot — is the row's own start.
 */
function destinationArrival(service, date, start) {
  const stamp = service && service.reservation_service_mix;
  const ids = stamp && Array.isArray(stamp.allocatedServiceIds) ? stamp.allocatedServiceIds.map(String) : [];
  const index = ids.indexOf(String(service && service.id));
  const arrival = index > -1 && stamp.scheduledDate === date ? String(stamp.arrivalWindowStart || '') : '';
  if (!start || !STAMP_ARRIVAL.test(arrival)) return start;
  const slotHour = (Number(arrival.slice(0, 2)) + index) % 24;
  return String(start).slice(0, 5) === `${String(slotHour).padStart(2, '0')}:00` ? arrival : start;
}

/**
 * The DESTINATION's own freeze check (25 h for the night pass; Codex #4995 P1). The date window keeps a
 * visit's current date reachable for a same-day re-time, and a re-time to an
 * EARLIER hour can land inside the freeze while the current time sits
 * outside it (Thu 17:00, 74h out → Thu 09:00, 66h out) — after which the
 * 72-hour reminder may already have gone out with the old time. So the
 * instant the placement gives the customer must clear the freeze as well:
 * `date` + the arrival that placement would carry (destinationArrival — the
 * placement's own `start`, or a combined visit's shared arrival when the row
 * lands back in its booked slot), in ET. Fails closed on an uncomposable
 * instant (no start).
 */
function destinationFrozen(service, date, start, now = new Date(), lock24h = false) {
  return insideFreeze(date, destinationArrival(service, date, start), now, lock24h);
}

/**
 * Where the freeze ends, as a slot-generation floor: the ET date of the
 * instant FLEX_TIER_FREEZE_HOURS from `now`, and the first whole minute of
 * that date strictly past it (insideFreeze treats the boundary itself as
 * frozen). candidate-slots hands it to find-time (startFloorByDate): the gap
 * path emits only each gap's earliest feasible start, so without the floor
 * an open gap on that date yields a frozen morning start that hides a legal
 * afternoon one (Codex #4995 pre-push P1).
 */
function freezeBoundaryFloor(now = new Date(), lock24h = false) {
  const boundary = new Date(now.getTime() + flexFreezeHoursFor(lock24h) * 3600000);
  const { hour, minute } = etParts(boundary);
  return { date: etDateString(boundary), startMin: hour * 60 + minute + 1 };
}

// Outside the flexible tier the candidate pipeline is untouched.
const NO_FLEX_CANDIDATE_RULES = { findTimeArgs: {}, admit: (slots) => slots };

/**
 * The flexible tier's candidate admission for candidate-slots, as one unit
 * (Codex #4995 r6 P2 — kept out of the candidate pipeline itself): the
 * find-time floor on the date the 73h freeze ends (freezeBoundaryFloor →
 * startFloorByDate), and the filter of fetched slots — a destination inside
 * the freeze (destinationFrozen) or outside the window's legal dates
 * (flexWindowAdmits) is dropped and tallied in `drops` (flex_frozen /
 * flex_floor). Outside flex mode (ctx.tierMeta.mode) both are no-ops.
 */
function flexCandidateRules(service, ctx) {
  if (!(ctx.tierMeta && ctx.tierMeta.mode === 'flex')) return NO_FLEX_CANDIDATE_RULES;
  const origDate = toDateStr(service.scheduled_date);
  const lock24h = ctx.nightLock24h === true; // the night pass passes true (index.js)
  const { date, startMin } = freezeBoundaryFloor(ctx.nowDate, lock24h);
  const dropReason = (slot) => {
    if (destinationFrozen(service, slot.date, slot.start_time, ctx.nowDate, lock24h)) return 'flex_frozen';
    return flexWindowAdmits(ctx.tierWindow, origDate, slot.date) ? null : 'flex_floor';
  };
  return {
    findTimeArgs: { startFloorByDate: { [date]: startMin } },
    admit: (slots, drops) => slots.filter((slot) => {
      const reason = dropReason(slot);
      if (reason) drops[reason] += 1;
      return !reason;
    }),
  };
}

module.exports = {
  FLEX_TIER_RADIUS_DAYS,
  PLAN_MOVE_RULES,
  planMoveRule,
  FLEX_TIER_FREEZE_HOURS,
  FLEX_TIER_FREEZE_HOURS_24H,
  flexFreezeHoursFor,
  seriesPosition,
  loadSeriesNeighbors,
  seriesKeyOf,
  isOneTimeVisit,
  flexTierMoveWindow,
  flexWindowAdmits,
  ownScheduleFrozen,
  destinationFrozen,
  flexCandidateRules,
};
