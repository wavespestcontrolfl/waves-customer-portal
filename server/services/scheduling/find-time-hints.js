/**
 * Hint-mode policy for POST /admin/schedule/find-time — the advisory
 * "best times" lines under the admin date/time pickers (useBestTimes).
 *
 * The engine (find-time.js) ranks route gaps per technician. This module
 * turns that list into what a picker may SAY: which hours survive the
 * tech-blind occupancy guard and the picker's own same-day floor, and what
 * the hour already in the picker costs. Everything here is advisory —
 * every failure path keeps the engine's answer or withholds a verdict;
 * nothing blocks a save (the commit's locked occupancy check is the
 * enforcer).
 */

const { rainFitFor, rainBookingWindowFor, rainTierOf, rankingNeedsForecast, boundedHourlyRain } = require('./rain-fit');
const logger = require('../logger');
const { loadOccupancy, conflictsForTarget } = require('../rain-out');
const { checkArrivalPlacement } = require('./arrival-route');
const { DAY_START_HOUR, DAY_END_HOUR, GAP_LEGS, STAFF_FAMILY_TIE } = require('./find-time');
const {
  BLOCK_METRICS, BLOCK_RANK_SCORE, BLOCK_RANK_POS, DAY_STOP_CONTEXT,
  blockMetricsFromStops, rankSlotsWithBlockSteering,
} = require('./block-rank');
const { ADMIN_DAY_END_MINUTES } = require('./window-rules');
const { FAMILY_TIE_BREAK_MAX_MIN } = require('../auto-dispatch/service-category');
const mowingDays = require('../auto-dispatch/mowing-days');
const { weekdayOf } = require('../auto-dispatch/scoring');
const { normalizePreferences } = require('../auto-dispatch/preferences');
const { etParts } = require('../../utils/datetime-et');

const FAMILY_TIE_SCORE = Symbol('familyTieScore');

function familyTieSymbolField(slot) {
  const raw = slot && STAFF_FAMILY_TIE in slot ? slot[STAFF_FAMILY_TIE] : slot?.service_family_score;
  return Number.isFinite(raw) && raw !== 0 ? { [FAMILY_TIE_SCORE]: raw } : {};
}

function toMin(hhmm) {
  const m = String(hhmm || '').match(/^(\d{1,2}):(\d{2})/);
  return m ? parseInt(m[1], 10) * 60 + parseInt(m[2], 10) : null;
}

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
const YMD = /^\d{4}-\d{2}-\d{2}$/;

