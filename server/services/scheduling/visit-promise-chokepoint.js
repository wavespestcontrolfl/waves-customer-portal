'use strict';
/**
 * Canonical writer-level visit-move promise chokepoint (Phase 1 Step 3A,
 * owner 2026-12-15, Fable 5.2 advised).
 *
 * Single source of truth for:
 *   1. Intrinsic row protections (`intrinsicProtectionReason`) — shared with
 *      `day-replan/index.js:rowIntrinsicFixedReason` so caller and writer rules
 *      never drift.
 *   2. Initiator classification (`classifyInitiator`) — explicit map of every
 *      human/customer initiator; any unmapped or missing initiator defaults to
 *      strict automated enforcement (fail closed).
 *   3. Writer-level backstop (`assertAutomatedVisitMovesAllowed`) — runs inside
 *      the move transaction BEFORE the first `scheduled_services` write in both
 *      `rebooker.js` (`rescheduleOnce`, `rescheduleSeries`) and
 *      `day-replan/apply.js` (`writeMoves`).
 *
 * Leaf dependencies only (no require cycles with rebooker or day-replan).
 */
const eligibility = require('../auto-dispatch/eligibility');
const toldVisits = require('../auto-dispatch/told-visits');
const { loadProofreaderHoldIds } = require('../auto-dispatch/proofreader-hold-lock');
const { loadSentReminder24hIds } = require('../auto-dispatch/route-tiers');
const visitHold = require('../visit-hold');
const { OFFICE_REVIEW_PENDING_SOURCE_ACTIONS } = require('../call-booking-source-actions');
const { tryLockCustomerComms } = require('../../utils/customer-comms-lock');
const { dateOnlyString } = require('../../utils/date-only');
const { etDateString, etParts } = require('../../utils/datetime-et');

const MOVABLE_STATUSES = ['pending', 'confirmed'];
const TOLD_SHIFT_MINUTES = 120;

// Verified exhaustive map of every human/customer SmartRebooker & writeMoves initiator on main.
// Anything outside this set (auto_dispatch, day_replan, booking_make_room, null, unknown) is enforced.
const EXEMPT_INITIATORS = new Set([
  'admin',
  'admin_bulk',
  'admin_edit',
  'staff',
  'tech',
  'technician',
  'quick_move',
  'customer',
  'customer_self_serve',
  'customer_sms',
  'customer_portal',
  'ai_call_pipeline',
  'sms_offer_ai',
]);

// Automated same-day re-timers allowed to shift a told hour +0..+2h LATER (never earlier, owner 2026-11-24/25).
const SAME_DAY_TOLERANT_INITIATORS = new Set([
  'day_replan',
  'booking_make_room',
]);

const ROW_COLUMNS = [
  'id', 'customer_id', 'status', 'scheduled_date', 'window_start', 'window_end',
  'estimated_duration_minutes', 'is_recurring', 'recurring_parent_id',
  'recurring_dispatch_due_date', 'auto_dispatch_locked', 'auto_dispatch_excluded',
  'reservation_expires_at', 'source_action', 'customer_confirmed',
];

function codedRefusal(why, message) {
  return Object.assign(new Error(message || `the visit is no longer movable: ${why}`), {
    statusCode: 409,
    code: 'NOT_MOVABLE',
    why,
    isOperational: true,
  });
}

function classifyInitiator(initiatedBy) {
  const key = typeof initiatedBy === 'string' ? initiatedBy.trim() : '';
  if (key && EXEMPT_INITIATORS.has(key)) return 'exempt';
  if (key && SAME_DAY_TOLERANT_INITIATORS.has(key)) return 'same_day_tolerant';
  return 'strict_automated';
}

function hhmmToMinutes(value) {
  if (value == null || value === '') return null;
  const m = String(value).trim().match(/^(\d{1,2}):(\d{2})/);
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (!Number.isInteger(h) || !Number.isInteger(min) || h < 0 || h > 23 || min < 0 || min > 59) return null;
  return h * 60 + min;
}

function dateMinutesOn(dateObj, expectedDateStr) {
  if (!(dateObj instanceof Date) || Number.isNaN(dateObj.getTime())) return null;
  if (etDateString(dateObj) !== expectedDateStr) return null;
  const p = etParts(dateObj);
  return p.hour * 60 + p.minute;
}

function withinToldShiftMinutes(targetMin, toldStartMin, firstStartMin = null) {
  if (!Number.isFinite(targetMin) || !Number.isFinite(toldStartMin)) return false;
  const anchor = Number.isFinite(firstStartMin) ? Math.min(toldStartMin, firstStartMin) : toldStartMin;
  return targetMin >= toldStartMin && targetMin <= anchor + TOLD_SHIFT_MINUTES;
}

function officeReviewPending(row) {
  return Boolean(row && OFFICE_REVIEW_PENDING_SOURCE_ACTIONS.includes(row.source_action) && row.customer_confirmed !== true);
}

