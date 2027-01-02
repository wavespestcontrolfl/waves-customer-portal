/**
 * Nightly day re-plan, SHADOW only (owner ruling 2026-11-03, PR 1 of 3). Gate: GATE_DAY_REPLAN.
 *
 * The owner wants each day's route re-planned as leniently as possible to save drive time. Any
 * visit may get a new hour (first visits, one-time visits, hand-placed and customer-confirmed
 * visits too). The only lock is 24 hours: a visit whose 24-hour reminder is due or sent never
 * changes. NO text goes out about the change: the 24-hour reminder carries the new time, and the
 * night writer already re-syncs reminders silently.
 *
 * This job plans each technician-day from tomorrow out to DAY_REPLAN_DAYS_AHEAD (default 14) with
 * the pure planner (./planner.js) and writes what it WOULD do to day_replan_plans: ids, minutes and
 * HH:MM only, never a name, address or phone number. It NEVER writes scheduled_services or
 * appointment_reminders, sends nothing and raises no notification. Drive times use the free
 * straight-line model (no Google, no paid call). In apply mode AI reads the customer's record before a new hour
 * (./move-check.js, owner 2027-01-02). 'apply' (GATE_DAY_REPLAN=true) behaves
 * exactly like 'shadow' until a later PR writes the new hours.
 *
 * The plan written is the drive-best plan when the drive rule takes the day. When it does not, the PACK plan (the
 * plan that ends earliest with no more drive; planner option packAllowanceMin 0) is the day's plan when the close-gaps
 * P1 rule accepts it (owner 2026-11-22; ./close-gaps.js packVerdict, plus the app's own simulation agreeing).
 *
 * A stop is MOVABLE only when all hold; everything else stays FIXED at its hour:
 *   status pending or confirmed, not an estimate-slot hold, no staff lock (auto_dispatch_locked or
 *   auto_dispatch_excluded), not part of a grouped visit (another live row shares its visit_id), its appointment starts
 *   more than 24.25 hours from now (America/New_York), its 24-hour reminder is not sent, and that reminder will go out
 *   (reminder_24h_off: the customer turned it off, or the answer is unknown or unreadable; it is the only notice of a new hour).
 * A night tool never changes a time the customer was already told (owner 2026-11-05, "D1 a"), so three more kinds of
 * stop are fixed, checked after the rules above: first_or_one_time (not a recurring visit with a parent series),
 * person_placed (the customer asked for the time; the auto-dispatch rule
 * eligibility.isPersonPlacedVisit, and an unreadable history keeps the stop fixed) and time_told (the customer has a
 * known time from a delivered text, email, call or booking, by the no-show detector's promise reader). A stop held only by
 * first_or_one_time or time_told may still start up to 2 hours LATER than the slot the customer was told
 * (TOLD_SHIFT_MIN, toldStart; owner 2026-11-24, "we give a 2 hr window"): the planner keeps it inside that band (capped at 2 hours after the EARLIEST hour told for that date: toldCap, owner 2026-11-25 *cap 2*)
 * (limitToldShift) and the writer re-checks the new hour. No known told slot on the day keeps it fixed. A staff placement
 * and a customer confirmation alone no longer fix a stop (owner 2026-11-22: "i dont think it matters if staff pick it or
 * tom confirmed it"; that evening, "this is all too limiting").
 * One more kind of stop is fixed, and checked FIRST (owner 2026-11-22), because the app records whether the customer asked
 * for the time (`askRecorded`; the office form's tick, time-promise.recordCustomerAskedTime): set_time, a visit that may not be promised as a day only
 * (time-promise.dayOnlyEligibility, the told level ignored), whatever the customer was told, so a day-only notice no
 * longer frees a time the customer asked for. That rule refuses a visit when the customer asked for the time, or picked
 * it online, on the reschedule page, from a text offer or with the AI call agent, and also when a first or one-time
 * visit's booking source does not show an office booking; the reason says only that the time is set, not who set it.
 * An answer that could not be read (a failed read, a missing verdict) is set_time_unread and fixes the stop too. It is
 * not a preferred time in the app (that is the stop's `pref`; a movable stop only takes hours inside it), "keep
 * auto-dispatch off this visit" (the staff_lock above) or a mowing day or preferred day (date rules; this job never
 * changes a date). Everything else is unchanged: first_or_one_time, person_placed (a delivered day-only notice,
 * `dayTold`, frees those two) and time_told.
 * Also enforced for movable stops: the technician's tech_schedule_blocks (own and global, every type but
 * 'available') may not overlap a stop's service interval; hours held by unassigned (and, while occupancy is
 * tech-blind, other technicians') visits are taken; the day closes at the night pass's DAY_CLOSE (after_hours);
 * and, only in dry-time mode 'true' with no customer-set time, a rain-sensitive stop stays in its dry window.
 * The night pass's 'weekend' filter (skip_weekends series) is a date rule: this job never changes a date.
 * Co-visit rows (isCoVisitPair) are merged into one planner stop (movable together when every member is movable and
 * their preferences overlap; fixed together otherwise); after the search, the app's own
 * simulateArrivalRoute re-simulates the baseline and the best plan (./app-sim.js) and has the last word.
 * A day is skipped (and the reason logged) with fewer than 2 stops, a day-long schedule block, a stop without coordinates, a
 * stop without a time, or a stop already en route or on site.
 */
const crypto = require('crypto');
const db = require('../../models/db');
const logger = require('../logger');
const { dayReplanMode, dayReplanJoinSameHomeLive } = require('../../config/feature-gates');
const { etDateString, etParts, addETDays, parseETDateTime } = require('../../utils/datetime-et');
const { dateOnlyString } = require('../../utils/date-only');
const { dayStopsQuery, guardedCoordSelects } = require('../scheduling/day-stops');
const { bookedVisitOrLiveHold } = require('../scheduling/reservation-occupancy');
const { loadTechStartPoints, homeFromMap } = require('../scheduling/tech-start-point');
const { annotateRowRamps, normalizeRampMinutes } = require('../scheduling/tech-ramp');
const { dayDepartureMinutes } = require('../scheduling/departure-time');
const { baseWorkDuration, workDuration, currentOrder, promisedWindowOrder, staleOrderReasons, effectiveDayOrder } = require('../route-reorder-window-fit');
const { getCustomerSchedulingPreferences } = require('../auto-dispatch/preferences');
const { windowByKey } = require('../auto-dispatch/dry-time');
const RouteOptimizer = require('../route-optimizer');
const {
  planDay, DEFAULT_OPTIONS, OVERLAP_CLEAR_MAX_EXTRA_DRIVE_MIN,
  OVERLAP_CLEAR_MAX_EXTRA_END_MIN, OVERLAP_CLEAR_MAX_HOUSEHOLDS_PER_OVERLAP,
} = require('./planner');
const { JOIN_MAX_EXTRA_MIN, countSplitStays, withHomeKeys } = require('./same-home');
const { coVisitGroups, coVisitMinutes, appSimCheck, finalVerdict, planSequence } = require('./app-sim');
const { movedRowsSplitSameHouse } = require('../auto-dispatch/placement-guards');
const { loadSentReminder24hIds } = require('../auto-dispatch/route-tiers');
const { loadManualSmsTimePromiseIds } = require('../auto-dispatch/manual-sms-lock');
const { loadProofreaderHoldIds } = require('../auto-dispatch/proofreader-hold-lock');
const { loadSameNightAutoDispatchMoveIds, sameEtDayRange } = require('../auto-dispatch/same-night-move-lock');
const {
  openTime, planSims, packVerdict, hourChanges, lockedGaps, replayRecentBookings, recentGroups, serviceBlocks,
} = require('./close-gaps');
const { applyAcceptedDay, reconcileApplied } = require('./apply');
const { settlePlan, withHeld, tallyLine } = require('./move-check');
const {
  sharedArrivalWindowsMode,
  canShareHour,
  packingPolicyForTech,
} = require('../scheduling/shared-arrival-windows');
const {
  loadDayBlocks, blocksForTechDate, toSimBlock, hasBlockCoords, stripLocatedBlockCoords,
} = require('../scheduling/day-blocks');

const DEFAULT_DAYS_AHEAD = 14;
const MAX_DAYS_AHEAD = 30;
// A visit whose appointment starts within this many hours is locked (the 24-hour reminder's reach).
const LOCK_HOURS = 24.25;
// Owner 2026-11-24: "we give a 2 hr window, so if we move it back two hrs, this is fine". A stop held only because the
// customer was told its hour (time_told, or first_or_one_time) may move LATER by up to this many minutes from the told
// slot's start (toldStart), never earlier: the arrival stays inside the 2-hour window the customer was given
// (window_start to +120 min). The re-plan sends no text, so the told slot stays the anchor night after night.
const TOLD_SHIFT_MIN = 120;
const MOVABLE_STATUSES = ['pending', 'confirmed'];
const EXCLUDED_STATUSES = ['cancelled', 'completed', 'skipped', 'rescheduled', 'no_show'];
const IN_PROGRESS_STATUSES = ['en_route', 'on_site'];
const PLAN_TABLE = 'day_replan_plans';
const MAX_OVERLAP_CLEARED_APPLIED_PER_NIGHT = 3;

function daysAhead() {
  const raw = Number.parseInt(process.env.DAY_REPLAN_DAYS_AHEAD, 10);
  if (!Number.isFinite(raw) || raw < 1) return DEFAULT_DAYS_AHEAD;
  return Math.min(raw, MAX_DAYS_AHEAD);
}

function horizonDates(now) {
  const count = daysAhead();
  return Array.from({ length: count }, (_, i) => etDateString(addETDays(now, i + 1)));
}

function hhmmToMin(value) {
  const [h, m] = String(value).slice(0, 5).split(':').map(Number);
  return h * 60 + m;
}

function minToHhmm(min) {
  return `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`;
}

function hasCoords(row) {
  if (row.lat == null || row.lng == null) return false;
  const lat = Number(row.lat);
  const lng = Number(row.lng);
  return Number.isFinite(lat) && Number.isFinite(lng) && lat !== 0 && lng !== 0;
}

function legMin(a, b) {
  return RouteOptimizer.fallbackLegMetrics(RouteOptimizer.haversine(a.lat, a.lng, b.lat, b.lng)).minutes;
}

// The extra columns the told-lock reasons read (first_or_one_time, person_placed).
const TOLD_LOCK_SELECT = [
  'scheduled_services.recurring_dispatch_due_date',
  'scheduled_services.date_exception', 'scheduled_services.date_exception_source', 'scheduled_services.date_exception_at',
  'scheduled_services.customer_asked_time', 'scheduled_services.customer_asked_time_at',
];