// A date that exists: 2026-09-31 matches the shape and sorts inside a
// September–October range, but names no day.
function realYmd(value) {
  if (typeof value !== 'string' || !YMD.test(value)) return false;
  const parsed = new Date(`${value}T12:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

/**
 * Request-shape check for the picker-hint params. Returns an error message
 * or null.
 *   pickedStart     — the hour already in the picker (HH:MM), so the answer
 *                     can say what THAT hour costs, not only which rank best.
 *   pickedEnd       — the edit form's window end (HH:MM); set independently
 *                     of the service duration, so the picked hour is scored
 *                     over the WHOLE window, like the live conflict check.
 *   sameDayFloorMin — the picker's own same-day floor (next top of the hour,
 *                     or the running-late target) in minutes from midnight,
 *                     applied inside the candidate walk so a topN:1 range
 *                     answer is the best hour that clears it. The engine's
 *                     now+30 lead still applies underneath.
 */
function validateHintParams({ pickedStart, pickedEnd, sameDayFloorMin, summary, pickedDate }) {
  if (summary !== undefined && typeof summary !== 'boolean') return 'summary must be a boolean';
  if (pickedDate !== undefined && !realYmd(pickedDate)) return 'pickedDate must be a real YYYY-MM-DD date';
  if (pickedStart !== undefined && !HHMM.test(String(pickedStart))) return 'pickedStart must be HH:MM';
  if (pickedEnd !== undefined && !HHMM.test(String(pickedEnd))) return 'pickedEnd must be HH:MM';
  if (sameDayFloorMin !== undefined && !(Number.isInteger(sameDayFloorMin) && sameDayFloorMin >= 0 && sameDayFloorMin <= 24 * 60)) {
    return 'sameDayFloorMin must be an integer number of minutes within the day';
  }
  return null;
}

function toHHMM(min) {
  return `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`;
}

/**
 * A leg to or from a coordless anchor scores as zero drive in the engine
 * (its gaps stay offered) and is reported as a null leg; the detour built
 * on such a leg is equally unknown — null it too so no surface can claim
 * "no added drive" for a route it could not price (Codex #4120 r3).
 */
function markUnknownDetours(slots) {
  return slots.map((s) => (
    s.drive_in_minutes === null || s.drive_out_minutes === null ? { ...s, detour_minutes: null } : s
  ));
}

/**
 * The engine walks per-technician routes, so a scheduled row with NO
 * assigned tech occupies no route and is invisible to it — an hour it
 * recommends can sit on an unassigned visit the commit will still reject.
 * Mirror the dispatch slot-check occupancy guard (tech-blind BY DESIGN —
 * one active field technician, so every overlap is a real clash and every
 * commit gate is tech-blind too; with GATE_MULTI_TECH_CONFIRM on each slot's
 * check is scoped to its own technician, as the save is; see scheduling/occupancy.js — same overlap
 * predicate, excludeServiceIds honored) and veto those hours. The engine
 * emits only the EARLIEST start per route gap, so a vetoed candidate must
 * not discard its whole gap — walk the gap through latest_start_min at the
 * request's step and keep the first clear start (detour is
 * position-independent within a gap). The picker's own same-day floor
 * (next top-of-hour / running-late target) starts the walk, so a
 * single-answer range search returns the best hour that clears it. Then
 * dedupe technician/time pairs by day+start (the list is rank-sorted,
 * first wins) BEFORE slicing, or the chips row collapses below the
 * requested count. Fail-open like checkSlots: a snapshot failure keeps the
 * engine's answer, minus hours the picker itself would refuse.
 *
 * `every` (summary mode) also answers a second question from the SAME pass —
 * not "the best start in this gap" but "every start that fits": each gap is
 * walked to latest_start_min and every clear start kept, so a free
 * 09:00–12:00 gap lists 09:00, 10:00 and 11:00 for a one-hour visit. The
 * ranked answer is unchanged by it: one start per gap, deduped, sliced.
 *
 * `strict` (the route check's slot rule, day-replan/route-check.js, which
 * counts the open-times list): a failure throws instead of failing open, so
 * an unchecked gap is never an answer. Only a walked gap reads the snapshot;
 * an arrival-search slot was checked by its own simulation.
 */
function restartHintSlot(s, m, spanMin) {
  if (m === toMin(s.start_time)) return s;
  const ctx = s[DAY_STOP_CONTEXT];
  const metrics = ctx && (s.stops_that_day || 0) > 0
    ? blockMetricsFromStops(ctx.stops, {
      startMin: m, endMin: m + spanMin, openMin: ctx.openMin, closeMin: ctx.closeMin, newStop: ctx.newStop,
    })
    : s[BLOCK_METRICS];
  return {
    ...s,
    start_time: toHHMM(m),
    end_time: toHHMM(m + spanMin),
    ...(metrics ? { [BLOCK_METRICS]: metrics } : {}),
  };
}

// `notBeforeMin`: no start before this minute on any day (a caller who asked for the afternoon).
async function guardHintStarts(slots, { today, sameDayFloorMin, notBeforeMin, step, spanMin, excluded, topN, every = false, perTech = false, strict = false }) {
  const floorFor = (date) => Math.max(0, ...[date === today && sameDayFloorMin, notBeforeMin].filter(Number.isInteger));
  const restart = (s, m) => restartHintSlot(s, m, spanMin);
  // A gap's starts at the request's step, from the picker's floor through
  // the last start whose end still clears the drive out. The full arrival
  // simulation already checked every actual work span against unassigned/
  // other-tech work and live holds — comparing its promise to nominal work
  // blocks would recreate the bug — so such a slot is its own single start.
  const gapStarts = (s) => {
    const baseMin = toMin(s.start_time);
    if (baseMin == null) return [];
    if (s.route_mode === 'arrival_windows') return baseMin >= floorFor(s.date) ? [baseMin] : [];
    let latest = Number.isFinite(s.latest_start_min) ? s.latest_start_min : baseMin;
    // A gap ending at an after-hours stop runs past the day's close.
    if (Number.isFinite(s.day_close_min)) latest = Math.min(latest, s.day_close_min - spanMin);
    const starts = [];
    for (let m = Math.max(baseMin, Math.ceil(floorFor(s.date) / step) * step); m <= latest; m += step) starts.push(m);
    return starts;
  };
  // Per gap, in rank order: the starts that survive. Fail-open keeps the
  // engine's own start (minus hours the picker itself would refuse) for the
  // ranked answer, and every start in the gap for the summary.
  let keptPerGap;
  try {
    const occupancyByDate = new Map();
    await Promise.all([...new Set(slots.filter((s) => s.route_mode !== 'arrival_windows').map((s) => s.date))].map(async (d) => {
      occupancyByDate.set(d, await loadOccupancy({ dateFrom: d, dateTo: d }));
    }));
    // The slot's own technician scopes the check when GATE_MULTI_TECH_CONFIRM is on (the
    // option is ignored with the gate off): another technician's visit does not veto this
    // technician's hour, an unassigned one still does.
    const clearAt = (s, m) => s.route_mode === 'arrival_windows' || conflictsForTarget(
      occupancyByDate.get(s.date), null, s.date, { start: toHHMM(m), end: toHHMM(m + spanMin) },
      { excludeServiceIds: excluded, technicianId: s.technician?.id ?? null },
    ).length === 0;
    keptPerGap = slots.map((s) => {
      const kept = [];
      for (const m of gapStarts(s)) {
        if (!clearAt(s, m)) continue;
        kept.push(restart(s, m));
        if (!every) break;
      }
      return kept;
    });
  } catch (guardErr) {
    if (strict) throw guardErr;
    logger.warn('[find-time] hint occupancy guard failed (fail-open):', guardErr.message);
    keptPerGap = slots.map((s) => {
      if (every) return gapStarts(s).map((m) => restart(s, m));
      return (toMin(s.start_time) ?? 0) >= floorFor(s.date) ? [s] : [];
    });
  }
  // `byTech` (the open-times list): one start per
  // technician, so the box can list the same hour on two routes.
  const dedupe = (list, byTech = false) => {
    const seenStarts = new Set();
    return list.filter((s) => {
      const key = byTech ? `${s.date}|${s.start_time}|${s.technician?.id ?? ''}` : `${s.date}|${s.start_time}`;
      if (seenStarts.has(key)) return false;
      seenStarts.add(key);
      return true;
    });
  };
  return {
    ranked: dedupe(keptPerGap.flatMap((kept) => kept.slice(0, 1))).slice(0, topN),
    every: every ? dedupe(keptPerGap.flat(), perTech) : null,
  };
}

// Hours the engine never enumerates are absent from its list for bounds
// reasons, not route reasons, so they get no verdict: a same-day hour
// before its now+30 lead, an hour before its day open, or a window ending
// after its day close (the arrival simulation runs later than the gap walk).
// The edit picker allows all of these. An off-hour start (09:15 typed into
// the edit form's free time input) is also never enumerated, and the save
// validator refuses it outright (window-rules: appointment windows start on
// the hour), so a verdict on it could endorse a window that cannot be saved
// (Codex #4120 r4 P1). The window END may land off-hour and is never
// rejected — only the start is checked. A caller's own same-day floor
// (Quick Move running-late: the target must follow the current window) is
// the same kind of bound — the picker marks an earlier hour invalid, so no
// verdict may call it a fit (Codex #4120 r5 P2).
function pickedUnscorable({ from, today, sameDayFloorMin, pickedMin, pickedEndMin, useArrivalWindows }) {
  const nowEt = etParts();
  const { capacityEnabled, SHIFT } = require('./policy');
  const dayEndMin = capacityEnabled() ? SHIFT.endMinutes : (useArrivalWindows ? ADMIN_DAY_END_MINUTES : DAY_END_HOUR * 60);
  // Real (start, end) admission only — no flat headroom margin. A
  // `pickedMin + SHIFT.arrivalMinutes (120) > SHIFT.endMinutes` check lived
  // here (mirroring policy.js's placementFitsShift before Codex r1 P1 on
  // #4663 removed it there) — the recommendation list already dropped the
  // same margin, so a picker offering 17:00 for a 60-minute job (ending
  // exactly at the 18:00 close) returned NO VERDICT the moment the operator
  // actually picked it, an offer/verdict break identical to the one r1
  // fixed for offer/commit. `pickedEndMin > dayEndMin` below already
  // enforces the real close. Codex r4 P2 on #4663.
  return pickedMin % 60 !== 0
    || (from === today && pickedMin < nowEt.hour * 60 + nowEt.minute + 30)
    || (from === today && Number.isInteger(sameDayFloorMin) && pickedMin < sameDayFloorMin)
    || pickedMin < DAY_START_HOUR * 60
    || pickedEndMin > dayEndMin;
}

// Arrival-window mode: the arrival simulation answers "unverified" for
// grouped visits, coordless stops, and in-progress routes, and the
// recommendation list simply omits those — so an empty list proves
// nothing. Ask the shared checker (the edit save-probe's) about THIS hour
// and reserve fits:false for a verified miss. It scores the whole route,
// so there is no single insertion leg to name. With no technician
// selected (visit set to Unassigned) the checker would fall back to the
// SAVED technician while the recommendations rank every technician — a
// verdict on a different pool than the chips: no technician, no verdict.
// `changes` is the caller's pending edit (duration, re-picked address);
// the picked window joins it so the checker's context is the row the save
// would write — the save probe passes `changes: updates` the same way, and
// derives the work span from THAT window, not the stored one (r7 P2).
async function pickedByArrivalChecker({
  pickedWindow, spanMin, from, serviceId, technicianId, excludeServiceIds, changes, withReason, moveAlone,
  paidRoads = true, roadSpender = null, pickerBudget = null, waterCrossingCalibration = false,
}) {
  // Summary mode names WHY there is no verdict, so the strip can say
  // "can't check this day" instead of going silent; the three-line hint
  // keeps its no-verdict contract (undefined).
  const noVerdict = (reason) => (withReason ? { start: pickedWindow.start, fits: null, reason } : undefined);
  if (!technicianId) return noVerdict('no_technician');
  try {
    const fit = await checkArrivalPlacement({
      serviceId, date: from, technicianId, excludeServiceIds,
      // The staff screens this verdict feeds move a shared stop as a whole,
      // unless the operator chose to separate this service first (ignored
      // when the visit is alone).
      unit: !moveAlone, alone: !!moveAlone,
      changes: { ...changes, window_start: pickedWindow.start, window_end: pickedWindow.end },
      windowStart: pickedWindow.start, windowEnd: pickedWindow.end, durationMinutes: spanMin,
      // Staff only: a technician's own picker spends no Google (Codex #6881),
      // counted against the staff user who asked (picker-road-spend.js).
      roads: paidRoads === true, roadSpender, pickerBudget,
      waterCrossingCalibration,
      // The list offers hours on an already-late day, so the pick is judged the same way.
      lateDays: true,
    });
    // A whole visit (unit): the technician must be able to do every service
    // on it, as the offered hours require. One switched off = no verdict at
    // all — not a certified fit, and not "doesn't fit the route" either (no
    // hour would).
    if (fit.target?.memberServices && (await require('../technician-capabilities')
      .inactiveCapabilitiesForServices(require('../../models/db'), [technicianId], fit.target.memberServices)).length) {
      return noVerdict('route_unverified');
    }
    if (fit.feasible) {
      return {
        start: pickedWindow.start, fits: true, detour_minutes: fit.detourMinutes ?? null,
        drive_in_minutes: null, from_home_base: null, from_name: null, technician: null,
        ...(fit.dayAlreadyLate ? { day_already_late: true } : {}),
      };
    }
    if (fit.reason === 'route_unverified') return noVerdict('route_unverified');
    return { start: pickedWindow.start, fits: false, ...(withReason ? { reason: fit.reason || 'arrival_window' } : {}) };
  } catch (checkErr) {
    logger.warn('[find-time] picked-hour arrival check failed (no verdict):', checkErr.message);
    return noVerdict('route_unverified');
  }
}

// Gap mode: each engine slot is a route gap (earliest aligned start ..
// latest_start_min, detour constant across it), so the picked window's gap
// is the first ranked slot whose bounds contain it — latest_start_min is
// the last start whose END (start + the searched duration) still clears
// the drive out, so the picked window's end is compared against that same
// ceiling. No gap = the hour doesn't fit that day's route; a gap the
// tech-blind occupancy snapshot vetoes = same answer (fail-open on a
// snapshot error, like the chips guard).
async function pickedByGap({ rawSlots, pickedWindow, pickedMin, pickedEndMin, spanMin, from, excluded, withReason, technicianId = null, occupancy = null }) {
  const miss = (reason) => ({ start: pickedWindow.start, fits: false, ...(withReason ? { reason } : {}) });
  const gap = rawSlots.find((s) => {
    if (s.date !== from) return false;
    const lo = toMin(s.start_time);
    const hi = Number.isFinite(s.latest_start_min) ? s.latest_start_min : lo;
    return lo != null && lo <= pickedMin && pickedEndMin <= hi + spanMin;
  });
  if (!gap) return miss('no_gap');
  let clear = true;
  try {
    clear = conflictsForTarget(
      occupancy || await loadOccupancy({ dateFrom: from, dateTo: from }), null, from, pickedWindow,
      { excludeServiceIds: excluded, technicianId },
    ).length === 0;
  } catch (guardErr) {
    logger.warn('[find-time] picked-hour occupancy guard failed (fail-open):', guardErr.message);
  }
  if (!clear) return miss('occupied');
  return {
    start: pickedWindow.start,
    fits: true,
    detour_minutes: gap.detour_minutes ?? null,
    drive_in_minutes: gap.drive_in_minutes ?? null,
    // A capacity slot has no insertion; it carries its own origin labels.
    from_home_base: gap.insertion ? !gap.insertion.after_stop_id : (gap.from_home_base ?? null),
    from_name: gap.insertion?.after_name || gap.from_name || null,
    technician: gap.technician || null,
    // Not serialized: lets the route re-price this verdict on real roads.
    [GAP_LEGS]: gap[GAP_LEGS],
  };
}

/**
 * What the hour already in the picker costs on `from`. The edit form's
 * window end is set independently of the service duration, so the scored
 * window is max(end, start + duration) — the same window the live conflict
 * check and the save probe use. An explicit end at or before the start is
 * an inverted window the save rejects outright — no verdict may normalize
 * it into a fit (Codex #4120 r6 P2). Returns undefined when there is
 * nothing honest to say (see pickedUnscorable / the arrival rules above).
 */
async function scorePickedHour({
  rawSlots, from, today, sameDayFloorMin, useArrivalWindows, pickedStart, pickedEnd, spanMin,
  serviceId, technicianId, excludeServiceIds, excluded, changes, withReason = false, moveAlone = false, paidRoads = true,
  roadSpender = null, pickerBudget = null, waterCrossingCalibration = false,
}) {
  const pickedMin = toMin(pickedStart);
  // `withReason` (summary mode): an hour no verdict can cover still gets a
  // reason — fits stays null, never false, so no surface reads it as a miss.
  const uncheckable = withReason ? { start: pickedStart, fits: null, reason: 'not_checkable' } : undefined;
  if (pickedEnd !== undefined && toMin(pickedEnd) <= pickedMin) return uncheckable;
  const pickedEndMin = Math.max(pickedMin + spanMin, pickedEnd !== undefined ? toMin(pickedEnd) : 0);
  if (pickedUnscorable({ from, today, sameDayFloorMin, pickedMin, pickedEndMin, useArrivalWindows })) return uncheckable;
  const pickedWindow = { start: pickedStart, end: toHHMM(pickedEndMin) };
  return useArrivalWindows
    ? pickedByArrivalChecker({
      pickedWindow, spanMin, from, serviceId, technicianId, excludeServiceIds, changes, withReason, moveAlone, paidRoads, roadSpender, pickerBudget, waterCrossingCalibration,
    })
    : pickedByGap({ rawSlots, pickedWindow, pickedMin, pickedEndMin, spanMin, from, excluded, withReason, technicianId });
}

/**
 * The picked hour on every technician's route (owner 2026-10-05, the
 * New appointment "who adds the least drive at this hour" list): the
 * gap-mode verdict once per technician with a gap on `from`, each against
 * that tech's own slots. The occupancy check passes the technician, so it
 * is tech-scoped only where the save is (GATE_MULTI_TECH_CONFIRM, hour or
 * capacity mode); with that gate off an hour any visit holds fits nobody, as
 * the save refuses it. Returns the fits only, least added drive first; unknown detours last.
 */
async function scorePickedHourByTech({
  rawSlots, from, today, sameDayFloorMin, pickedStart, pickedEnd, spanMin, excluded,
}) {
  const pickedMin = toMin(pickedStart);
  if (pickedEnd !== undefined && toMin(pickedEnd) <= pickedMin) return [];
  const pickedEndMin = Math.max(pickedMin + spanMin, pickedEnd !== undefined ? toMin(pickedEnd) : 0);
  if (pickedUnscorable({ from, today, sameDayFloorMin, pickedMin, pickedEndMin, useArrivalWindows: false })) return [];
  const pickedWindow = { start: pickedStart, end: toHHMM(pickedEndMin) };
  const byTech = new Map();
  for (const slot of rawSlots) {
    const id = slot.technician?.id;
    if (slot.date !== from || id == null) continue;
    if (!byTech.has(String(id))) byTech.set(String(id), []);
    byTech.get(String(id)).push(slot);
  }
  if (!byTech.size) return [];
  let occupancy = null;
  try {
    occupancy = await loadOccupancy({ dateFrom: from, dateTo: from });
  } catch (err) {
    logger.warn('[find-time] per-tech occupancy load failed (fail-open):', err.message);
  }
  const verdicts = await Promise.all([...byTech].map(([id, slots]) => pickedByGap({
    rawSlots: slots, pickedWindow, pickedMin, pickedEndMin, spanMin, from, excluded,
    withReason: false, technicianId: id, occupancy,
  })));
  const rank = (v) => (Number.isFinite(v.detour_minutes) ? v.detour_minutes : Infinity);
  return verdicts.filter((v) => v.fits).sort((a, b) => rank(a) - rank(b));
}

// Summary mode: the availability strip shows
// a run of days around the picked one, so the search is bounded here rather
// than by the 90-day ceiling the ranged Find-a-Time button gets.
const SUMMARY_MAX_DAYS = 14;
// The open-times box (owner 2026-10-25 "start"): 15
// dates out of the next four weeks.
const OPEN_TIMES_MAX_DAYS = 28;

function nextYmd(ymd) {
  const d = new Date(`${ymd}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

/**
 * What one find-time request searches, for every caller: the range, the date
 * the picked hour's verdict is scored on, and the start step. The plain hint
 * and the ranged button get back exactly what they asked for. A summary
 * request (hint + summary:true) is narrowed three ways:
 *   - it starts today at the earliest — the gap engine still walks past
 *     dates, and a past hour must not be ranked, listed or called a fit;
 *   - it covers at most SUMMARY_MAX_DAYS (OPEN_TIMES_MAX_DAYS for the
 *     open-times box), so a debounced picker hint cannot become a 90-day
 *     full enumeration;
 *   - it is hourly whatever step was sent: the summary lists EVERY start in
 *     a gap, and the save refuses a window that does not start on the hour.
 * Throws a 400 for a range or picked date a summary cannot answer.
 */
function summaryRequestError(message) {
  const err = new Error(message);
  err.status = 400;
  err.statusCode = 400;
  err.isOperational = true;
  return err;
}

function hintSearchPlan({ hint, summary, openTimes = false, from, to, maxTo, today, pickedStart, pickedDate, slotStepMinutes }) {
  const step = slotStepMinutes !== undefined ? Number(slotStepMinutes) : undefined;
  if (!(hint && summary === true)) {
    return { summary: false, from, to: maxTo && to > maxTo ? maxTo : to, verdictDate: from, step };
  }
  // The legacy ceiling (maxTo) is measured from the asked `from`; a summary
  // caps its own length from the today-clamped start instead, so a long-
  // overdue dateFrom still searches the days ahead.
  const start = from < today ? today : from;
  if (to < start) throw summaryRequestError('a summary search cannot end before today');
  const end = summaryRangeEnd(start, to, openTimes ? OPEN_TIMES_MAX_DAYS : SUMMARY_MAX_DAYS);
  // The open-times box lists open hours only: no picked hour to score.
  if (openTimes) return { summary: true, openTimes: true, from: start, to: end, verdictDate: start, step: 60 };
  // A summary search starts days before the pick, so the pick names its date
  // (documented default: dateFrom, not the clamped start — a past pick is
  // out of range, never scored against today's route). With no picked hour
  // there is no verdict to place.
  if (!pickedStart) return { summary: true, from: start, to: end, verdictDate: start, step: 60 };
  const verdictDate = pickedDate !== undefined ? pickedDate : from;
  if (verdictDate < start || verdictDate > end) throw summaryRequestError('pickedDate must be inside the searched range');
  return { summary: true, from: start, to: end, verdictDate, step: 60 };
}

/**
 * True while New Appointment shows its open-times box: always shown while
 * the hints answer (GATE_BEST_TIME_HINTS; off, every hint search returns `gated`).
 * Read at call time so the route check's slot rule counts that list only while hints are live.
 */
function openTimesBoxLive() {
  const { gateEnvValue } = require('../../config/feature-gates');
  return gateEnvValue('GATE_BEST_TIME_HINTS');
}

/** Last date a summary search may cover: `from` + maxDays - 1. */
function summaryRangeEnd(from, to, maxDays = SUMMARY_MAX_DAYS) {
  let last = from;
  for (let i = 1; i < maxDays && last < to; i++) last = nextYmd(last);
  return last;
}

// Why a day has no hour to offer. The capacity engine counts each refused
// candidate by reason per date; a day where the ONLY reason is an
// unverifiable route (in progress, coordless stop) was never checked, which
// is a different statement from "nothing fits". Engines that report no
// reasons (gap mode, the pre-capacity arrival finder) leave it at 'full'.
function emptyDayStatus(reasons) {
  const keys = Object.keys(reasons || {}).filter((key) => reasons[key] > 0);
  if (!keys.length) return 'full';
  const checkedKeys = keys.filter((key) => key !== 'tech_absent' && key !== 'tech_capability');
  if (checkedKeys.length && checkedKeys.every((key) => key === 'route_unverified')) return 'unverified';
  if (checkedKeys.includes('day_overcommitted')) return 'overcommitted';
  return 'full';
}

/**
 * The guarded slot list as one row per date in [from, to] — every date is
 * present, including the ones with nothing to offer, so the strip can say
 * "full" rather than leave a hole. `slots` is guardHintStarts' `every` list:
 * with no topN cap: already vetted against occupancy and the same-day floor
 * and deduped by day + start (best-ranked technician wins). Hours are in
 * clock order; ranking by added drive is the consumer's call.
 */
function summarizeHintDays(slots, { from, to, rejectionsByDate, closedDates, offDates, lastResortDates }) {
  const byDate = new Map();
  for (let date = from; date <= to; date = nextYmd(date)) byDate.set(date, []);
  for (const slot of slots) {
    const hours = byDate.get(slot.date);
    if (!hours) continue;
    hours.push({
      start_time: slot.start_time,
      end_time: slot.end_time,
      detour_minutes: slot.detour_minutes ?? null,
      // The drive INTO this stop and where it comes from, so a chip can show
      // it beside what the stop adds to the day (owner 2026-10-06). null =
      // no single insertion leg (arrival-window mode) or an unpinned stop.
      drive_in_minutes: slot.drive_in_minutes ?? null,
      from_home_base: slot.insertion ? !slot.insertion.after_stop_id : (slot.from_home_base ?? null),
      from_name: slot.insertion?.after_name || slot.from_name || null,
      estimated_arrival: slot.estimated_arrival || null,
      stops_that_day: slot.stops_that_day ?? null,
      technician: slot.technician ? { id: slot.technician.id, name: slot.technician.name } : null,
      // 'google' when the route check itself drove this hour on Google;
      // otherwise set by the road re-pricing.
      ...(slot.drive_source ? { drive_source: slot.drive_source } : {}),
      // The day's existing stops already arrive late; this hour adds no new late stop.
      ...(slot.day_already_late === true ? { day_already_late: true } : {}),
      ...(slot[BLOCK_METRICS] ? { [BLOCK_METRICS]: slot[BLOCK_METRICS] } : {}),
      ...familyTieSymbolField(slot),
      [GAP_LEGS]: slot[GAP_LEGS],
    });
  }
  return [...byDate].map(([date, hours]) => ({
    date,
    // 'off' = the searched technician is marked absent (the engine skips the
    // day before any candidate, so it would otherwise read as 'full').
    status: hours.length ? 'open' : (offDates?.has(date) ? 'off' : emptyDayStatus(rejectionsByDate?.[date])),
    // A day the business does not normally work. Staff may still book it,
    // so its hours stay listed; the strip labels it and never offers it as
    // the "closest" alternative. A last-resort day (a Sunday with
    // GATE_AUTO_DISPATCH_DAY_RULES on) is a working day the strip offers
    // only when no other day has room.
    ...(closedDates?.has(date) ? { closed: true } : (lastResortDates?.has(date) ? { last_resort: true } : {})),
    // The day's existing stops already break an arrival promise: a small tag, never a verdict.
    ...(hours.some((hour) => hour.day_already_late) ? { already_late: true } : {}),
    hours: hours.sort((a, b) => a.start_time.localeCompare(b.start_time)),
  }));
}

// The best-times rows (owner 2026-10-06): four hours on the picked date and
// four date + hour pairs in the next 7 days from today, the picked date,
// closed days, last-resort days and days off left out of the second row. Best = least added
// to the day's driving, then the shortest drive in, then the sooner day,
// then the earlier hour. An unpriced hour sorts last.
const BEST_ROW_SIZE = 4;
const WEEK_DAYS = 7;

const finiteOr = (v) => (Number.isFinite(v) ? v : Infinity);
function compareNum(a, b) {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

function familyTieOf(chip) {
  const raw = Number(chip?.[FAMILY_TIE_SCORE] ?? chip?.service_family_score);
  if (!Number.isFinite(raw)) return 0;
  return Math.max(-FAMILY_TIE_BREAK_MAX_MIN, Math.min(FAMILY_TIE_BREAK_MAX_MIN, raw));
}

function effectiveDetourOf(chip) {
  const detour = finiteOr(chip?.detour_minutes);
  return Number.isFinite(detour) ? detour - familyTieOf(chip) : Infinity;
}

function byBest(a, b) {
  return compareNum(effectiveDetourOf(a), effectiveDetourOf(b))
    || compareNum(finiteOr(a.detour_minutes), finiteOr(b.detour_minutes))
    || compareNum(finiteOr(a.drive_in_minutes), finiteOr(b.drive_in_minutes))
    || a.date.localeCompare(b.date)
    || a.start_time.localeCompare(b.start_time);
}

// S1 block-aware ranking for staff best-times chips: rain tier still comes
// first, then within S1_DRIVE_ALLOWANCE_MIN (5 min) of a tech-day's least
// added drive on days with stops, prefer more sellable 80-min job blocks and
// less dead wait between stops. Chips without BLOCK_METRICS keep byBest.
function sortBestChips(chips, { tierOf = null } = {}) {
  if (chips.length <= 1) return [...chips];
  const tierVal = (c) => (tierOf ? tierOf(c) : 0);
  const detourOf = (c) => finiteOr(c.detour_minutes);
  const ranked = rankSlotsWithBlockSteering(chips, {
    scoreOf: effectiveDetourOf,
    detourOf,
    groupKey: (c) => `${tierVal(c)}|${c.date}|${c.technician?.id ?? ''}`,
    tieBreak: byBest,
  });
  if (!tierOf) return ranked;
  return ranked.sort((a, b) => compareNum(tierVal(a), tierVal(b))
    || compareNum(a[BLOCK_RANK_SCORE], b[BLOCK_RANK_SCORE])
    || compareNum(a[BLOCK_RANK_POS], b[BLOCK_RANK_POS])
    || byBest(a, b));
}

// `tierOf` ranks by rain fit BEFORE drive: an
// outdoor booking's wet hours sort after its dry ones, a rain-OK booking's
// wet hours before. Absent = the drive-only order, unchanged.
function pickBestRows(days, { pickedDate, today, tierOf = null }) {
  let weekEnd = today;
  for (let i = 1; i < WEEK_DAYS; i++) weekEnd = nextYmd(weekEnd);
  const withDate = (day) => day.hours.map((h) => ({ ...h, date: day.date }));
  const order = tierOf ? (a, b) => tierOf(a) - tierOf(b) || byBest(a, b) : byBest;
  const dayRow = sortBestChips(days.filter((day) => day.date === pickedDate).flatMap(withDate), { tierOf }).slice(0, BEST_ROW_SIZE);
  const weekRow = sortBestChips(
    days
      .filter((day) => day.date >= today && day.date <= weekEnd && day.date !== pickedDate
        && !day.closed && !day.last_resort && day.status !== 'off')
      .flatMap(withDate),
    { tierOf },
  ).slice(0, BEST_ROW_SIZE);
  // A picked date more than two weeks out searches only the days around it,
  // so the week row has nothing to say rather than "nothing fits".
  const weekCovered = days.some((day) => day.date === today);
  return { day: dayRow, week: weekRow, week_from: today, week_to: weekEnd, week_covered: weekCovered, order };
}

// Highest NWS hourly rain chance across a chip's window, or null.
function rainForWindow(hourly, date, startTime, endTime) {
  if (!Array.isArray(hourly)) return null;
  const startH = toMin(startTime);
  const endMin = toMin(endTime);
  if (startH == null) return null;
  let best = null;
  for (let m = Math.floor(startH / 60) * 60; m < Math.max(startH + 1, endMin ?? startH + 60); m += 60) {
    const key = `${date}T${String(Math.floor(m / 60)).padStart(2, '0')}`;
    const hour = hourly.find((h) => String(h.startTime).slice(0, 13) === key);
    if (hour && Number.isFinite(hour.rainChance)) best = best == null ? hour.rainChance : Math.max(best, hour.rainChance);
  }
  return best;
}

function publicChip(chip) {
  return {
    date: chip.date,
    start_time: chip.start_time,
    end_time: chip.end_time,
    detour_minutes: chip.detour_minutes ?? null,
    drive_in_minutes: chip.drive_in_minutes ?? null,
    from_home_base: chip.from_home_base ?? null,
    from_name: chip.from_name || null,
    drive_source: chip.drive_source || 'estimate',
    rain_chance: chip.rain_chance ?? null,
    stops_that_day: chip.stops_that_day ?? null,
    technician: chip.technician || null,
    ...(chip.day_already_late === true ? { day_already_late: true } : {}),
  };
}

/**
 * The summary's `best` rows: chosen on the model's numbers, then re-priced
 * on real roads (GATE_BEST_TIMES_ROAD_TIMES) and decorated with the NWS
 * chance of rain for each chip's hour. Both lookups fail open: a chip keeps
 * the model's numbers, or shows no rain.
 */
async function buildBestRows(days, {
  pickedDate, today, lat, lng, picked = null, spanMin = 60, pickedEnd, serviceTypes, rainSpan = null,
  paidRoads, roadSpender, deps = {},
}) {
  const rainLookup = deps.hourlyRain || boundedHourlyRain;
  // One forecast read serves the labels and the ranking. No hour on screen: no lookup (Codex #6045 r1).
  const fit = rainFitFor(serviceTypes);
  const { afterHours } = rainBookingWindowFor(serviceTypes);
  const ranking = rankingNeedsForecast(fit, days, today, pickedDate);
  const forecast = days.some((day) => day.hours.length) || picked?.fits === true
    ? rainLookup(lat, lng, ranking).catch(() => null) : Promise.resolve(null);
  const tierOf = rainTierOf(fit, ranking ? await forecast : null, today, rainSpan, afterHours);
  const rows = pickBestRows(days, { pickedDate, today, tierOf });
  // The picked hour's verdict gets the same treatment, so its sentence and
  // its own chip never disagree. Its window is the one scorePickedHour
  // scored: max(the form's end, start + duration) (Codex #6045 r1).
  const pickedStartMin = picked ? toMin(picked.start) : null;
  const pickedEndMin = pickedStartMin == null ? null
    : Math.max(pickedStartMin + spanMin, toMin(pickedEnd) ?? 0);
  // Every fitting verdict gets rain; only one with GAP_LEGS can be re-priced
  // (a capacity verdict stays an estimate) (Codex #6045 r11).
  const pickedChip = picked?.fits === true && pickedStartMin != null ? {
    ...picked,
    date: pickedDate,
    start_time: picked.start,
    end_time: toHHMM(pickedEndMin),
    ...(picked[GAP_LEGS] ? { [GAP_LEGS]: { ...picked[GAP_LEGS], durationMinutes: pickedEndMin - pickedStartMin } } : {}),
  } : null;
  const priceChips = deps.priceChipsOnRoads || require('./hint-road-times').priceChipsOnRoads;
  const chips = [...rows.day, ...rows.week, ...(pickedChip ? [pickedChip] : [])];
  // Staff only, counted against the staff user who asked (Codex #6881 security).
  const [priced, hourly] = await Promise.all([priceChips(chips, { paid: paidRoads, spender: roadSpender }), forecast]);
  const decorate = (chip) => publicChip({ ...chip, rain_chance: rainForWindow(hourly, chip.date, chip.start_time, chip.end_time) });
  const nDay = rows.day.length;
  const nWeek = rows.week.length;
  const pricedPicked = pickedChip ? decorate(priced[nDay + nWeek]) : null;
  return {
    // The forecast, so every listed hour gets its rain, not only the chips.
    hourly,
    rows: {
      day: sortBestChips(priced.slice(0, nDay), { tierOf }).map(decorate),
      week: sortBestChips(priced.slice(nDay, nDay + nWeek), { tierOf }).map(decorate),
      week_from: rows.week_from,
      week_to: rows.week_to,
      week_covered: rows.week_covered,
    },
    // Only the drive numbers and rain change; the verdict itself stands.
    picked: pricedPicked ? {
      ...picked,
      drive_in_minutes: pricedPicked.drive_in_minutes,
      detour_minutes: pricedPicked.detour_minutes,
      drive_source: pricedPicked.drive_source,
      rain_chance: pricedPicked.rain_chance,
    } : picked,
  };
}

/**
 * What the calendar says about each summary day, beyond the route: closed
 * days (owner blackout dates, weekly days off, and Sundays — the day every
 * customer surface skips) and, for a search scoped to one technician, that
 * technician's absences. With GATE_AUTO_DISPATCH_DAY_RULES on (owner
 * 2026-10-24: "dont skip sundays", "think sundays should be a last resort")
 * a Sunday is a last-resort working day instead of a closed one, unless a
 * closure also covers it. Advisory labels only: any lookup failure leaves
 * the set empty and the summary answers as before.
 */
function parseWorkDaysArray(raw) {
  if (Array.isArray(raw)) return raw.map(Number).filter((n) => Number.isInteger(n) && n >= 0 && n <= 6);
  if (typeof raw === 'string' && /^\{[\d,\s]*\}$/.test(raw.trim())) {
    return raw.trim().slice(1, -1).split(',').map((s) => Number(s.trim())).filter((n) => Number.isInteger(n) && n >= 0 && n <= 6);
  }
  return null;
}

// Under GATE_TECH_WORK_DAYS, if the searched technician (or any active field-
// dispatchable tech on an all-tech search) explicitly works Sundays (0 in
// work_days — e.g. Adam's Wed–Sun schedule), Sunday is a normal working day in
// staff pickers rather than hidden as a last-resort day.
async function sundayIsScheduledWorkDay(technicianId) {
  const gates = require('../../config/feature-gates');
  if (!gates.techWorkDaysLive()) return false;
  try {
    const db = require('../../models/db');
    let query = db('technicians').where({ active: true }).whereNotNull('work_days');
    if (technicianId) query = query.where({ id: technicianId });
    else query = query.where({ field_dispatchable: true });
    const rows = await query.select('work_days');
    if (!Array.isArray(rows) || !rows.length) return false;
    return rows.some((row) => {
      const days = parseWorkDaysArray(row?.work_days);
      return Array.isArray(days) && days.includes(0);
    });
  } catch (err) {
    logger.warn(`[find-time] summary work_days lookup failed (keeping default Sunday rule): ${err.message}`);
    return false;
  }
}

async function loadSummaryDayFacts(plan, technicianId) {
  const closedDates = new Set();
  const offDates = new Set();
  const lastResortDates = new Set();
  if (!plan.summary) return { closedDates, offDates, lastResortDates };
  const sundayWorked = await sundayIsScheduledWorkDay(technicianId);
  if (!sundayWorked) {
    const sundays = require('../../config/feature-gates').autoDispatchDayRulesLive() ? lastResortDates : closedDates;
    for (let date = plan.from; date <= plan.to; date = nextYmd(date)) {
      if (new Date(`${date}T12:00:00Z`).getUTCDay() === 0) sundays.add(date);
    }
  }
  try {
    const { getBlackoutDates } = require('./blackout-dates');
    for (const date of await getBlackoutDates(plan.from, plan.to)) closedDates.add(date);
  } catch (err) {
    logger.warn(`[find-time] summary blackout lookup failed (no closed labels): ${err.message}`);
  }
  if (technicianId) {
    try {
      const { absentTechDays } = require('../technician-eligibility');
      const absent = await absentTechDays(require('../../models/db'), {
        dateFrom: plan.from, dateTo: plan.to, technicianIds: [technicianId],
      });
      for (const key of absent) offDates.add(String(key).slice(String(key).lastIndexOf(':') + 1));
    } catch (err) {
      logger.warn(`[find-time] summary absence lookup failed (no off labels): ${err.message}`);
    }
  }
  return { closedDates, offDates, lastResortDates };
}

// Budget for the strip's eleven days (the plain hint's range search covers
// four). Logged so the first week of use says whether the range must shrink.
const SUMMARY_SLOW_MS = 1500;

/** The response's `summary` for a summary plan; undefined for any other. */
// The day list shows the same hours as the chips: give each hour that is
// also a chip the chip's road-priced numbers and rain, so one hour never
// shows two drive times (Codex #6045 r7).
// Every other hour gets its rain from the same forecast (Codex #6045 r10).
function withChipValues(days, rows, hourly) {
  const chipKey = (date, h) => `${date}|${h.start_time}|${h.technician?.id ?? ''}`;
  const chips = new Map([...rows.day, ...rows.week].map((c) => [chipKey(c.date, c), c]));
  return days.map((day) => ({
    ...day,
    hours: day.hours.map((h) => {
      const c = chips.get(chipKey(day.date, h));
      return c ? {
        ...h, drive_in_minutes: c.drive_in_minutes, detour_minutes: c.detour_minutes, drive_source: c.drive_source, rain_chance: c.rain_chance,
      } : { ...h, rain_chance: rainForWindow(hourly, day.date, h.start_time, h.end_time) };
    }),
  }));
}

// The open-times box's day rows: every hour that fits, each with its
// technician. For a booking the rain ranking reads,
// each hour also carries its rain tier (rain-fit.js rainTier: 0 sorts
// first), so the box's Best order puts an outdoor job's wet hours after its
// dry ones, as the best-times rows do. The forecast lookup fails open: no
// tiers, drive order only.
function openTimeHour(h, date, tierOf) {
  const tie = familyTieOf(h);
  return {
    ...h,
    rain_tier: tierOf ? tierOf({ ...h, date }) : null,
    ...(tie ? { service_family_score: tie } : {}),
  };
}

function serviceNameOf(entry) {
  return typeof entry === 'string' ? entry : entry?.name;
}

/**
 * Loads the customer's mowing-day rule once for an open-times lawn-care search,
 * reusing auto-dispatch/mowing-days.js ruleFor + normalizePreferences. Any read
 * error fails open (returns null) so the open-times list still renders.
 */
async function readMowingPrefsRow(conn, customerId, propertyId) {
  const reader = conn || require('../../models/db');
  if (propertyId) {
    const effective = await require('../property-preferences-store').readEffectivePreferences(reader, customerId, propertyId);
    return effective && !effective.error ? effective.prefs : null;
  }
  return reader('property_preferences').where({ customer_id: customerId }).first('preferred_day', 'mowing_days');
}

async function loadOpenTimesMowRule(conn, { customerId, propertyId, target, serviceTypes = [], mowRule } = {}) {
  if (mowRule !== undefined) return mowRule;
  const resolvedCustomerId = customerId || target?.customerId;
  if (!resolvedCustomerId || !serviceTypes.some((s) => mowingDays.isLawnCareService(serviceNameOf(s)))) return null;
  try {
    const row = await readMowingPrefsRow(conn, resolvedCustomerId, propertyId || target?.propertyId);
    const rule = row ? mowingDays.ruleFor(row, normalizePreferences(row, '').preferred_day_indexes) : null;
    return rule && rule.blocked_weekdays.length ? rule : null;
  } catch (err) {
    logger.warn(`[find-time] open times mowing-days lookup failed (marking nothing): ${err.message}`);
    return null;
  }
}

function mowKindForDate(dateStr, mowRule) {
  if (!mowingDays.blocksDay(dateStr, mowRule)) return null;
  const wd = weekdayOf(dateStr);
  return mowRule.days.some((d) => mowingDays.DAY_INDEX[d] === wd) ? 'day' : 'before';
}

async function buildOpenTimes(days, { today, lat, lng, serviceTypes = [], rainSpan = null, mowRule = null, deps = {} }) {
  const fit = rainFitFor(serviceTypes);
  const { afterHours } = rainBookingWindowFor(serviceTypes);
  const hourly = rankingNeedsForecast(fit, days, today, null)
    ? await (deps.hourlyRain || boundedHourlyRain)(lat, lng, true).catch(() => null) : null;
  const tierOf = rainTierOf(fit, hourly, today, rainSpan, afterHours);
  return days.map((day) => {
    const mow = mowKindForDate(day.date, mowRule);
    return {
      ...day,
      ...(mow ? { mow } : {}),
      hours: day.hours.map((h) => openTimeHour(h, day.date, tierOf)),
    };
  });
}

// A four-week list does more work than the strip's eleven days.
const OPEN_TIMES_SLOW_MS = 3000;

// Returns { summary, picked }: the summary (undefined for any other plan)
// and the picked verdict with its drive numbers re-priced like the chips.
async function buildHintSummary(plan, everyStart, {
  rejectionsByDate, startedAt, closedDates, offDates, lastResortDates, today, target, picked, spanMin, pickedDate, pickedEnd, bestRows = false,
  serviceTypes = [], rainSpan = null, paidRoads = false, roadSpender = null, mowRule, conn,
}) {
  if (!plan.summary) return { summary: undefined, picked };
  const days = summarizeHintDays(everyStart || [], { from: plan.from, to: plan.to, rejectionsByDate, closedDates, offDates, lastResortDates });
  if (plan.openTimes) {
    const resolvedMowRule = await loadOpenTimesMowRule(conn, { target, serviceTypes, mowRule });
    const listed = await buildOpenTimes(days, { today, lat: target?.lat, lng: target?.lng, serviceTypes, rainSpan, mowRule: resolvedMowRule });
    const elapsedMs = Date.now() - startedAt;
    if (elapsedMs > OPEN_TIMES_SLOW_MS) logger.warn(`[find-time] open times search slow: ${elapsedMs}ms for ${plan.from}..${plan.to}`);
    return { summary: { days: listed, open_times: { from: plan.from, to: plan.to }, elapsed_ms: elapsedMs }, picked: undefined };
  }
  // Only a strip that shows the best-times rows asks for them; any other skips the
  // rain and road-time work (Codex #6045 r2).
  const best = bestRows ? await buildBestRows(days, {
    pickedDate: pickedDate || plan.verdictDate, today, lat: target?.lat, lng: target?.lng, picked, spanMin, pickedEnd, serviceTypes, rainSpan,
    paidRoads, roadSpender,
  }) : null;
  const elapsedMs = Date.now() - startedAt;
  if (elapsedMs > SUMMARY_SLOW_MS) {
    logger.warn(`[find-time] summary search slow: ${elapsedMs}ms for ${plan.from}..${plan.to}`);
  }
  if (!best) return { summary: { days, elapsed_ms: elapsedMs }, picked };
  return { summary: { days: withChipValues(days, best.rows, best.hourly), best: best.rows, elapsed_ms: elapsedMs }, picked: best.picked };
}

module.exports = {
  validateHintParams, markUnknownDetours, guardHintStarts, scorePickedHour, scorePickedHourByTech,
  hintSearchPlan, buildHintSummary, summarizeHintDays, summaryRangeEnd, SUMMARY_MAX_DAYS, OPEN_TIMES_MAX_DAYS, loadSummaryDayFacts, openTimesBoxLive,
  pickBestRows, buildBestRows, buildOpenTimes, loadOpenTimesMowRule, mowKindForDate, rainForWindow, FAMILY_TIE_SCORE,
};