/**
 * Shared intrinsic row lock predicate — used by both day-replan/index.js
 * (`rowIntrinsicFixedReason`) and the writer-level chokepoint so neither drifts.
 */
function intrinsicProtectionReason(row) {
  if (!row) return 'missing';
  if (!MOVABLE_STATUSES.includes(row.status)) return 'status';
  if (row.reservation_expires_at) return 'hold';
  if (visitHold.rowIsHeld(row)) return 'on_hold';
  if (row.auto_dispatch_locked === true || row.auto_dispatch_excluded === true) return 'staff_lock';
  if (eligibility.isMultiHourDedicatedBlock(row)) return 'multi_hour_block';
  if (officeReviewPending(row)) return 'office_review_pending';
  return null;
}

function classifySlotChange(row, targetDate, targetWindowStart) {
  const fromDate = dateOnlyString(row?.scheduled_date);
  const toDate = dateOnlyString(targetDate);
  const fromMin = hhmmToMinutes(row?.window_start);
  const toMin = hhmmToMinutes(targetWindowStart);
  if (fromDate && toDate && fromDate === toDate && fromMin === toMin) return 'unchanged';
  if (fromMin == null && toMin != null) return 'first_placement';
  if (fromDate && toDate && fromDate === toDate) return 'same_day_shift';
  return 'cross_day_move';
}

async function lockAllCustomerComms(trx, rows) {
  const customerIds = [...new Set(rows.map((r) => r.customer_id).filter(Boolean).map(String))].sort();
  for (const customerId of customerIds) {
    let locked;
    try {
      locked = await tryLockCustomerComms(trx, customerId);
    } catch {
      throw codedRefusal('comms_lock_failed', 'Could not acquire customer comms lock before automated visit move');
    }
    if (!locked) throw codedRefusal('comms_in_flight', 'Customer reminder or comms send is in progress (automated move refused)');
  }
}

async function assertNoSignupEmailLock(trx, ids, now) {
  let signupIds;
  try {
    signupIds = await toldVisits.loadSignupEmailToldVisitIds(trx, ids, now);
  } catch {
    throw codedRefusal('promise_check_failed', 'Could not verify signup confirmation email promises before automated visit move');
  }
  for (const id of ids) {
    if (signupIds.has(id) || signupIds.has(String(id))) {
      throw codedRefusal('signup_email_told', `Visit ${id} was already promised in a signup confirmation email`);
    }
  }
}

async function assertNoProofreaderHold(trx, entries) {
  const byDate = new Map();
  for (const entry of entries) {
    const dateStr = dateOnlyString(entry.row?.scheduled_date);
    if (!dateStr) throw codedRefusal('promise_check_failed', `Visit ${entry.row?.id} has no scheduled_date for proofreader hold check`);
    if (!byDate.has(dateStr)) byDate.set(dateStr, []);
    byDate.get(dateStr).push(entry);
  }
  for (const [dateStr, group] of byDate) {
    let heldIds;
    try {
      heldIds = await loadProofreaderHoldIds(trx, group.map((e) => e.row), dateStr, { throwOnError: true });
    } catch {
      throw codedRefusal('promise_check_failed', 'Could not verify proofreader holds before automated move');
    }
    for (const entry of group) {
      const id = entry.row.id;
      if (heldIds.has(id) || heldIds.has(String(id))) {
        throw codedRefusal('proofreader_hold', `Visit ${id} was held by the move proofreader at its current slot`);
      }
    }
  }
}

// Booking make-room with GATE_BOOKING_ROUTE_OFFERS on (`toldWindow`): a stop whose 24-hour text went out may move when the
// told hour is known, inside the same +2h window as every told stop. Otherwise a sent text fixes the stop.
async function assertSameDayToldShiftAllowed(trx, entries, now, initiatedBy) {
  const toldWindow = initiatedBy === 'booking_make_room' && require('./booking-route-offers').bookingRouteOffersOn();
  const ids = entries.map((e) => e.row.id);
  let sentIds;
  let facts;
  try {
    // Same read as the planner: a sibling placeholder row is stored as sent, so its partner row decides.
    sentIds = await loadSentReminder24hIds(trx, ids);
    facts = await toldVisits.loadPromiseFacts(trx, ids, now);
  } catch {
    throw codedRefusal('promise_check_failed', 'Could not verify same-day told promises before automated move');
  }
  const sent24 = new Set([...sentIds].map(String));
  for (const entry of entries) {
    const { row, toDate, toMin } = entry;
    const fact = facts.get(row.id) || facts.get(String(row.id)) || { level: 'none' };
    if (sent24.has(String(row.id)) && !(toldWindow && fact.level === 'hour')) throw codedRefusal('reminder_24h_sent', `Visit ${row.id} already sent its 24h reminder`);
    if (fact.level !== 'hour') continue;
    const toldMin = dateMinutesOn(fact.start, toDate);
    const firstMin = dateMinutesOn(fact.firstStart, toDate);
    if (!withinToldShiftMinutes(toMin, toldMin, firstMin)) {
      throw codedRefusal('time_told', `Visit ${row.id} cannot move outside its +2h told window`);
    }
  }
}