// `dateStr`: one date, or a list of dates read together (each row carries its scheduled_date).
async function loadDayStops(conn, dateStr, makeRoomWriteProof = false) {
  const { _internals, CUSTOMER_PREMISE_ALIASES } = require('../route-reorder');
  const query = dayStopsQuery(conn, {
    ...(Array.isArray(dateStr) ? { dates: dateStr } : { dateStr }),
    excludeStatuses: EXCLUDED_STATUSES,
    select: [
      'scheduled_services.id', 'scheduled_services.technician_id', 'scheduled_services.customer_id',
      'scheduled_services.visit_id', 'scheduled_services.status',
      'scheduled_services.window_start', 'scheduled_services.window_end', 'scheduled_services.time_window',
      'scheduled_services.estimated_duration_minutes', 'scheduled_services.service_type', 'scheduled_services.source_action',
      'scheduled_services.followup_source_service_id', 'scheduled_services.service_key_snapshot',
      'scheduled_services.is_recurring', 'scheduled_services.is_callback',
      'scheduled_services.followup_included', 'scheduled_services.notes',
      // The told lock (first_or_one_time) and the close-gaps replay (a series visit made from a plan is not a new
      // booking) both read it, so it is read with the told lock off too.
      'scheduled_services.recurring_parent_id',
      // Identity and premise fields the co-visit helpers (isCoVisitPair) read, exactly as the 04:20 pass selects them.
      'scheduled_services.service_address_line1', 'scheduled_services.service_address_line2',
      'scheduled_services.service_address_city', 'scheduled_services.service_address_zip',
      ...CUSTOMER_PREMISE_ALIASES,
      'scheduled_services.auto_dispatch_locked', 'scheduled_services.auto_dispatch_excluded',
      'scheduled_services.reservation_expires_at', 'scheduled_services.reservation_service_mix', 'scheduled_services.reservation_policy_version',
      'scheduled_services.route_order', 'scheduled_services.created_at',
      // Apply mode's version hash reads these (the shadow plan ignores them).
      'scheduled_services.scheduled_date', 'scheduled_services.customer_confirmed', 'scheduled_services.updated_at',
      // The columns the move's CAS pins (apply mode): the stored location, not the guarded pin the planner reads.
      'scheduled_services.property_id', 'scheduled_services.source_estimate_id', 'scheduled_services.service_address_state', 'scheduled_services.recurring_dispatch_due_date',
      conn.raw('scheduled_services.lat AS raw_lat'), conn.raw('scheduled_services.lng AS raw_lng'),
      ...guardedCoordSelects(conn),
      ...TOLD_LOCK_SELECT,
    ],
  });
  // A make-room write checks its destination against every visit staff have booked.
  const rows = await (makeRoomWriteProof
    ? query.where(bookedVisitOrLiveHold)
    : query.whereRaw(_internals.LIVE_HOLD_SQL));
  await require('../property-sizing-sync').attachPropertySizing(conn, rows);
  return annotateRowRamps(conn, rows);
}

/** Ids whose 24-hour reminder actually went out (resolving suppressed co-visit placeholders via their active owner row). */
async function loadReminder24hSent(conn, ids) {
  return loadSentReminder24hIds(conn, ids);
}

/**
 * Ids of stops whose 24-hour reminder will NOT clearly go out (the customer turned it off, texts are off for a text-only
 * choice, or the answer is unknown). Apply re-times a visit silently, and that reminder is the only notice of the new hour,
 * so such a stop stays fixed ('reminder_24h_off'). Reads `rows` ({ id, customer_id, property_id }) with the office's bulk
 * answer (appointment-reminders.loadVisitReminder24hAnswers). Fails CLOSED and never throws: a failed read marks every
 * row off, and a row with no answer (no customer) counts as off.
 */
async function loadReminder24hOffIds(conn, rows) {
  const list = rows || [];
  try {
    const answers = await require('../appointment-reminders').loadVisitReminder24hAnswers(conn, list);
    return new Set(list.filter((r) => answers.get(r.id) !== true).map((r) => r.id));
  } catch (err) {
    logger.warn(`[day-replan] 24-hour reminder answers unreadable (${err.message}) - every stop of the day stays fixed`);
    return new Set(list.map((r) => r.id));
  }
}

/**
 * What the customer was told for each stop, in ONE bulk read (told-visits.loadPromiseFacts).
 * Returns { told, dayTold, toldStart }: `told` = stops with an hour promise (a known slot, or an unknown window, which
 * counts as an hour on purpose), `dayTold` = stops told only the day, `toldStart` = Map<id, ET minutes> of the told
 * slot's start when that slot is on `dateStr` (toldStartsOnDate; the 2-hour told shift, owner 2026-11-24). A failed read
 * fails CLOSED: every stop counts as told an hour, no stop has a told start, so the day stays fixed.
 */
function mergeSignupToldIds(out, signupIds) {
  for (const id of signupIds || []) {
    out.told.add(id);
    out.toldStart.delete(id);
    out.toldCap.delete(id);
  }
  return out;
}

async function loadToldLevels(conn, rows, now, dateStr) {
  const ids = rows.map((r) => r.id);
  try {
    const toldVisits = require('../auto-dispatch/told-visits');
    return await toldVisits.readSnapshot(conn, async (snap) => {
      const facts = await toldVisits.loadPromiseFacts(snap, ids, now);
      const out = toldFactsOf(facts, ids, dateStr);
      return mergeSignupToldIds(out, await toldVisits.loadSignupEmailToldVisitIds(snap, ids, now));
    });
  } catch (err) {
    logger.warn(`[day-replan] the told-level read failed (${err.message}); the day stays fixed`);
    return { told: new Set(ids), dayTold: new Set(), toldStart: new Map(), toldCap: new Map() };
  }
}

/** { told, dayTold, toldStart, toldCap } from ONE loadPromiseFacts answer (the planner's day read and the writer's re-read). */
function toldFactsOf(facts, ids, dateStr) {
  const level = (id) => (facts.get(id) || facts.get(String(id)) || { level: 'none' }).level;
  const fact = (id) => facts.get(id) || facts.get(String(id)) || {};
  const starts = new Map(ids.map((id) => [id, fact(id).start]).filter(([, start]) => start instanceof Date));
  // toldCap: the earliest hour told for this date (firstStart; owner 2026-11-25 *cap 2*). A fact without it caps at
  // its own start, the 11-24 rule.
  const firsts = new Map([...starts].map(([id, start]) => [id, fact(id).firstStart instanceof Date ? fact(id).firstStart : start]));
  return {
    told: new Set(ids.filter((id) => level(id) === 'hour')),
    dayTold: new Set(ids.filter((id) => level(id) === 'day')),
    toldStart: toldStartsOnDate(starts, dateStr),
    toldCap: toldStartsOnDate(firsts, dateStr),
  };
}

/**
 * Map<id, minutes after ET midnight>: the start of the hour slot each stop's customer was told, only when that slot is
 * on `dateStr` (a slot told for another date anchors nothing).
 */
function toldStartsOnDate(starts, dateStr) {
  const out = new Map();
  for (const [id, start] of starts) {
    if (etDateString(start) !== dateStr) continue;
    const p = etParts(start);
    out.set(id, p.hour * 60 + p.minute);
  }
  return out;
}

/**
 * The stops that have a set time (owner 2026-11-22), as Map<id, 'set_time' | 'set_time_unread'> holding only the fixed
 * ids. THE rule is time-promise.dayOnlyEligibility with the told level ignored: a visit that is not eligible there may
 * not be promised as a day only, so its time is set ('set_time'). The customer asked for it (customer_asked_time), or
 * picked it online, on the reschedule page, from a text offer or with the AI call agent; or it is a first or one-time
 * visit whose booking source does not show an office booking (the staff follow-up flow, cron_selfheal, no reminder row).
 * The reason does not say which: that rule does not tell them apart, and the stop is fixed either way. An answer that
 * could not be read is 'set_time_unread': a missing verdict, a verdict marked `failed` (dayOnlyEligibility catches its
 * own database errors and returns those), or a call that throws (every id). Fails CLOSED: an unread stop stays fixed.
 */
async function loadSetTime(conn, rows, now) {
  const ids = rows.map((r) => r.id);
  const fixed = new Map();
  try {
    const verdicts = await require('../time-promise').dayOnlyEligibility(conn, ids, now, { ignoreLevel: true });
    for (const id of ids) {
      const verdict = verdicts.get(id);
      if (!verdict || verdict.failed === true) fixed.set(id, 'set_time_unread');
      else if (verdict.eligible !== true) fixed.set(id, 'set_time');
    }
  } catch (err) {
    logger.warn(`[day-replan] the set-time read failed (${err.message}); the day stays fixed`);
    for (const id of ids) fixed.set(id, 'set_time_unread');
  }
  return fixed;
}

/**
 * Ids of stops the customer holds on their current date or time, or staff locked, by the auto-dispatch rule
 * (eligibility.isPersonPlacedVisit with sameDay: the customer asked for the time; a Waves Assessment may change its hour
 * inside its day, owner 2027-01-01; a staff placement no longer
 * counts, owner 2026-11-22, nor the customer's own move, owner 2026-11-26). A day holds a handful of rows, so one
 * bounded read per row. isPersonPlacedVisit fails CLOSED: a read failure counts as placed, so the stop stays fixed.
 */
async function loadPersonPlaced(conn, rows) {
  const { isPersonPlacedVisit } = require('../auto-dispatch/eligibility');
  const personPlaced = new Set();
  for (const row of rows) {
    const verdict = await isPersonPlacedVisit(row, conn, { sameDay: true });
    if (!verdict || verdict.placed !== false) personPlaced.add(row.id);
  }
  return { personPlaced };
}

/** The date's live rows and the facts every tech-day plan of that date reads. Null when the date has no rows. Throws on a failed read. */
async function loadDayContext(conn, dateStr, now, makeRoomWriteProof = false, { lockSameNightAutoDispatch = false } = {}) {
  const rows = await loadDayStops(conn, dateStr, makeRoomWriteProof);
  if (!rows || rows.length === 0) return null;
  const sent24 = await loadReminder24hSent(conn, rows.map((r) => r.id));
  const reminder24hOff = await loadReminder24hOffIds(conn, rows);
  const manualSmsLocked = await loadManualSmsTimePromiseIds(conn, rows, dateStr, now);
  const proofreaderHeld = await loadProofreaderHoldIds(conn, rows, dateStr);
  const movedByAutoDispatchToday = lockSameNightAutoDispatch
    ? await loadSameNightAutoDispatchMoveIds(conn, rows, dateStr, now)
    : new Set();
  const ctx = {
    dateStr, now, allRows: rows, visitCounts: countBy(rows, 'visit_id'), customerCounts: countBy(rows, 'customer_id'),
    sent24, reminder24hOff, manualSmsLocked, proofreaderHeld, movedByAutoDispatchToday,
  };
  const facts = await loadToldLevels(conn, rows, now, dateStr);
  // askRecorded: this context carries the set-time facts (the app records whether the customer asked for the time).
  const ask = { askRecorded: true, setTime: await loadSetTime(conn, rows, now) };
  return { ...ctx, toldLock: true, ...facts, ...ask, ...(await loadPersonPlaced(conn, rows)) };
}

/**
 * A version of the date's rows that changes when anything the plan or the write depends on changes (apply mode):
 * every row's id, date, window, technician, status, confirmation, staff locks, hold and last update.
 */
function versionHash(rows) {
  const iso = (v) => (v instanceof Date ? v.toISOString() : (v == null ? null : String(v)));
  const parts = rows.map((r) => [
    String(r.id), iso(r.scheduled_date), r.window_start == null ? null : String(r.window_start), r.window_end == null ? null : String(r.window_end),
    r.technician_id == null ? null : String(r.technician_id), r.status, r.customer_confirmed === true, r.auto_dispatch_locked === true,
    r.auto_dispatch_excluded === true, iso(r.reservation_expires_at), iso(r.updated_at), normalizeRampMinutes(r.ramp_extra_minutes),
  ]).sort((a, b) => a[0].localeCompare(b[0]));
  return crypto.createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

function countBy(rows, key) {
  const counts = new Map();
  for (const row of rows) {
    if (row[key] == null) continue;
    counts.set(row[key], (counts.get(row[key]) || 0) + 1);
  }
  return counts;
}

function startsMoreThanLockAway(row, dateStr, now) {
  const start = parseETDateTime(`${dateStr}T${String(row.window_start).slice(0, 5)}`);
  return start.getTime() - now.getTime() > LOCK_HOURS * 3600000;
}

/** Earliest whole hour on `dateStr` that starts more than LOCK_HOURS after `now` (never move a visit into <=24.25h). */
function firstUnlockedHour(dateStr, now, openMin) {
  const baseHour = Math.floor(openMin / 60);
  if (!dateStr || !(now instanceof Date)) return baseHour;
  for (let h = baseHour; h < 24; h += 1) {
    const start = parseETDateTime(`${dateStr}T${String(h).padStart(2, '0')}:00`);
    if (start.getTime() - now.getTime() > LOCK_HOURS * 3600000) return h;
  }
  return 24;
}

/** Why a stop stays fixed at its hour, or null when it may move. */

/**
 * Told-lock reasons, checked after the existing ones: a time the customer was told or chose does not change. A
 * told-lock fact the day load did not provide counts as not yet known, so the stop stays fixed. With
 * With `askRecorded` a set time (set_time, or set_time_unread when the answer could not be read;
 * the `setTime` map) fixes the stop first, whatever the customer was told, so a day-only notice does not free it; a
 * context without `askRecorded` (a hand-built one) ignores `setTime`.
 */
const { intrinsicProtectionReason, withinToldShiftMinutes } = require('../scheduling/visit-promise-chokepoint');

/** The latest start (ET minutes) a told stop may take: TOLD_SHIFT_MIN after the EARLIEST hour told for this date
 *  (toldCap; owner 2026-11-25 *cap 2*, so 9 -> 11 -> 1 PM cannot happen), never more than TOLD_SHIFT_MIN after the
 *  current told slot. No cap entry = the current told slot (a hand-built context). */
function toldShiftEnd(id, told, toldCap) {
  const first = toldCap ? toldCap.get(id) : undefined;
  return Math.min(told, Number.isFinite(first) ? first : told) + TOLD_SHIFT_MIN;
}

/** True when the stop starts at the slot its customer was told (toldStart, ET minutes) or later, up to toldShiftEnd. */
function withinToldShift(row, toldStart, toldCap) {
  const told = toldStart ? toldStart.get(row.id) : undefined;
  if (!Number.isFinite(told) || row.window_start == null) return false;
  const first = toldCap ? toldCap.get(row.id) : undefined;
  return withinToldShiftMinutes(hhmmToMin(row.window_start), told, Number.isFinite(first) ? first : null);
}

function unifiedToldLockReason(row, { told, personPlaced, toldStart, toldCap }) {
  const shift = withinToldShift(row, toldStart, toldCap);
  if (!personPlaced || personPlaced.has(row.id)) return 'person_placed';
  if (!shift && (!told || told.has(row.id))) return 'time_told';
  return null;
}

function toldLockReason(row, ctx) {
  // Unified aggressive nightly lock rule (owner 2026-11-29 /grill-me): matches 4:10 AM
  // auto-dispatch. Only explicit customer_asked_time / staff_lock
  // (personPlaced, fail closed) and told-hour promises (with +0..+2 hr window slide)
  // lock a stop; un-told online bookings, reschedules, first visits, and one-time visits move freely.
  if (ctx.unifiedNightLocks === true) return unifiedToldLockReason(row, ctx);
  const { told, personPlaced, dayTold, askRecorded, setTime, toldStart, toldCap } = ctx;
  if (askRecorded === true) {
    const set = setTime ? setTime.get(row.id) : 'set_time_unread';
    if (set) return set;
  }
  // A stop the customer was told only the DAY for (dayTold) may change its hour inside that
  // day, so being a first or one-time visit, or a customer-held slot, does not fix it (the re-plan only changes the
  // hour). A customer confirmation does not fix a stop (owner 2026-11-22).
  // A stop told an hour may start up to 2 hours later than the told slot, never earlier (owner 2026-11-24); the writer
  // checks the new hour too, so any other move stops as first_or_one_time or time_told.
  const dayOnly = !!dayTold && dayTold.has(row.id);
  const shift = withinToldShift(row, toldStart, toldCap);
  if (!dayOnly && !shift && (row.is_recurring !== true || row.recurring_parent_id == null)) return 'first_or_one_time';
  if (!dayOnly && (!personPlaced || personPlaced.has(row.id))) return 'person_placed';
  if (!shift && (!told || told.has(row.id))) return 'time_told';
  return null;
}

/** True when another live stop on the date for the same customer belongs to a different technician (or is unassigned). */
function hasOtherTechSameCustomer(row, ctx) {
  if (row.customer_id == null) return false;
  if (ctx.otherTechSameCustomer && ctx.otherTechSameCustomer.has(row.id)) return true;
  if (!Array.isArray(ctx.allRows)) return false;
  const cust = String(row.customer_id);
  const tech = row.technician_id == null ? null : String(row.technician_id);
  return ctx.allRows.some((other) => String(other.id) !== String(row.id)
    && other.customer_id != null && String(other.customer_id) === cust
    && (other.technician_id == null ? null : String(other.technician_id)) !== tech);
}

const hasVisitId = (set, id) => Boolean(set && (set.has(id) || set.has(String(id))));

// The booking make-room path only (ctx.makeRoomToldWindow, GATE_BOOKING_ROUTE_OFFERS, owner 2026-12-28; no night job sets
// it): on a day after today, a stop whose 24-hour text went out may move while it stays inside the told window. One
// whose text is due but unsent may move only while the text can still go out with the new hour: after the evening close
// the reminder job closes it unsent. `textsUnread`: a first pass without the texts; the full check decides.
const REMINDER_JOB_MARGIN_MS = 30 * 60000;
function makeRoomReminderReason(row, ctx) {
  if (ctx.dateStr <= etDateString(ctx.now)) return 'within_24h';
  if (ctx.textsUnread === true) return null;
  if (ctx.sent24.has(row.id)) return withinToldShift(row, ctx.toldStart, ctx.toldCap) ? null : 'reminder_24h_sent';
  if (startsMoreThanLockAway(row, ctx.dateStr, ctx.now)) return null;
  const { isWithinSendWindowET } = require('../messaging/send-window');
  const later = new Date(ctx.now.getTime() + REMINDER_JOB_MARGIN_MS);
  return isWithinSendWindowET(ctx.now) && isWithinSendWindowET(later) ? null : 'within_24h';
}
function nightReminderReason(row, ctx) {
  if (!startsMoreThanLockAway(row, ctx.dateStr, ctx.now)) return 'within_24h';
  return ctx.sent24.has(row.id) ? 'reminder_24h_sent' : null;
}
function reminderOrPromiseLockReason(row, ctx) {
  const reminder = ctx.makeRoomToldWindow === true ? makeRoomReminderReason(row, ctx) : nightReminderReason(row, ctx);
  if (reminder) return reminder;
  if (ctx.reminder24hOff?.has(row.id)) return 'reminder_24h_off';
  if (ctx.manualSmsLocked?.has(row.id)) return 'manual_sms_time_promise';
  if (hasVisitId(ctx.proofreaderHeld, row.id)) return 'proofreader_hold';
  if (hasVisitId(ctx.movedByAutoDispatchToday, row.id)) return 'moved_by_auto_dispatch_today';
  return ctx.toldLock === true ? toldLockReason(row, ctx) : null;
}

function rowIntrinsicFixedReason(row) {
  return intrinsicProtectionReason(row);
}

function fixedReason(row, ctx) {
  const { visitCounts, customerCounts } = ctx;
  const intrinsic = rowIntrinsicFixedReason(row);
  if (intrinsic) return intrinsic;
  if (row.visit_id != null && visitCounts.get(row.visit_id) > 1) return 'grouped';
  if (ctx.allowSameTechSameCustomer === true) {
    if (hasOtherTechSameCustomer(row, ctx)) return 'same_customer';
  } else if (row.customer_id != null && customerCounts && customerCounts.get(row.customer_id) > 1) {
    return 'same_customer';
  }
  return reminderOrPromiseLockReason(row, ctx);
}

/** Hours a row's booked window covers (window_start up to window_end, else start + estimate, else 60 min), at least one. */
function rowHours(row) {
  const start = hhmmToMin(row.window_start);
  const end = row.window_end ? hhmmToMin(row.window_end) : start + (Number(row.estimated_duration_minutes) || 60);
  const first = Math.floor(start / 60);
  const last = Math.max(first, Math.ceil(Math.max(end, start + 1) / 60) - 1);
  return Array.from({ length: last - first + 1 }, (_, i) => first + i);
}

/**
 * Hours held by live timed rows that are not this technician's route stops. The app's occupancy check
 * (scheduling/occupancy.js) blocks an hour for EVERY technician when an unassigned row holds it, and, while it
 * is tech-blind (GATE_MULTI_TECH_CONFIRM off), when another technician's row holds it too.
 * `rows` is the whole date's live rows, so expired estimate-slot holds are already out.
 */
function blockedHoursFor(rows, techId, techBlind) {
  const hours = new Set();
  for (const row of rows) {
    if (!row.window_start) continue;
    const own = row.technician_id != null && String(row.technician_id) === String(techId);
    if (own) continue;
    if (row.technician_id == null || techBlind) for (const h of rowHours(row)) hours.add(h);
  }
  return [...hours].sort((a, b) => a - b);
}

/**
 * The technician's unavailable intervals on a date: their own tech_schedule_blocks and the global ones
 * (technician_id NULL), every block_type but 'available'. The same read arrival-route.js makes, but always (it
 * loads them only in capacity mode). Throws when the read fails.
 */
// keepInvalid: every block, also one with no valid span, as dispatch reads them (arrival-route.js), so a caller can
// leave the day unmeasured where dispatch's simulation refuses it (the route check). Unset: unchanged.
async function loadBlocks(conn, dateStr, techId, { keepInvalid = false } = {}) {
  const raw = await loadDayBlocks(conn, {
    date: dateStr,
    technicianId: techId,
    includeScheduleBlocks: true,
    includeReminders: Boolean(techId),
    keepInvalid,
  });
  if (keepInvalid && raw.some((b) => !Number.isFinite(b.startMin) || !Number.isFinite(b.endMin) || b.endMin <= b.startMin)) {
    return raw.map((b) => ({ startMin: b.startMin, endMin: b.endMin }));
  }
  return blocksForTechDate(raw, techId, dateStr).map(toSimBlock);
}

/** True when one block covers the whole working day (open to close). */
function blocksWholeDay(blocks, openMin, closeMin) {
  return blocks.some((b) => b.startMin <= openMin && b.endMin >= closeMin);
}

/** Why the whole tech-day is not planned, or null. */
function skipReason(rows) {
  if (rows.length < 2) return 'FEWER_THAN_2_STOPS';
  if (rows.some((r) => IN_PROGRESS_STATUSES.includes(r.status))) return 'STOP_IN_PROGRESS';
  if (rows.some((r) => !r.window_start)) return 'UNTIMED_STOP';
  if (rows.some((r) => !hasCoords(r))) return 'STOP_WITHOUT_COORDINATES';
  return null;
}

/**
 * The dry window as a hard time filter for a movable stop, or null. Only when the night pass would apply it:
 * dry-time mode 'true' (off and shadow, production today, are ignored as the night pass ignores them), no
 * customer-set time, a rain-sensitive class (not rain-proof) and a window in season (window_key set).
 */
function dryWindowPref(info) {
  if (!info || info.mode !== 'true' || info.customer_time || info.class === 'proof' || !info.window_key) return null;
  const window = windowByKey(info.window_key);
  return window ? { startMin: window.startMin, endMin: window.endMin } : null;
}

/** The stop's time window and its origin ('customer' explicit preference vs soft 'dry_time' rain preference). */
async function loadPrefWithSource(conn, row) {
  if (row.customer_id == null) return { pref: null, source: null, dryClass: null };
  const prefs = await getCustomerSchedulingPreferences(row.customer_id, row.service_type, conn, {
    serviceKey: row.service_key_snapshot || null,
    propertyId: row.property_id || null,
  });
  const window = prefs && prefs.preferred_time_window;
  if (window) return { pref: { startMin: window.startMin, endMin: window.endMin }, source: 'customer', dryClass: null };
  const dryInfo = prefs && prefs.dry_time;
  const dry = dryWindowPref(dryInfo);
  const dryClass = dry && (dryInfo.class === 'long' || dryInfo.class === 'short') ? dryInfo.class : null;
  return dry ? { pref: dry, source: 'dry_time', dryClass } : { pref: null, source: null, dryClass: null };
}

/** The stop's hard time window as { startMin, endMin }: the customer's explicit one, else the dry window, else null. Throws when the read fails. */
async function loadPref(conn, row) {
  return (await loadPrefWithSource(conn, row)).pref;
}

/** Adds the preference to each movable stop; one that cannot be read becomes FIXED (fail closed). */
async function attachPrefs(conn, entries) {
  for (const entry of entries) {
    if (entry.why) continue;
    try {
      const loaded = await loadPrefWithSource(conn, entry.row);
      entry.pref = loaded.pref;
      entry.prefSource = loaded.source;
      entry.dryClass = loaded.dryClass || null;
    } catch (err) {
      entry.why = 'pref_unknown';
      logger.warn(`[day-replan] preference read failed for a stop (${err.message}); it stays fixed`);
    }
  }
}

/**
 * Fallback entries when soft morning dry_time makes a busy 1-stop/hour day mathematically
 * infeasible (e.g. 5+ outdoor stops inside 4 morning hours): drops ONLY soft dry_time
 * prefs while keeping every explicit customer preference and told-hour +0..+2 hr band intact.
 */
function relaxDryTimeEntries(entries, dayContext) {
  const relaxed = entries.map((entry) => {
    if (entry.prefSource !== 'dry_time') return { ...entry };
    const hasToldStart = dayContext.toldStart && Number.isFinite(dayContext.toldStart.get(entry.row.id));
    const why = entry.why === 'time_told' && hasToldStart ? null : entry.why;
    return { ...entry, why, pref: null, prefSource: null };
  });
  limitToldShift(relaxed, dayContext.toldStart, dayContext.toldCap);
  return relaxed;
}

/**
 * A movable stop its customer was told an hour for takes only hours from that slot to TOLD_SHIFT_MIN later: its `pref`
 * becomes the overlap of the preference and that band. No overlap keeps the stop fixed (time_told).
 */
function limitToldShift(entries, toldStart, toldCap) {
  for (const entry of entries) {
    const told = !entry.why && toldStart ? toldStart.get(entry.row.id) : undefined;
    if (!Number.isFinite(told)) continue;
    const band = { startMin: told, endMin: toldShiftEnd(entry.row.id, told, toldCap) + 1 };
    const pref = entry.pref ? { startMin: Math.max(entry.pref.startMin, band.startMin), endMin: Math.min(entry.pref.endMin, band.endMin) } : band;
    if (pref.startMin >= pref.endMin) entry.why = 'time_told';
    else entry.pref = pref;
  }
}

/** Intersect non-null { startMin, endMin } preferences across a co-visit group. */
function mergeGroupPrefs(group) {
  let pref = null;
  for (const e of group) {
    if (!e.pref) continue;
    pref = pref
      ? { startMin: Math.max(pref.startMin, e.pref.startMin), endMin: Math.min(pref.endMin, e.pref.endMin) }
      : { startMin: e.pref.startMin, endMin: e.pref.endMin };
  }
  if (pref && pref.startMin >= pref.endMin) return { pref: null, conflict: true };
  return { pref, conflict: false };
}

/** Morning dry-order class for a movable stop with no explicit customer time ('long' | 'short' | null). */
function dryMorningClassOf(group, movable) {
  if (!movable || group.some((e) => e.prefSource === 'customer')) return null;
  if (group.some((e) => e.dryClass === 'long')) return 'long';
  if (group.some((e) => e.dryClass === 'short')) return 'short';
  return null;
}

/**
 * One planner stop for a group of entries: a lone row, or a co-visit group (same customer, property and window)
 * merged into ONE stop charged the co-visit helpers' on-site minutes, so the search can never separate it.
 */
function plannerStop(group, { omitRamp = false } = {}) {
  const lead = group[0].row;
  const start = hhmmToMin(lead.window_start);
  // A booked end is the window; with none, the visit holds its estimated duration (as rowHours and the app's occupancy do), else 60.
  const widthOf = (r) => Math.max(0, (r.window_end ? hhmmToMin(r.window_end) : start + (Number(r.estimated_duration_minutes) || 60)) - start);
  const slotWidthMin = Math.max(...group.map((e) => widthOf(e.row)));
  const workMin = group.length > 1 ? coVisitMinutes(group.map((e) => e.row)) : (omitRamp ? baseWorkDuration(lead) : workDuration(lead));
  const { pref, conflict } = mergeGroupPrefs(group);
  const movable = !conflict && group.every((e) => !e.why);
  const dryMorningClass = dryMorningClassOf(group, movable);
  return {
    id: lead.id,
    lat: Number(lead.lat),
    lng: Number(lead.lng),
    slotStartMin: start,
    slotWidthMin,
    // No booked end: a move keeps it open (the writer clears the end instead of persisting one) and a rollback restores NULL.
    openEnd: group.length === 1 && !lead.window_end,
    workMin,
    // The longest stored length of its rows: with the window, the block a shift must hold (planner closeByWork).
    storedMin: Math.max(0, ...group.map((e) => Number(e.row.estimated_duration_minutes) || 0)),
    // Preserve full row identity (including reservation_service_mix / id) so v2 combined allocations stay exclusive.
    shareable: group.every((e) => canShareHour({
      ...e.row,
      slotWidthMin,
      workMin,
    })),
    movable,
    customerId: lead.customer_id ?? null,
    householdKey: lead.property_id != null
      ? `prop:${lead.property_id}`
      : (lead.customer_id != null ? `cust:${lead.customer_id}` : String(lead.id)),
    pref,
    ...(dryMorningClass ? { dryMorningClass } : {}),
  };
}

/** Charge a single Month-1 ramp buffer across all members of a multi-member visit_id group. */
function buildPlannerStops(groups) {
  const seenVisits = new Set();
  return groups.map((group) => {
    const vid = group.length === 1 && group[0].row.visit_id != null ? String(group[0].row.visit_id) : null;
    const omitRamp = vid != null && seenVisits.has(vid);
    if (vid != null) seenVisits.add(vid);
    return plannerStop(group, { omitRamp });
  });
}

/** Every stop that keeps its hour and why; a fixed stop that already overlapped a block as booked carries a note. */
function fixedList(entries, grandfathered, held) {
  const grand = new Set(grandfathered || []);
  return entries.filter((e) => e.why).map((e) => ({
    id: e.row.id, why: e.why, ...(grand.has(e.row.id) ? { note: 'overlaps_block_as_booked' } : {}),
    ...(held?.has(String(e.row.id)) ? { check: held.get(String(e.row.id)) } : {}),
  }));
}

function planRow({ runId, techId, dateStr, entries, result, check, verdict, mode = 'shadow', planId = null, closeGaps = null, held = null }) {
  // The numbers are the app's own simulation (route-reorder-window-fit simulateArrivalRoute); the planner's stand in
  // only where that simulation gave none.
  const current = check.current || result.current;
  const planned = check.planned || (result.best && !check.current ? result.best : null);
  return {
    ...(planId ? { id: planId } : {}),
    run_id: runId,
    mode,
    technician_id: techId,
    service_date: dateStr,
    stop_count: entries.length,
    current_drive_min: current.driveMin,
    planned_drive_min: planned ? planned.driveMin : null,
    saved_min: verdict.savedMin,
    current_end_min: current.endMin,
    planned_end_min: planned ? planned.endMin : null,
    accepted: verdict.accepted,
    reason: verdict.reason,
    changes: JSON.stringify(verdict.accepted ? result.changes.map((c) => ({ id: c.id, from: minToHhmm(c.fromMin), to: minToHhmm(c.toMin) })) : []),
    fixed: JSON.stringify(fixedList(entries, result.grandfathered, held)),
    close_gaps: closeGaps ? JSON.stringify(closeGaps) : null,
  };
}

/**
 * Plans one tech-day. Returns { skip: {reason} } for a day that is not planned, else the plan with everything the
 * insert, the summary and (apply mode) the writer need.
 */
/**
 * GATE_TECH_SHIFT_HOURS (D4): one technician-day's bounds. With set hours that day (env.shiftOf, read once a run in
 * buildEnv; today's follow a clock-in) the day opens at the first whole hour inside the shift and closes at the shift
 * end, never wider than the night pass's own day. No set hours, or the gate off: the run's bounds, the same object.
 * A stop whose booked block the shift does not hold was placed there by the office: it keeps its hour (outsideShift).
 */
function resolvedSharedMode(env) {
  return env && env.sharedWindowsMode !== undefined ? env.sharedWindowsMode : sharedArrivalWindowsMode();
}

function techDayEnv(env, techId, dateStr) {
  const shift = typeof env.shiftOf === 'function' ? env.shiftOf(techId, dateStr) : null;
  if (resolvedSharedMode(env) === 'true') {
    const policy = packingPolicyForTech({ shift });
    const openMin = shift ? Math.max(env.openMin, Math.ceil(shift.startMin / 60) * 60) : env.openMin;
    return {
      ...env,
      ...(shift ? { shift } : {}),
      openMin,
      closeMin: policy.closeMin,
      returnByMin: policy.returnByMin,
      maxPerHour: policy.maxPerHour,
    };
  }
  if (!shift) return env;
  return { ...env, shift, openMin: Math.max(env.openMin, Math.ceil(shift.startMin / 60) * 60), closeMin: Math.min(env.closeMin, shift.endMin) };
}

/**
 * Fixed reason `outside_shift`: the stop's block (the longer of its window and its length) is not inside the day's
 * shift. The movers' own reading (shiftBlockMinutes): a bound it cannot read to the minute is a block no shift holds.
 */
function outsideShift(row, shift) {
  if (!shift) return null;
  const { startMin, endMin } = require('../scheduling/window-rules').shiftBlockMinutes(row);
  return startMin == null || startMin < shift.startMin || endMin > shift.endMin ? 'outside_shift' : null;
}

function stripOneLocatedBlock(blocks, targetIdx) {
  return blocks.map((b, idx) => (idx === targetIdx ? { startMin: b.startMin, endMin: b.endMin } : b));
}

function planWithLocatedFallback(env, { rows, entries, blocks, origin, techId, dayContext }) {
  const locatedIndices = blocks.reduce((acc, b, idx) => (hasBlockCoords(b) ? [...acc, idx] : acc), []);
  if (locatedIndices.length > 1) {
    let bestPick = null;
    for (const idx of locatedIndices) {
      const candidateBlocks = stripOneLocatedBlock(blocks, idx);
      const retry = planEntries(env, { rows, entries, blocks: candidateBlocks, origin, techId, dayContext });
      if (retry.result.best && (!bestPick || retry.result.best.driveMin < bestPick.planned.result.best.driveMin)) {
        bestPick = { planned: retry, effectiveBlocks: candidateBlocks, locatedBlockDowngraded: true };
      }
    }
    if (bestPick) return bestPick;
  }
  const downgraded = stripLocatedBlockCoords(blocks);
  const retry = planEntries(env, { rows, entries, blocks: downgraded, origin, techId, dayContext });
  if (retry.result.best) {
    return { planned: retry, effectiveBlocks: downgraded, locatedBlockDowngraded: true };
  }
  return null;
}

function planWithFallbacks(env, { rows, entries, blocks, origin, techId, dayContext }) {
  const base = planEntries(env, { rows, entries, blocks, origin, techId, dayContext });
  if (base.result.best) {
    return { planned: base, effectiveEntries: entries, effectiveBlocks: blocks, locatedBlockDowngraded: false };
  }
  let cutShort = base.result.reason === 'search_budget_exceeded';
  const hasSoftDry = entries.some((e) => e.prefSource === 'dry_time');
  const relaxedEntries = hasSoftDry ? relaxDryTimeEntries(entries, dayContext) : null;
  if (relaxedEntries) {
    const retry = planEntries(env, { rows, entries: relaxedEntries, blocks, origin, techId, dayContext });
    if (retry.result.best) {
      return { planned: retry, effectiveEntries: relaxedEntries, effectiveBlocks: blocks, locatedBlockDowngraded: false };
    }
    cutShort = cutShort || retry.result.reason === 'search_budget_exceeded';
  }
  if (blocks.some(hasBlockCoords)) {
    const first = planWithLocatedFallback(env, { rows, entries, blocks, origin, techId, dayContext });
    if (first) return { ...first, effectiveEntries: entries };
    const second = relaxedEntries && planWithLocatedFallback(env, { rows, entries: relaxedEntries, blocks, origin, techId, dayContext });
    if (second) return { ...second, effectiveEntries: relaxedEntries };
  }
  // No plan at all. When any try was stopped by the step limit, say that: the day was not proved impossible.
  const planned = cutShort ? { ...base, result: { ...base.result, reason: 'search_budget_exceeded' } } : base;
  return { planned, effectiveEntries: entries, effectiveBlocks: blocks, locatedBlockDowngraded: false };
}

async function computeTechDay(conn, runEnv, { dateStr, techId, rows, dayContext }) {
  const reason = skipReason(rows);
  if (reason) return { skip: { reason } };
  const env = techDayEnv(runEnv, techId, dateStr);
  const blocks = await loadBlocks(conn, dateStr, techId);
  if (blocksWholeDay(blocks, env.openMin, env.closeMin)) return { skip: { reason: 'DAY_BLOCKED' } };
  const origin = homeFromMap(env.techHomes, techId);
  const techCtx = {
    ...dayContext, allowSameTechSameCustomer: true, unifiedNightLocks: true,
    proofreaderHeld: withHeld(dayContext.proofreaderHeld, runEnv.moveCheck),
  };
  const entries = rows.map((row) => ({ row, why: fixedReason(row, techCtx) || outsideShift(row, env.shift), pref: null, prefSource: null }));
  await attachPrefs(conn, entries);
  limitToldShift(entries, dayContext.toldStart, dayContext.toldCap);
  const { planned, effectiveEntries, effectiveBlocks, locatedBlockDowngraded } = planWithFallbacks(env, {
    rows, entries, blocks, origin, techId, dayContext,
  });
  const plan = {
    entries: effectiveEntries,
    blocks,
    ...(locatedBlockDowngraded ? { effectiveBlocks, locatedBlockDowngraded: true } : {}),
    origin,
    dayContext,
    ...planned,
    hash: versionHash(dayContext.allRows),
  };
  // The day's own bounds ride with the plan when a shift or shared-window policy set them (boundsOf / apply.js).
  if (env !== runEnv) {
    Object.assign(plan, {
      openMin: env.openMin,
      closeMin: env.closeMin,
      ...(env.returnByMin !== undefined ? { returnByMin: env.returnByMin } : {}),
      ...(env.maxPerHour > 1 ? { maxPerHour: env.maxPerHour } : {}),
    });
  }
  if (planned.verdict.accepted) return plan;
  return joinPlan(env, plan, { rows, techId }) || withPackPlan(env, plan, { rows, techId });
}

/**
 * The planner and the app's simulation for one tech-day's entries. env.plannerOptions: planner settings for the
 * close-gaps P1 measurement (the pack objective); the live plan passes none. No database.
 */
/**
 * Propagate any sibling lock or preference conflict across a co-visit group so fixedList and lockedGaps see every
 * fixed member, and keep unmerged same-customer rows at the same hour fixed so ambiguous pairs are never split.
 */
function syncCoVisitReasons(groups) {
  const byCustHour = new Map();
  for (const group of groups) {
    const lead = group[0].row;
    if (lead.customer_id != null && lead.window_start) {
      const key = `${lead.customer_id}|${hhmmToMin(lead.window_start)}`;
      if (!byCustHour.has(key)) byCustHour.set(key, []);
      byCustHour.get(key).push(group);
    }
    if (group.length <= 1) continue;
    const siblingWhy = group.find((e) => e.why)?.why || (mergeGroupPrefs(group).conflict ? 'co_visit_pref_conflict' : null);
    if (!siblingWhy) continue;
    for (const e of group) if (!e.why) e.why = siblingWhy;
  }
  for (const list of byCustHour.values()) {
    if (list.length <= 1) continue;
    for (const group of list) for (const e of group) if (!e.why) e.why = 'same_customer';
  }
}

function mergedPlannerOptions(env) {
  if (env.plannerOptions?.packAllowanceMin != null || env.plannerOptions?.joinAllowanceMin != null) return env.plannerOptions;
  return {
    overlapClearAllowanceMin: OVERLAP_CLEAR_MAX_EXTRA_DRIVE_MIN,
    overlapClearMaxExtraEndMin: OVERLAP_CLEAR_MAX_EXTRA_END_MIN,
    maxMovedHouseholdsPerOverlap: OVERLAP_CLEAR_MAX_HOUSEHOLDS_PER_OVERLAP,
    ...(env.plannerOptions || {}),
  };
}

function planEntries(env, { rows, entries, blocks, origin, techId, dayContext }) {
  // Co-visit rows (one physical stop) are merged into one planner stop; the baselines name each group by its first row.
  const entryById = new Map(entries.map((e) => [String(e.row.id), e]));
  const rowGroups = coVisitGroups(promisedWindowOrder(rows));
  const groups = rowGroups.map((g) => g.map((r) => entryById.get(String(r.id))));
  syncCoVisitReasons(groups);
  const leaderOf = new Map(rowGroups.flatMap((g) => g.map((r) => [String(r.id), g[0].id])));
  const { staleReasons, baselines } = baselinesFor(rows);
  const plannerOptions = mergedPlannerOptions(env);
  const stops = plannerOptions.joinAllowanceMin != null ? withHomeKeys(buildPlannerStops(groups), groups) : buildPlannerStops(groups);
  const result = planDay({
    stops,
    origin,
    departureMin: env.departureMin,
    legMin,
    options: {
      blockedHours: blockedHoursFor(dayContext.allRows, techId, env.techBlind),
      blocks,
      baselines: baselines.map((b) => ({ ...b, order: [...new Set(b.order.map((id) => leaderOf.get(String(id))))] })),
      firstHour: firstUnlockedHour(dayContext.dateStr, dayContext.now, env.openMin),
      closeMin: env.closeMin,
      // A shift set the close: a moved stop's work, not only its window, ends by it (planner lastStartHour).
      ...(env.shift ? { closeByWork: true } : {}),
      ...(env.maxPerHour > 1 ? { maxPerHour: env.maxPerHour } : {}),
      ...(env.returnByMin != null ? { returnByMin: env.returnByMin } : {}),
      ...plannerOptions,
    },
  });
  // The app's own simulator has the last word on the planner's best plan.
  const hasLocated = (blocks || []).some(hasBlockCoords);
  const check = appSimCheck({
    groups: rowGroups, baselineOrder: result.current.order, best: result.best, origin,
    departureMin: env.departureMin, marginMin: DEFAULT_OPTIONS.marginMin,
    ...(hasLocated ? { locatedBlocks: blocks } : {}),
    ...(env.returnByMin != null ? { returnByMin: env.returnByMin } : {}),
  });
  let verdict = finalVerdict(result, check, DEFAULT_OPTIONS.minSavingMin, {
    ...plannerOptions, closeMin: env.closeMin, returnByMin: env.returnByMin ?? null,
  });
  const plannedMoves = result.best
    ? expandGroupChanges(
      rowGroups,
      stops
        .map((s) => ({ id: s.id, fromMin: s.slotStartMin, toMin: result.best.slots[s.id] }))
        .filter((c) => c.toMin != null && c.toMin !== c.fromMin),
    )
    : [];
  const sameHouseSplit = Boolean(
    result.best && movedRowsSplitSameHouse(
      rows,
      planSequence(rowGroups, result.best.order, result.best.slots),
      plannedMoves.map((c) => c.id),
    ),
  );
  if (sameHouseSplit && verdict.accepted) {
    verdict = { accepted: false, reason: 'same_house_split', savedMin: verdict.savedMin };
  }
  const members = new Map(rowGroups.map((g) => [String(g[0].id), g.map((r) => r.id)]));
  const finalResult = {
    ...result,
    changes: expandGroupChanges(rowGroups, result.changes),
    grandfathered: result.grandfathered.flatMap((id) => members.get(String(id)) || [id]),
  };
  return { rowGroups, stops, staleReasons, check, verdict, sameHouseSplit, result: finalResult, plannerResult: result };
}

/** Expand leader-keyed planner changes to every row in each moved co-visit group. */
function expandGroupChanges(rowGroups, changes) {
  const byLeader = new Map(rowGroups.map((g) => [String(g[0].id), g]));
  return (changes || []).flatMap((c) => {
    const group = byLeader.get(String(c.id));
    if (!group || group.length <= 1) return [c];
    return group.map((r) => ({ id: r.id, fromMin: hhmmToMin(r.window_start), toMin: c.toMin }));
  });
}

/**
 * The day's bounds for the open-time figures, with what is not open time cut out: the technician's schedule blocks
 * and the hours other rows hold (the planner's blockedHours).
 */
function boundsOf(env, plan, techId) {
  const held = blockedHoursFor(plan.dayContext.allRows, techId, env.techBlind).map((h) => ({ startMin: h * 60, endMin: h * 60 + 60 }));
  return {
    departureMin: env.departureMin, openMin: plan.openMin ?? env.openMin, closeMin: plan.closeMin ?? env.closeMin, unavailable: [...plan.blocks, ...held],
    driveBlocks: serviceBlocks(plan.blocks),
  };
}
const simsOf = (env, plan) => planSims({
  groups: plan.rowGroups, currentOrder: plan.result.current.order, best: plan.result.best, origin: plan.origin, departureMin: env.departureMin,
  blocks: plan.blocks, marginMin: DEFAULT_OPTIONS.marginMin,
  ...((plan.returnByMin ?? env.returnByMin) != null ? { returnByMin: plan.returnByMin ?? env.returnByMin } : {}),
});
// A plan's promises hold: the live check's verdict, and again with the schedule blocks in the simulation.
const keptWithBlocks = (plan, sims) => plan.check.planned?.kept === true && sims.plannedKept === true;

/**
 * P1's plan when the drive rule does not take the day (owner 2026-11-18 *tune*, after the replay test): the plan that
 * ENDS earliest with no more drive than the current route (the planner's pack objective, packAllowanceMin 0).
 */
function packPlan(env, plan, { rows, techId }) {
  const planned = planEntries({ ...env, plannerOptions: { packAllowanceMin: 0 } }, {
    rows, entries: plan.entries, blocks: plan.blocks, origin: plan.origin, techId, dayContext: plan.dayContext,
  });
  return { ...planned, origin: plan.origin, blocks: plan.blocks };
}

/** True when a stop of another home sits between two of one customer's stops at one home, in the day's current route. */
function hasSplitHome(plan) {
  const byId = new Map(plan.entries.map((e) => [String(e.row.id), e]));
  const groups = plan.rowGroups.map((g) => g.map((r) => byId.get(String(r.id))));
  const stops = withHomeKeys(plan.stops, groups);
  const at = new Map(stops.map((s, i) => [String(s.id), i]));
  return countSplitStays(stops, plan.result.current.order.map((id) => at.get(String(id)))) > 0;
}

/**
 * GATE_DAY_REPLAN_JOIN_SAME_HOME (owner 2026-12-28): the plan that puts one customer's split same-home visits back to
 * back, on a day the drive rule did not take, or null. It may cost up to JOIN_MAX_EXTRA_MIN of drive. Every lock,
 * told-hour band, preference and promise is the drive plan's own. It goes before the pack plan, which never adds
 * drive. A step that throws never fails the night: the day goes on without it.
 */
function joinPlan(env, plan, { rows, techId }) {
  try {
    if (!dayReplanJoinSameHomeLive() || !hasSplitHome(plan)) return null;
    // What the try came to, for the plan row's close_gaps: the nightly audit reads it (same-home-audit.js).
    plan.join = { reason: 'join_failed' };
    const joined = planEntries({ ...env, plannerOptions: { joinAllowanceMin: JOIN_MAX_EXTRA_MIN } }, {
      rows, entries: plan.entries, blocks: plan.effectiveBlocks || plan.blocks, origin: plan.origin, techId, dayContext: plan.dayContext,
    });
    const { accepted, reason, savedMin } = joined.verdict;
    plan.join = { reason };
    logger.info(`[day-replan] ${plan.dayContext.dateStr} tech ${techId}: same-home join ${accepted ? 'planned' : 'not possible'} (${reason}, saved ${Math.round(savedMin)} min)`);
    return accepted && joined.result.changes.length ? { ...plan, ...joined } : null;
  } catch (err) {
    logger.warn(`[day-replan] ${plan.dayContext.dateStr} tech ${techId}: the same-home join failed (${err.message}); the day is planned without it`);
    return null;
  }
}

/** Each planner stop whose hour a plan changes, expanded to every row in a moved co-visit group. */
const stopChanges = (plan) => expandGroupChanges(
  plan.rowGroups,
  plan.stops
    .map((s) => ({ id: s.id, fromMin: s.slotStartMin, toMin: plan.result.best.slots[s.id] }))
    .filter((c) => c.toMin != null && c.toMin !== c.fromMin),
);

/**
 * P1 for a plan the drive rule did not take: the pack plan and its record. It is accepted when it keeps every promise,
 * drives no more, ends no later and either grows the biggest open block or finishes earlier by P1_MIN_GAIN
 * (packVerdict), and the app's own simulation without the schedule blocks (the one apply.js finalRoute compares with)
 * agrees: no more drive, no later end (else app_sim_rejects), and it changes at least one stop's hour (else
 * no_hour_change).
 */
function packProposal(env, plan, { rows, techId }) {
  const bounds = boundsOf(env, plan, techId);
  const nowFig = openTime(simsOf(env, plan).current, bounds);
  const alt = packPlan(env, plan, { rows, techId });
  const altSims = simsOf(env, alt);
  const fig = openTime(altSims.planned, bounds);
  let verdict = packVerdict({ now: nowFig, packed: fig, kept: keptWithBlocks(alt, altSims), driveRuleAccepts: false });
  if (verdict.wouldAccept && alt.sameHouseSplit) {
    verdict = { wouldAccept: false, reason: 'same_house_split', gainMin: verdict.gainMin, endSavedMin: verdict.endSavedMin };
  }
  const { current, planned } = alt.check;
  if (verdict.wouldAccept && !(current && planned && planned.driveMin <= current.driveMin && planned.endMin <= current.endMin)) {
    verdict = { wouldAccept: false, reason: 'app_sim_rejects', gainMin: verdict.gainMin, endSavedMin: verdict.endSavedMin };
  }
  // The night writes hours only. A pack plan that changes no hour (two stops of one hour, in another order) has nothing
  // to write and the writer would skip it (no_hour_changes), so it is not the day's plan.
  const changes = verdict.wouldAccept ? stopChanges(alt) : [];
  if (verdict.wouldAccept && changes.length === 0) {
    verdict = { wouldAccept: false, reason: 'no_hour_change', gainMin: verdict.gainMin, endSavedMin: verdict.endSavedMin };
  }
  const p1Changes = verdict.wouldAccept ? hourChanges(alt.rowGroups, alt.result.best) : [];
  return { alt, changes, p1: { ...verdict, plan: 'pack', packed: fig, changes: p1Changes } };
}

/**
 * The day's plan when the drive rule did not take it (owner 2026-11-22): the pack plan when P1 accepts it (the same
 * plan object shape, `packed: true`, verdict reason 'packed'), else the drive plan with the P1 record. A pack step that
 * throws never fails the night: the drive plan stands, not accepted, with no P1 record.
 */
function withPackPlan(env, plan, { rows, techId }) {
  let proposal;
  try {
    proposal = packProposal(env, plan, { rows, techId });
  } catch (err) {
    logger.warn(`[day-replan] ${plan.dayContext.dateStr} tech ${techId}: the pack plan failed (${err.message}); the drive plan stands`);
    return { ...plan, p1: null };
  }
  const { alt, p1, changes } = proposal;
  if (!p1.wouldAccept) return { ...plan, p1 };
  return {
    ...plan,
    rowGroups: alt.rowGroups,
    stops: alt.stops,
    staleReasons: alt.staleReasons,
    check: alt.check,
    plannerResult: alt.plannerResult,
    result: { ...alt.result, changes },
    verdict: { accepted: true, reason: 'packed', savedMin: alt.check.current.driveMin - alt.check.planned.driveMin },
    p1,
    packed: true,
  };
}

/**
 * The day's P1 record: the pack plan's when the drive rule did not take the day (computeTechDay computed it, null when
 * that step failed); a drive-accepted day never computes P1, since the drive rule already takes it.
 */
function measurePack(plan, { nowFig, packed, sims }) {
  if (!plan.verdict.accepted || plan.packed) return plan.p1 ?? null;
  const v = packVerdict({ now: nowFig, packed, kept: keptWithBlocks(plan, sims), driveRuleAccepts: true });
  return { ...v, plan: 'drive', packed, changes: [] };
}

/**
 * Each replayed booking's customer window. A movable stop's was read by the live run; a fixed one's is read here, and
 * one that cannot be read is marked false so the replay leaves that booking out.
 */
async function replayPrefs(conn, plan) {
  const prefs = new Map(plan.entries.map((e) => [String(e.row.id), e.pref]));
  const byId = new Map(plan.entries.map((e) => [String(e.row.id), e]));
  for (const group of recentGroups(plan.rowGroups, plan.dayContext.now)) {
    const entry = byId.get(String(group[0].id));
    if (!entry || !entry.why) continue;
    try {
      prefs.set(String(entry.row.id), await loadPref(conn, entry.row));
    } catch (err) {
      prefs.set(String(entry.row.id), false);
      logger.warn(`[day-replan] close-gaps: a replayed booking's preference read failed (${err.message}); it is not replayed`);
    }
  }
  return prefs;
}

/**
 * S1, the replay of the day's recent bookings, or null when it fails. It only measures, so its failure must not take
 * the rest of the record with it: on a packed day the record's figures are the plan the night wrote, and the morning
 * notification reads the day from them.
 */
async function replayOrNull(conn, env, plan, { techId, bounds }) {
  try {
    const maxPerHour = plan.maxPerHour ?? env.maxPerHour ?? 1;
    return replayRecentBookings({
      groups: plan.rowGroups, prefById: await replayPrefs(conn, plan), now: plan.dayContext.now, origin: plan.origin,
      marginMin: DEFAULT_OPTIONS.marginMin, bounds, rowHours,
      blockedHours: blockedHoursFor(plan.dayContext.allRows, techId, env.techBlind), blocks: plan.blocks,
      ...(maxPerHour > 1 ? { maxPerHour } : {}),
    });
  } catch (err) {
    logger.warn(`[day-replan] close-gaps: the booking replay failed (${err.message}); the record is written without it`);
    return null;
  }
}

/** Clock hours (0..23) holding >= 2 physical stops in a planned slot map. */
function sharedHoursInPlan(rowGroups, best) {
  if (!best || !best.slots) return [];
  const counts = new Map();
  for (const g of rowGroups || []) {
    const id = g[0].id;
    const slotMin = best.slots[id] ?? hhmmToMin(g[0].window_start);
    const h = Math.floor(slotMin / 60);
    counts.set(h, (counts.get(h) || 0) + 1);
  }
  return [...counts.entries()].filter(([, n]) => n >= 2).map(([h]) => h).sort((a, b) => a - b);
}

function openFigure(fig, fallback) {
  return fig || fallback || { sellableMin: 0, slots: 0 };
}

function figureDelta(planned, ref, key) {
  return planned && ref ? planned[key] - ref[key] : 0;
}

/**
 * Split shadow open-time gains into apples-to-apples capacity before live day
 * close (5:00 PM / shift end — online-bookable window) vs the extra 5:00-6:00
 * PM office-only tail.
 */
function shadowOpenMetrics({ sSims, sBounds, sameCloseBounds, liveStanding, livePacked }) {
  const sNow = openTime(sSims.current, sBounds);
  const sPacked = openTime(sSims.planned, sBounds);
  const sNowBeforeClose = openTime(sSims.current, sameCloseBounds);
  const sPackedBeforeClose = openTime(sSims.planned, sameCloseBounds);
  const ref = liveStanding || livePacked || sNow;
  const refBeforeClose = liveStanding || livePacked || sNowBeforeClose;
  const total = openFigure(sPacked, sNow);
  const beforeClose = openFigure(sPackedBeforeClose, sNowBeforeClose);
  return {
    endSavedMin: sNow && sPacked ? sNow.endMin - sPacked.endMin : 0,
    sellableMin: total.sellableMin,
    extraSellableMin: figureDelta(sPacked, ref, 'sellableMin'),
    sellableMinBeforeClose: beforeClose.sellableMin,
    extraSellableMinBeforeClose: figureDelta(sPackedBeforeClose, refBeforeClose, 'sellableMin'),
    tailExtraSellableMin: Math.max(0, total.sellableMin - beforeClose.sellableMin),
    slots: total.slots,
    extraSlots: figureDelta(sPacked, ref, 'slots'),
    slotsBeforeClose: beforeClose.slots,
    extraSlotsBeforeClose: figureDelta(sPackedBeforeClose, refBeforeClose, 'slots'),
    tailExtraSlots: Math.max(0, total.slots - beforeClose.slots),
  };
}

/**
 * Pure in-memory shadow comparison for GATE_SHARED_ARRIVAL_WINDOWS=shadow:
 * evaluates shared arrival windows on the exact same entries/blocks
 * without changing any live plan, DB row, or spending Google API quota ($0).
 */
function computeSharedWindowShadow(env, plan, { techId, livePacked, liveStanding = null, liveBounds = null }) {
  try {
    const dateStr = plan.dayContext.dateStr;
    const sEnv = techDayEnv({ ...env, sharedWindowsMode: 'true' }, techId, dateStr);
    const rows = plan.entries.map((e) => e.row);
    const drivePlanned = planEntries(sEnv, {
      rows, entries: plan.entries, blocks: plan.blocks, origin: plan.origin, techId, dayContext: plan.dayContext,
    });
    const baseShadow = {
      ...plan, ...drivePlanned,
      openMin: sEnv.openMin, closeMin: sEnv.closeMin,
      returnByMin: sEnv.returnByMin, maxPerHour: sEnv.maxPerHour,
    };
    const finalShadow = drivePlanned.verdict.accepted ? baseShadow : withPackPlan(sEnv, baseShadow, { rows, techId });
    const sBounds = boundsOf(sEnv, finalShadow, techId);
    const sameCloseBounds = liveBounds || boundsOf(env, plan, techId);
    const sSims = simsOf(sEnv, finalShadow);
    const sharedHours = sharedHoursInPlan(finalShadow.rowGroups, finalShadow.result.best);
    const open = shadowOpenMetrics({ sSims, sBounds, sameCloseBounds, liveStanding, livePacked });
    const record = {
      mode: 'shadow',
      accepted: finalShadow.verdict.accepted === true,
      reason: finalShadow.verdict.reason,
      packed: finalShadow.packed === true,
      sharedHours,
      sharedHourCount: sharedHours.length,
      driveSavedMin: finalShadow.verdict.savedMin || 0,
      ...open,
      returnAtMin: sSims.planned ? Math.round(sSims.planned.returnAtMin) : null,
      changedCount: finalShadow.verdict.accepted ? (finalShadow.result.changes || []).length : 0,
    };
    logger.info(
      `[shared-arrival-windows] shadow ${dateStr} tech=${techId} stops=${plan.entries.length} `
      + `accepted=${record.accepted} reason=${record.reason} sharedHours=${record.sharedHourCount} `
      + `driveSaved=${record.driveSavedMin} endSaved=${record.endSavedMin} `
      + `extraSlotsBeforeClose=${record.extraSlotsBeforeClose} tailExtraSlots=${record.tailExtraSlots} `
      + `returnAt=${record.returnAtMin != null ? minToHhmm(record.returnAtMin) : 'none'}`,
    );
    return record;
  } catch (err) {
    logger.warn(`[shared-arrival-windows] shadow comparison failed (${err.message})`);
    return null;
  }
}

/**
 * The close-gaps record for one planned tech-day (./close-gaps.js; owner 2026-11-18). P1 is the plan the night writes
 * since 2026-11-22; the rest only measures. It never throws: a failure leaves the row's close_gaps null, and the
 * night's plan row is written either way.
 */
async function measureCloseGaps(conn, env, plan, { techId }) {
  try {
    const bounds = boundsOf(env, plan, techId);
    const sims = simsOf(env, plan);
    const nowFig = openTime(sims.current, bounds);
    // The plan the live apply writes (the morning notification reads it for an applied day): the drive-best plan, or
    // the pack plan on a packed day (the plan is then the pack plan, so this is its open time).
    const packed = openTime(sims.planned, bounds);
    const liveStanding = plan.verdict?.accepted ? (packed || nowFig) : nowFig;
    const sharedWindows = resolvedSharedMode(env) === 'shadow'
      ? computeSharedWindowShadow(env, plan, { techId, livePacked: packed, liveStanding, liveBounds: bounds })
      : null;
    return {
      v: 2,
      now: nowFig,
      packed,
      p1: measurePack(plan, { nowFig, packed, sims }),
      s1: await replayOrNull(conn, env, plan, { techId, bounds }),
      gaps: lockedGaps(nowFig, new Map(plan.entries.map((e) => [String(e.row.id), e.why]))),
      ...(sharedWindows ? { shared_windows: sharedWindows } : {}),
      ...(plan.join ? { join: plan.join } : {}),
    };
  } catch (err) {
    logger.warn(`[day-replan] close-gaps measurement failed (${err.message}); the plan row is written without it`);
    return null;
  }
}

function skipDay(summary, { dateStr, techId, reason, stops }) {
  summary.skipped.push({ date: dateStr, technician_id: techId, reason, stops });
  logger.info(`[day-replan] ${dateStr} tech ${techId}: skipped (${reason}, ${stops} stops)`);
}

const overlapCapReached = (env, plan) => plan.verdict.reason === 'overlap_cleared'
  && (env.overlapClearedApplied || 0) >= MAX_OVERLAP_CLEARED_APPLIED_PER_NIGHT;

/** Apply mode: writes an accepted plan (./apply.js) and records the outcome on its plan row. Never throws. */
async function applyPlan(conn, env, { dateStr, techId, plan, planId, summary }) {
  const { deps } = env;
  const replan = async () => {
    const ctx = await loadDayContext(conn, dateStr, deps.now(), false, { lockSameNightAutoDispatch: true });
    const techRows = ctx && groupByTech(ctx.allRows).find(([id]) => String(id) === String(techId));
    // The writer's own plan reads the hours again: a shift the office changed since the run began is the one obeyed.
    const fresh = { ...env, shiftOf: await require('../technician-eligibility').loadTechShifts(conn, { now: deps.now() }) };
    return techRows ? computeTechDay(conn, fresh, { dateStr, techId, rows: techRows[1], dayContext: ctx }) : null;
  };
  let outcome;
  if (overlapCapReached(env, plan)) {
    outcome = { status: 'skipped', reason: 'overlap_clear_nightly_cap', moved: 0 };
  } else {
    try {
      outcome = await applyAcceptedDay({ conn, env, dateStr, techId, plan, planId, replan, deps });
    } catch (err) {
      logger.error(`[day-replan] ${dateStr} tech ${techId}: apply failed (${err.message})`);
      outcome = { status: 'failed', reason: `error:${String(err.code || 'unknown').slice(0, 40)}`, moved: 0 };
    }
  }
  if (outcome.status === 'applied' && plan.verdict.reason === 'overlap_cleared') {
    env.overlapClearedApplied = (env.overlapClearedApplied || 0) + 1;
  }
  summary.apply.push({ date: dateStr, technician_id: techId, status: outcome.status, reason: outcome.reason, moved: outcome.moved });
  if (outcome.status === 'applied') summary.appliedVisits += outcome.moved;
  logger.info(`[day-replan] ${dateStr} tech ${techId}: apply ${outcome.status} (${outcome.reason}, ${outcome.moved} visits)`);
  // An applied day was recorded inside its own schedule transaction (apply.js writeDay); only the other outcomes here.
  if (outcome.status === 'applied') return outcome;
  try {
    await conn(PLAN_TABLE).where({ id: planId }).update({ apply_status: outcome.status, apply_reason: outcome.reason });
  } catch (err) {
    logger.error(`[day-replan] ${dateStr} tech ${techId}: could not record the apply outcome (${err.message})`);
  }
  return outcome;
}

/**
 * Repairs stale, partly numbered, or clock-inverted route_order values on a day
 * inside the 14-day horizon when no hour shift was accepted (0 hour changes, 0
 * customer comms). Acquires the tech-day lock, verifies versionHash, and writes
 * clean 1..N numbers in effectiveDayOrder (ascending clock order with existing
 * route_order as same-hour tiebreak).
 */
async function repairStaleDayOrder(conn, env, { dateStr, techId, staleReasons, hash }) {
  const { isBeyondRouteOrderHorizon } = require('../scheduling/route-order-horizon');
  if (!staleReasons || !staleReasons.length || !env.deps || typeof conn.transaction !== 'function') return false;
  if (isBeyondRouteOrderHorizon(dateStr, env.runNow || env.deps.now())) return false;
  try {
    return await conn.transaction(async (trx) => {
      if (!await env.deps.lockTechDays(trx, [{ techId, date: dateStr }])) return false;
      const freshRows = await env.deps.loadDayRows(trx, dateStr);
      if (!freshRows || versionHash(freshRows) !== hash) return false;
      const techRows = freshRows.filter((r) => String(r.technician_id || '') === String(techId));
      if (techRows.length < 2 || skipReason(techRows)) return false;
      const freshStale = staleOrderReasons(techRows, techRows, { futureDay: true });
      if (!freshStale.length) return false;
      const cleanOrder = effectiveDayOrder(techRows);
      for (let i = 0; i < cleanOrder.length; i += 1) {
        await trx('scheduled_services')
          .where({ id: cleanOrder[i].id, scheduled_date: dateStr, technician_id: techId })
          .whereNotIn('status', EXCLUDED_STATUSES)
          .whereNull('reservation_expires_at')
          .whereRaw('route_order IS DISTINCT FROM ?', [i + 1])
          .update({ route_order: i + 1 });
      }
      logger.info(`[day-replan] ${dateStr} tech ${techId}: repaired stale route_order (${freshStale.join(',')}, ${cleanOrder.length} stops)`);
      return true;
    });
  } catch (err) {
    logger.warn(`[day-replan] ${dateStr} tech ${techId}: stale route_order repair skipped (${err.message})`);
    return false;
  }
}

/** Returns true when apply mode attempted writes for the day (its rows may have changed). */
async function planTechDay(conn, env, { dateStr, techId, rows, dayContext }, summary) {
  const compute = () => computeTechDay(conn, env, { dateStr, techId, rows, dayContext });
  let plan = await compute();
  if (env.moveCheck) {
    const tally = env.moveCheck.run.proofreader;
    const brokeBefore = tally.broke;
    plan = await settlePlan(conn, env.moveCheck, {
      plan, dateStr, rows, replan: compute, worthAsking: (p) => !overlapCapReached(env, p),
    });
    // The AI could not answer: those visits stayed put, and the job's health says so.
    if (tally.broke > brokeBefore) summary.failed.push({ date: dateStr, technician_id: techId, reason: 'MOVE_CHECK_FAILED' });
  }
  if (plan.skip) {
    skipDay(summary, { dateStr, techId, reason: plan.skip.reason, stops: rows.length });
    return false;
  }
  const { entries, check, verdict, staleReasons, result, plannerResult } = plan;
  const apply = env.mode === 'apply';
  const unfinishedId = env.run.unfinished.get(techDayKey(dateStr, techId));
  const planId = apply ? unfinishedId || crypto.randomUUID() : null;
  const closeGaps = await measureCloseGaps(conn, env, plan, { techId });
  await savePlan(conn, env, planRow({
    runId: env.runId, techId, dateStr, entries, result, check, verdict, closeGaps, ...(apply ? { mode: 'apply', planId, held: env.moveCheck?.held } : {}),
  }));
  summary.days += 1;
  // Which current route the saving was measured against, and the planner's own figures, stay out of the table:
  // they are in the returned summary and the log line.
  summary.plans.push({
    date: dateStr,
    technician_id: techId,
    baseline: plannerResult.current.baseline,
    baseline_drive_min: plannerResult.current.baselineDrives,
    stored_order_stale: staleReasons,
    planner: {
      accepted: plannerResult.accepted, reason: plannerResult.reason, saved_min: plannerResult.savedMin,
      // The exact search hit its step limit; the plan is the quick search's or the best one found by then.
      ...(plannerResult.cutShort ? { cut_short: true, search_steps: plannerResult.searchIterations } : {}),
    },
    app_sim: check,
    ...(plan.packed ? { packed: true } : {}),
  });
  if (verdict.accepted) {
    summary.accepted += 1;
    if (plan.packed) summary.packed += 1;
    summary.savedMin += verdict.savedMin;
    summary.changedVisits += result.changes.length;
  }
  if (!apply) return false;
  if (!verdict.accepted) {
    return repairStaleDayOrder(conn, env, { dateStr, techId, staleReasons, hash: plan.hash });
  }
  const outcome = await applyPlan(conn, env, { dateStr, techId, plan, planId, summary });
  return outcome.status !== 'skipped';
}

/**
 * The current routes to measure savings against, the way the app reads a day: the STORED order (route_order,
 * nulls after by window start; route-reorder-window-fit currentOrder) when it is a real plan, and always the
 * CLOCK order (promised-window order, ignoring stored numbers). Stored numbers with a null, a duplicate, a gap or
 * a later promise numbered ahead of an earlier one are leftover numbering and not a candidate (the same
 * staleOrderReasons the app and the 04:20 pass use; arrival-route.js falls back to clock order for them). The
 * planner simulates each and keeps the one that drives less; a tie keeps the stored order.
 */
function baselinesFor(rows) {
  const clock = { name: 'clock', order: promisedWindowOrder(rows).map((r) => r.id) };
  const staleReasons = staleOrderReasons(rows, rows, { futureDay: true });
  if (staleReasons.length) return { staleReasons, baselines: [clock] };
  return { staleReasons, baselines: [{ name: 'stored', order: currentOrder(rows).map((r) => r.id) }, clock] };
}

function groupByTech(rows) {
  const byTech = new Map();
  for (const row of rows) {
    if (!row.technician_id) continue;
    if (!byTech.has(row.technician_id)) byTech.set(row.technician_id, []);
    byTech.get(row.technician_id).push(row);
  }
  for (const [techId, techRows] of byTech) byTech.set(techId, currentOrder(techRows));
  return [...byTech.entries()].sort(([a], [b]) => String(a).localeCompare(String(b)));
}

const techDayKey = (date, techId) => `${dateOnlyString(date)}|${techId}`;

/**
 * The run to write under: a new one, or for the retry after a restart (`resume`) this morning's cut-off run. That one
 * brings the tech-days it settled (never planned again, so no visit moves twice), the plans it did not
 * save (cut off, or failed with nothing written), and the repairs it spent of the night's cap. A failed read throws: without that list a second pass could move a visit again.
 */
async function openRun(conn, { now, mode, resume }) {
  const rows = resume ? await conn(PLAN_TABLE).where({ mode }).where('created_at', '>=', sameEtDayRange(now).dayStart)
    .orderBy('created_at', 'desc')
    .select('id', 'run_id', 'service_date', 'technician_id', 'accepted', 'reason', 'apply_status', 'applied_at') : [];
  const runId = rows.length ? rows[0].run_id : crypto.randomUUID();
  const run = rows.filter((r) => r.run_id === runId);
  // applied_at commits with the hours: a plan that has it was saved, whatever went wrong afterwards.
  const unfinished = run.filter((r) => mode === 'apply' && r.accepted && !r.applied_at && [null, 'failed'].includes(r.apply_status ?? null));
  const keyOf = (r) => techDayKey(r.service_date, r.technician_id);
  return {
    runId,
    settled: new Set(run.filter((r) => !unfinished.includes(r)).map(keyOf)),
    unfinished: new Map(unfinished.map((r) => [keyOf(r), r.id])),
    overlapClearedApplied: run.filter((r) => r.apply_status === 'applied' && r.reason === 'overlap_cleared').length,
  };
}

/** One plan row per tech-day and run: a day the cut-off run did not save gets its own row again. */
async function savePlan(conn, env, plan) {
  const key = techDayKey(plan.service_date, plan.technician_id);
  const unfinishedId = env.run.unfinished.get(key);
  if (!unfinishedId) return conn(PLAN_TABLE).insert(plan);
  await conn(PLAN_TABLE).where({ id: unfinishedId }).update({ ...plan, apply_status: null, apply_reason: null });
  return env.run.unfinished.delete(key);
}

/** A day the cut-off run did not save and the retry had no plan for (it changed since): its old plan no longer counts. */
async function closeUnfinished(conn, run, failed) {
  // A day that could not be read or planned stays unfinished, for the next retry.
  if (failed.length || !run.unfinished.size) return;
  await conn(PLAN_TABLE).whereIn('id', [...run.unfinished.values()]).update({
    accepted: false, reason: 'day_changed', changes: '[]', close_gaps: null, apply_status: 'skipped', apply_reason: 'day_changed',
  });
}

async function planDate(conn, env, dateStr, now, summary) {
  let dayContext;
  try {
    dayContext = await loadDayContext(conn, dateStr, now, false, { lockSameNightAutoDispatch: true });
  } catch (err) {
    summary.failed.push({ date: dateStr, reason: 'LOAD_FAILED' });
    logger.error(`[day-replan] ${dateStr}: load failed (${err.message}); day skipped`);
    return;
  }
  if (!dayContext) return;
  let techDays = groupByTech(dayContext.allRows);
  for (const [techId, firstRows] of techDays) {
    if (env.run.settled.has(techDayKey(dateStr, techId))) continue;
    try {
      // Apply mode: once a tech-day was written, the date's rows changed. The next technician plans from a fresh read
      // (their blocked hours and version hash must see the new hours).
      let rows = firstRows;
      if (dayContext.stale) {
        dayContext = (await loadDayContext(conn, dateStr, env.deps ? env.deps.now() : now, false, { lockSameNightAutoDispatch: true })) || dayContext;
        techDays = groupByTech(dayContext.allRows);
        rows = (techDays.find(([id]) => String(id) === String(techId)) || [null, firstRows])[1];
      }
      if (await planTechDay(conn, env, { dateStr, techId, rows, dayContext }, summary)) dayContext.stale = true;
    } catch (err) {
      summary.failed.push({ date: dateStr, technician_id: techId, reason: 'PLAN_FAILED' });
      logger.error(`[day-replan] ${dateStr} tech ${techId}: plan failed (${err.message})`);
    }
  }
}

/**
 * @returns {Promise<{status: string, runId?: string, days?: number, accepted?: number, packed?: number, savedMin?: number,
 *   changedVisits?: number, skipped?: object[], failed?: object[]}>}
 */
/** The run's environment: start points, the departure minute, the occupancy rule, the night pass's day bounds. */
async function buildEnv(conn, { apply, run, deps, now }) {
  // Same reader occupancy.js uses: tech-blind (another technician's row blocks an hour too) unless the gate is on.
  const { techScopedConfirmActive } = require('../scheduling/occupancy');
  // The night pass's own day bounds (candidate-slots.js DAY_OPEN / DAY_CLOSE, the after_hours rule), not a copy.
  const { DAY_OPEN, DAY_CLOSE } = require('../auto-dispatch/candidate-slots');
  const sharedWindowsMode = sharedArrivalWindowsMode();
  const writer = apply ? (deps || applyDeps()) : null;
  return {
    runId: run.runId,
    runNow: now,
    mode: apply ? 'apply' : 'shadow',
    techHomes: await loadTechStartPoints(conn),
    departureMin: await dayDepartureMinutes(conn),
    techBlind: !techScopedConfirmActive(),
    openMin: DAY_OPEN,
    closeMin: DAY_CLOSE,
    sharedWindowsMode,
    // GATE_TECH_SHIFT_HOURS: each technician's hours (techDayEnv). Gate off: nothing is read and no day has a shift.
    // A failed read throws, and the run plans nothing.
    shiftOf: await require('../technician-eligibility').loadTechShifts(conn, { now }),
    run,
    overlapClearedApplied: run.overlapClearedApplied,
    deps: writer,
    moveCheck: writer ? writer.newMoveCheck() : null,
  };
}

/** `resume`: the retry after a restart. It finishes this morning's cut-off run instead of planning every day again. */
async function runDayReplanIfEnabled({ now = new Date(), conn = db, deps = null, resume } = {}) {
  const mode = dayReplanMode();
  if (mode === 'off') return { status: 'off' };
  const apply = mode === 'apply';
  const run = await openRun(conn, { now, mode, resume });
  const { runId } = run;
  const summary = { status: 'completed', runId, days: 0, accepted: 0, packed: 0, savedMin: 0, changedVisits: 0, plans: [], skipped: [], failed: [] };
  // Apply mode only: what the writer did, per tech-day.
  if (apply) Object.assign(summary, { apply: [], appliedVisits: 0 });
  let env;
  try {
    env = await buildEnv(conn, { apply, run, deps, now });
  } catch (err) {
    logger.error(`[day-replan] could not read start points, departure time or shift hours (${err.message}); nothing planned`);
    return { ...summary, status: 'failed' };
  }
  // A day committed on an earlier run whose after-commit syncs did not finish is made to match again (apply and shadow alike).
  summary.repaired = await reconcileApplied(conn, () => env.deps || deps || applyDeps(), { today: etDateString(now) });
  for (const dateStr of horizonDates(now)) {
    await planDate(conn, env, dateStr, now, summary);
  }
  await closeUnfinished(conn, run, summary.failed);
  // A day the writer could not write (nothing changed) shows in the job's health.
  if (summary.failed.length || (summary.apply || []).some((a) => a.status === 'failed')) summary.status = 'completed_with_errors';
  const baselines = summary.plans.reduce((counts, p) => ({ ...counts, [p.baseline]: (counts[p.baseline] || 0) + 1 }), {});
  const byStatus = apply ? summary.apply.reduce((counts, a) => ({ ...counts, [a.status]: (counts[a.status] || 0) + 1 }), {}) : {};
  const applied = apply ? ` apply=${JSON.stringify(byStatus)} appliedVisits=${summary.appliedVisits} moveCheck=${tallyLine(env.moveCheck)}` : '';
  const recovered = summary.repaired ? ` repaired=${summary.repaired}` : '';
  logger.info(`[day-replan] ${env.mode} run ${runId}: days=${summary.days} accepted=${summary.accepted} packed=${summary.packed} savedMin=${summary.savedMin} changedVisits=${summary.changedVisits} baselines=${JSON.stringify(baselines)} skipped=${summary.skipped.length} failed=${summary.failed.length}${applied}${recovered}`);
  return summary;
}

/** Locks every live row of the date (in id order) before the day is read again: the scheduling fence's row locks. */
async function lockDayRows(conn, dateStr, makeRoomWriteProof = false) {
  const { _internals } = require('../route-reorder');
  const query = conn('scheduled_services')
    .where('scheduled_date', dateStr)
    .whereNotIn('status', EXCLUDED_STATUSES);
  const filtered = makeRoomWriteProof
    ? query.where(bookedVisitOrLiveHold)
    : query.whereRaw(_internals.LIVE_HOLD_SQL);
  return filtered.orderBy('id').forUpdate().select('id');
}

/** The writer's collaborators, loaded when apply mode runs (never in shadow or off, except the repair of a committed day). */
function applyDeps() {
  const nightWriter = require('../auto-dispatch/apply');
  const occupancy = require('../scheduling/occupancy');
  const afterMove = require('./after-move');
  const { NOT_A_ROUTE_STOP_STATUSES } = require('../stops-ahead');
  return {
    fixedReason,
    newMoveCheck: () => require('./move-check').newMoveCheck(),
    assertMovesApproved: (trx, check, input) => require('./move-check').assertMovesApproved(trx, check, input),
    // The move transaction re-reads whether the visit's 24-hour reminder went out or will go out (apply.js recheckVisit).
    loadReminder24hSent,
    loadReminder24hOffIds,
    loadManualSmsTimePromiseIds,
    loadProofreaderHoldIds,
    loadSameNightAutoDispatchMoveIds,
    loadPromiseFacts: (conn, ids, now) => require('../auto-dispatch/told-visits').loadPromiseFacts(conn, ids, now),
    loadSignupEmailToldVisitIds: (conn, ids, now) => require('../auto-dispatch/told-visits').loadSignupEmailToldVisitIds(conn, ids, now),
    toldFactsOf,
    // Whether the visit's time is now a set time (apply.js toldLockFacts).
    loadSetTime,
    isPersonPlacedVisit: (row, conn) => require('../auto-dispatch/eligibility').isPersonPlacedVisit(row, conn, { sameDay: true }),
    rowHours,
    excludedStatuses: EXCLUDED_STATUSES,
    // The rebooker's own occupancy statuses for a move: a completed morning visit never blocks an afternoon one.
    occupancyExcludeStatuses: [...NOT_A_ROUTE_STOP_STATUSES, 'completed'],
    findConflicts: occupancy.findConflictingVisits,
    syncMovedReminders: nightWriter.syncMovedReminders,
    locationFields: nightWriter.LOCATION_FIELDS,
    // The scheduling fence the day is written under: date occupancy first, then the tech-days (the ordering contract).
    acquireOccupancyLock: occupancy.acquireOccupancyLock,
    lockTechDays: require('../scheduling/tech-day-lock').lockTechDays,
    lockDayRows,
    loadDayRows: loadDayStops,
    versionHash,
    loadBlocks,
    trackTokenExpiry: require('../track-token-expiry').scheduledServiceTrackTokenExpiry,
    // The rebooker's strict test for a night writer (a day the company is closed).
    isBlackoutDate: (dateStr) => require('../scheduling/blackout-dates').isBlackoutDate(dateStr, undefined, { strict: true }),
    afterMoveEffects: afterMove.afterMoveEffects,
    repairMoved: afterMove.repairMoved,
    now: () => new Date(),
  };
}

module.exports = { runDayReplanIfEnabled, _internals: { techDayEnv, outsideShift, boundsOf, applyDeps, lockDayRows, plannerStop, buildPlannerStops, versionHash, loadDayContext, loadReminder24hOffIds, computeTechDay, planWithFallbacks, rowHours, baselinesFor, loadBlocks, blocksWholeDay, dryWindowPref, blockedHoursFor, fixedReason, loadSetTime, skipReason, horizonDates, firstUnlockedHour, LOCK_HOURS, MAX_OVERLAP_CLEARED_APPLIED_PER_NIGHT,
  limitToldShift, toldStartsOnDate, toldFactsOf, TOLD_SHIFT_MIN,
  // The booking-time make-room check (scheduling/booking-make-room.js) reads a day, a preference and a leg the same way.
  loadDayStops, loadPref, loadPrefWithSource, relaxDryTimeEntries, repairStaleDayOrder, legMin,
  // The close-gaps measurement (owner 2026-11-18) and shared arrival window shadow comparison (owner 2026-11-29).
  measureCloseGaps, computeSharedWindowShadow, sharedHoursInPlan } };