async function assertStrictNotTold(trx, ids, now) {
  let toldIds;
  try {
    toldIds = await toldVisits.loadToldVisitIds(trx, ids, now, { anyPromise: toldVisits.NIGHT_FREEZE_ANY_PROMISE === true });
  } catch {
    throw codedRefusal('promise_check_failed', 'Could not verify told-visit promises before automated move');
  }
  for (const id of ids) {
    if (toldIds.has(id) || toldIds.has(String(id))) {
      throw codedRefusal('time_told', `Visit ${id} has a time already told to the customer`);
    }
  }
}

async function loadFreshRows(trx, ids) {
  try {
    const cols = [...ROW_COLUMNS, ...visitHold.heldColumn()];
    const rows = await trx('scheduled_services').whereIn('id', ids).select(...cols);
    return new Map((rows || []).map((r) => [String(r.id), r]));
  } catch {
    throw codedRefusal('promise_check_failed', 'Could not load scheduled_services rows for automated move chokepoint');
  }
}

// A plan's first visit keeps its day, and only the same-day re-timers may change its hour, under the told rule every
// other visit follows (owner 2027-01-01, "use the same rule"; it replaced the 2026-12-15 fixed hour).
function firstVisitKeepsSlot(row, kind, initiatorClass) {
  return eligibility.isRecurringFirstVisit(row)
    && !(initiatorClass === 'same_day_tolerant' && kind === 'same_day_shift');
}

function buildChangingEntries(requests, rowMap, initiatorClass) {
  const changing = [];
  for (const req of requests) {
    const row = rowMap.get(String(req.id));
    if (!row) throw codedRefusal('missing', `Visit ${req.id} no longer exists`);
    const kind = classifySlotChange(row, req.date, req.windowStart);
    if (kind === 'unchanged') continue;
    const intrinsic = intrinsicProtectionReason(row)
      || (firstVisitKeepsSlot(row, kind, initiatorClass) ? 'recurring_first_visit' : null);
    if (intrinsic) throw codedRefusal(intrinsic, `Visit ${row.id} is protected from automated moves (${intrinsic})`);
    changing.push({ row, kind, toDate: dateOnlyString(req.date), toMin: hhmmToMinutes(req.windowStart) });
  }
  return changing;
}

/**
 * Unbypassable writer-level promise chokepoint for automated visit moves.
 * Runs inside `trx` BEFORE the first `scheduled_services` write.
 */
async function assertAutomatedVisitMovesAllowed(trx, requests, { initiatedBy, now = new Date() } = {}) {
  const initiatorClass = classifyInitiator(initiatedBy);
  if (initiatorClass === 'exempt') return { checked: false, reason: 'exempt_initiator' };
  const list = Array.isArray(requests) ? requests.filter((r) => r && r.id != null) : [];
  if (!list.length) return { checked: false, reason: 'empty' };
  if (!trx || typeof trx !== 'function' || !trx.isTransaction || typeof trx.raw !== 'function') {
    throw codedRefusal('missing_transaction', 'Automated visit moves require an active database transaction');
  }

  const ids = [...new Set(list.map((r) => r.id))];
  const rowMap = await loadFreshRows(trx, ids);
  const changing = buildChangingEntries(list, rowMap, initiatorClass);
  if (!changing.length) return { checked: true, changed: 0 };

  // Fable invariant: acquire per-customer comms lock FIRST so no reminder or
  // signup email commits between our promise read and our UPDATE.
  await lockAllCustomerComms(trx, changing.map((c) => c.row));

  const changingIds = changing.map((c) => c.row.id);
  await assertNoSignupEmailLock(trx, changingIds, now);
  if (initiatorClass === 'same_day_tolerant') {
    await assertNoProofreaderHold(trx, changing);
  }

  const nonPlacement = changing.filter((c) => c.kind !== 'first_placement');
  if (!nonPlacement.length) return { checked: true, changed: changing.length };

  const allSameDay = nonPlacement.every((c) => c.kind === 'same_day_shift');
  if (initiatorClass === 'same_day_tolerant' && allSameDay) {
    await assertSameDayToldShiftAllowed(trx, nonPlacement, now, initiatedBy);
  } else {
    await assertStrictNotTold(trx, nonPlacement.map((c) => c.row.id), now);
  }
  return { checked: true, changed: changing.length };
}

module.exports = {
  EXEMPT_INITIATORS,
  SAME_DAY_TOLERANT_INITIATORS,
  TOLD_SHIFT_MINUTES,
  classifyInitiator,
  hhmmToMinutes,
  withinToldShiftMinutes,
  intrinsicProtectionReason,
  classifySlotChange,
  assertAutomatedVisitMovesAllowed,
};
